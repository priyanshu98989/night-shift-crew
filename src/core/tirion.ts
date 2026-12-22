import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { resolveIssuePath, safeRelativePath } from "./scope.js";
import { sanitizeText } from "./sanitize.js";
import { runShell } from "./shell.js";
import type { TirionResult } from "../types.js";

export type TirionRunOptions = {
  tirionBin: string;
  repoDir: string;
  prompt: string;
  access: string;
  permissionMode: string;
  timeoutMs?: number;
  dryRun?: boolean;
  allowedFile?: string;
};

export function buildFixPrompt(issue: { key: string; rule: string; filePath: string; line: number | null; message: string; severity: string; type: string }): string {
  const filePath = safeRelativePath(issue.filePath) ?? "";
  const location = issue.line ? `${filePath}:${issue.line}` : filePath;
  return [
    `Fix this SonarQube issue with the smallest safe change.`,
    `Issue key: ${sanitizeText(issue.key, 200)}`,
    `Rule: ${sanitizeText(issue.rule, 200)}`,
    `Type: ${sanitizeText(issue.type, 100)}`,
    `Severity: ${sanitizeText(issue.severity, 100)}`,
    `Location: ${location}`,
    `Message: ${sanitizeText(issue.message, 1000)}`,
    ``,
    `Constraints:`,
    `- Edit only the one file. Do not run any git command and do not commit.`,
    `- Change only ${filePath}. Any change to another file will be rejected and reverted.`,
    `- Do not refactor unrelated code.`,
    `- Keep behavior the same except fixing this issue.`,
    `- Do not add secrets or unsafe code.`,
    `- Make the single edit and stop. Do not run tests, typecheck or any shell command; the caller verifies. Keep behavior identical: for regex fixes preserve exact semantics, for example replace /\/+$/ with a loop or endsWith that still strips all trailing slashes.`,
    `Return a short summary of what changed.`
  ].join("\n");
}

export async function runTirionFix(options: TirionRunOptions): Promise<TirionResult> {
  if (options.dryRun) {
    return runDryRunFix(options);
  }

  const resultFile = path.join(os.tmpdir(), `tirion-result-${Date.now()}-${crypto.randomBytes(8).toString("hex")}.json`);
  const args = [
    "--cd",
    options.repoDir,
    "--access",
    options.access,
    "--prompt-permission-mode",
    options.permissionMode,
    "--format",
    "result-json",
    "--result-file",
    resultFile,
    "--timeout",
    String(Math.max(30, Math.floor((options.timeoutMs ?? 300000) / 1000))),
    "--prompt",
    options.prompt
  ];

  const proc = await runShell(options.tirionBin, args, {
    cwd: options.repoDir,
    timeoutMs: (options.timeoutMs ?? 300000) + 30000,
    allowNonZero: true
  });

  let raw: unknown = null;
  if (fs.existsSync(resultFile)) {
    try {
      raw = JSON.parse(fs.readFileSync(resultFile, "utf8"));
    } catch {
      raw = null;
    }
    try { fs.unlinkSync(resultFile); } catch { /* ignore */ }
  }

  const obj = (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null);
  const exitClassification = typeof obj?.exit_classification === "string" ? obj.exit_classification : null;
  const sessionId = typeof obj?.session_id === "string"
    ? obj.session_id
    : (typeof obj?.sessionId === "string" ? obj.sessionId : null);
  const finalText = typeof obj?.final_text === "string"
    ? obj.final_text
    : (typeof obj?.finalText === "string" ? obj.finalText : proc.stdout.trim());
  const ok = proc.exitCode === 0 && (exitClassification === null || exitClassification === "success");

  return {
    ok,
    exitCode: proc.exitCode,
    exitClassification,
    sessionId,
    finalText: sanitizeText(finalText, 4000),
    raw: raw ?? { stdout: sanitizeText(proc.stdout.slice(-2000), 2000), stderr: sanitizeText(proc.stderr.slice(-2000), 2000) }
  };
}

async function runDryRunFix(options: TirionRunOptions): Promise<TirionResult> {
  const m = options.prompt.match(/Location: ([^\n]+)/);
  const location = m?.[1]?.trim() ?? "";
  const [locationFile, linePart] = location.split(":");
  const requested = safeRelativePath(locationFile ?? "") ?? "";
  const allowed = safeRelativePath(options.allowedFile ?? "") ?? "";
  const target = requested || allowed;
  const filePath = target ? resolveIssuePath(options.repoDir, target) : null;
  const lineNum = Number(linePart);

  if (!filePath) {
    return { ok: false, exitCode: 1, exitClassification: "failure", sessionId: "dry-run", finalText: "DRY_RUN: unsafe file path rejected" };
  }
  if (allowed && requested && requested !== allowed) {
    return { ok: false, exitCode: 1, exitClassification: "failure", sessionId: "dry-run", finalText: "DRY_RUN: file outside issue scope rejected" };
  }
  if (!fs.existsSync(filePath)) {
    return { ok: false, exitCode: 1, exitClassification: "failure", sessionId: "dry-run", finalText: `DRY_RUN: file not found ${sanitizeText(target, 200)}` };
  }

  const original = fs.readFileSync(filePath, "utf8");
  const lines = original.split(/\r?\n/);
  const idx = Number.isFinite(lineNum) && lineNum > 0 ? lineNum - 1 : lines.findIndex((l) => l.length > 0);
  if (idx < 0 || idx >= lines.length) {
    return { ok: false, exitCode: 1, exitClassification: "failure", sessionId: "dry-run",     finalText: `DRY_RUN: line not found ${sanitizeText(location, 200)}` };
  }

  const line = lines[idx];
  let next = line;
  if (/\bvar\b/.test(line)) {
    next = line.replace(/\bvar\b/, "let");
  } else if (/!=\s*null/.test(line) && !/!==\s*null/.test(line)) {
    next = line.replace(/!=\s*null/, "!== null");
  } else if (/==\s*null/.test(line) && !/===\s*null/.test(line)) {
    next = line.replace(/==\s*null/, "=== null");
  } else if (!line.trim().startsWith("//") && line.trim().length > 0) {
  next = line;
    // Strip trailing whitespace character-by-character to avoid regex backtracking
    while (next.charCodeAt(next.length - 1) < 32 && next.charCodeAt(next.length - 1) >= 9) {
      next = next.slice(0, -1);
    }
    if (next === line) {
      // no-op safe marker: add a trailing comment only if truly nothing else to do
      next = line + " /* night-shift-reviewed */";
    }
  }

  if (next === line) {
    return { ok: false, exitCode: 1, exitClassification: "failure", sessionId: "dry-run", finalText: "DRY_RUN: no safe edit applicable" };
  }

  lines[idx] = next;
  fs.writeFileSync(filePath, lines.join("\n"), "utf8");
  return {
    ok: true,
    exitCode: 0,
    exitClassification: "success",
    sessionId: "dry-run",
    finalText: `DRY_RUN: applied mock fix at ${sanitizeText(location, 200)}`
  };
}
