import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { pickNextIssueWithOmega } from "../src/agents/reader.js";
import { runFixer } from "../src/agents/fixer.js";
import { decideGateWithOmega } from "../src/agents/gate.js";
import { reviewWithOmega } from "../src/agents/reviewer.js";
import { createInitialState, issueToRecord } from "../src/core/state.js";
import * as git from "../src/core/git.js";
import { runShell } from "../src/core/shell.js";
import type { OmegaApp } from "../src/core/omega.js";
import type { SafeIssue } from "../src/sonarqube/types.js";
import type { GateResult } from "../src/types.js";

const issue: SafeIssue = {
  key: "A1",
  rule: "typescript:S3504",
  severity: "MINOR",
  component: "p:src/a.ts",
  project: "p",
  line: 1,
  message: "Use const",
  type: "CODE_SMELL",
  status: "OPEN",
  filePath: "src/a.ts"
};

function fakeApp(responses: Record<string, string>, calls: string[]): OmegaApp {
  return {
    run: async (id: string) => {
      calls.push(id);
      return { content: responses[id] ?? "" };
    }
  } as unknown as OmegaApp;
}

test("Reader runs as Omega agent when configured", async () => {
  const calls: string[] = [];
  const app = fakeApp({ reader: "A1" }, calls);
  const state = createInitialState({ runId: "r1", targetRepo: "repo", targetBranch: "main", dryRun: true });
  const result = await pickNextIssueWithOmega([issue], state, app);
  assert.deepEqual(calls, ["reader"]);
  assert.equal(result.issue?.key, "A1");
});

test("Fixer runs as Omega agent when configured", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nsc-fixer-"));
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(path.join(dir, "src", "a.ts"), "var a = 1;\n", "utf8");

  const calls: string[] = [];
  const app = fakeApp({ fixer: "Change only src/a.ts to use let instead of var and keep behavior unchanged for this minimal Sonar fix." }, calls);
  const record = issueToRecord(issue);
  const { result } = await runFixer(record, {
    tirionBin: "tirion",
    repoDir: dir,
    access: "auto",
    permissionMode: "fail-on-ask",
    timeoutMs: 1000,
    dryRun: true,
    allowedFile: "src/a.ts",
    app
  });

  assert.deepEqual(calls, ["fixer"]);
  assert.equal(result.ok, true);
  assert.equal(fs.readFileSync(path.join(dir, "src", "a.ts"), "utf8").trim(), "let a = 1;");
});

test("Gate runs as Omega agent when configured", async () => {
  const calls: string[] = [];
  const app = fakeApp({ gate: "SKIP" }, calls);
  const gate: GateResult = { passed: true, status: "OK", detail: "ok", qualityGate: null };
  const result = await decideGateWithOmega(app, gate);
  assert.deepEqual(calls, ["gate"]);
  assert.equal(result.passed, false);
});

test("Reviewer runs as Omega agent when configured", async () => {
  const calls: string[] = [];
  const app = fakeApp({ reviewer: "Minimal fix, gate passed." }, calls);
  const record = issueToRecord(issue);
  const text = await reviewWithOmega({ record, gateStatus: "OK", gateDetail: "ok", diffFiles: ["src/a.ts"] }, app);
  assert.deepEqual(calls, ["reviewer"]);
  assert.equal(text, "Minimal fix, gate passed.");
});

test("git reset soft runs when HEAD differs from base after commit", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nsc-reset-"));
  await runShell("git", ["init", "-b", "main"], { cwd: dir });
  await runShell("git", ["config", "user.name", "Test"], { cwd: dir });
  await runShell("git", ["config", "user.email", "test@test.com"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "README.md"), "# Init\n", "utf8");
  await runShell("git", ["add", "README.md"], { cwd: dir });
  await runShell("git", ["commit", "-m", "init"], { cwd: dir });
  const baseCommit = (await git.git(["rev-parse", "HEAD"], dir)).stdout.trim();

  // Create branch and make a commit (simulating Tirion committing internally)
  await runShell("git", ["checkout", "-b", "fix-branch"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "README.md"), "# Init modified\n", "utf8");
  await runShell("git", ["add", "README.md"], { cwd: dir });
  await runShell("git", ["commit", "-m", "tirion commit"], { cwd: dir });
  const headBefore = (await git.git(["rev-parse", "HEAD"], dir)).stdout.trim();
  assert.notEqual(headBefore, baseCommit);

  // Run soft reset to base commit
  await git.softResetToCommit(dir, baseCommit);
  const headAfter = (await git.git(["rev-parse", "HEAD"], dir)).stdout.trim();
  assert.equal(headAfter, baseCommit);

  const changed = await git.listChangedFiles(dir);
  assert.deepEqual(changed, ["README.md"]);
});

