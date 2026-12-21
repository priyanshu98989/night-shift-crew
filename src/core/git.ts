import path from "node:path";
import { safeRelativePath } from "./scope.js";
import { runShell, type ShellResult } from "./shell.js";

export type GitContext = {
  repoDir: string;
};

export async function git(args: string[], repoDir: string, allowNonZero = false): Promise<ShellResult> {
  return runShell("git", args, { cwd: repoDir, allowNonZero, timeoutMs: 120000 });
}

function safeRef(value: string, label = "branch"): string {
  if (!/^(?!-)[A-Za-z0-9._/-]+$/.test(value) || value.includes("..") || value.includes("@{") || value.endsWith("/") || value.endsWith(".lock")) {
    throw new Error(`Invalid ${label} reference`);
  }
  return value;
}

export async function ensureRepo(repoDir: string): Promise<void> {
  const res = await git(["rev-parse", "--is-inside-work-tree"], repoDir, true);
  if (res.exitCode !== 0 || res.stdout.trim() !== "true") {
    throw new Error(`Target repo is not a git worktree: ${repoDir}`);
  }
}

export async function getCurrentBranch(repoDir: string): Promise<string> {
  const res = await git(["rev-parse", "--abbrev-ref", "HEAD"], repoDir);
  return res.stdout.trim();
}

export async function getHeadSha(repoDir: string): Promise<string> {
  const res = await git(["rev-parse", "HEAD"], repoDir);
  return res.stdout.trim();
}

export async function isDirty(repoDir: string): Promise<boolean> {
  const res = await git(["status", "--porcelain"], repoDir);
  return res.stdout.trim().length > 0;
}

export async function checkoutBranch(repoDir: string, branch: string, createFrom?: string): Promise<void> {
  const target = safeRef(branch);
  if (createFrom) {
    await git(["checkout", "-B", target, safeRef(createFrom, "base")], repoDir);
  } else {
    await git(["checkout", target], repoDir);
  }
}

export async function checkoutExistingOrCreate(repoDir: string, branch: string, base: string): Promise<void> {
  const target = safeRef(branch);
  const baseRefName = safeRef(base, "base");
  const local = await git(["rev-parse", "--verify", target], repoDir, true);
  if (local.exitCode === 0) {
    await git(["checkout", target], repoDir);
    return;
  }
  await git(["checkout", "-B", target, `origin/${baseRefName}`], repoDir, true).then(async (r) => {
    if (r.exitCode !== 0) {
      await git(["checkout", "-B", target, baseRefName], repoDir);
    }
  });
}

export async function pullFfOnly(repoDir: string, branch: string): Promise<void> {
  const target = safeRef(branch);
  await git(["checkout", target], repoDir);
  const r = await git(["pull", "--ff-only", "origin", target], repoDir, true);
  if (r.exitCode !== 0) {
    // best effort; local branch may be ahead or remote missing
  }
}

export async function pullFastForward(repoDir: string): Promise<void> {
  const branch = await getCurrentBranch(repoDir);
  await pullFfOnly(repoDir, branch);
}


export async function createBranchFrom(repoDir: string, branch: string, base: string): Promise<void> {
  const target = safeRef(branch);
  const baseRefName = safeRef(base, "base");
  await git(["fetch", "origin", baseRefName], repoDir, true);
  const baseRef = (await git(["rev-parse", "--verify", `origin/${baseRefName}`], repoDir, true)).exitCode === 0
    ? `origin/${baseRefName}`
    : baseRefName;
  await git(["checkout", "-B", target, baseRef], repoDir);
}

export async function listChangedFiles(repoDir: string): Promise<string[]> {
  const res = await git(["diff", "--name-only"], repoDir);
  const staged = await git(["diff", "--name-only", "--cached"], repoDir);
  const untracked = await git(["ls-files", "--others", "--exclude-standard"], repoDir);
  const all = [res.stdout, staged.stdout, untracked.stdout]
    .join("\n")
    .split(/\r?\n/)
    .map((s) => s.trim().replace(/\\/g, "/"))
    .filter(Boolean);
  return [...new Set(all)];
}

export async function stageFiles(repoDir: string, files: string[]): Promise<void> {
  if (files.length === 0) return;
  const safeFiles = files.map((file) => safeRelativePath(file));
  if (safeFiles.some((file) => file === null)) {
    throw new Error("Refusing to stage a path outside the repository");
  }
  await git(["add", "--", ...(safeFiles as string[])], repoDir);
}

export async function commitAll(repoDir: string, message: string): Promise<string> {
  await git(["commit", "-m", message], repoDir);
  return getHeadSha(repoDir);
}

export async function pushBranch(repoDir: string, branch: string): Promise<void> {
  await git(["push", "-u", "origin", safeRef(branch)], repoDir);
}

export async function checkoutBase(repoDir: string, base: string): Promise<void> {
  await git(["checkout", safeRef(base, "base")], repoDir);
}

export async function hardResetToRemoteBase(repoDir: string, base: string): Promise<void> {
  const baseRefName = safeRef(base, "base");
  await git(["fetch", "origin", baseRefName], repoDir, true);
  await git(["checkout", baseRefName], repoDir, true);
  const remote = await git(["rev-parse", "--verify", `origin/${baseRefName}`], repoDir, true);
  if (remote.exitCode === 0) {
    await git(["reset", "--hard", `origin/${baseRefName}`], repoDir, true);
  }
  await git(["clean", "-fd"], repoDir, true);
}

export async function deleteLocalBranch(repoDir: string, branch: string): Promise<void> {
  await git(["branch", "-D", safeRef(branch)], repoDir, true);
}

export async function softResetToCommit(repoDir: string, commitOrRef: string): Promise<void> {
  const ref = safeRef(commitOrRef, "commit");
  await git(["reset", "--soft", ref], repoDir);
}

export async function deleteRemoteBranch(repoDir: string, branch: string): Promise<void> {
  await git(["push", "origin", "--delete", safeRef(branch)], repoDir, true);
}

export async function mergeBranchFfOnly(repoDir: string, base: string, branch: string): Promise<void> {
  const baseRefName = safeRef(base, "base");
  const target = safeRef(branch);
  await checkoutBase(repoDir, baseRefName);
  const pull = await git(["pull", "--ff-only", "origin", baseRefName], repoDir, true);
  if (pull.exitCode !== 0) {
    // continue; may be local-only repo
  }
  await git(["merge", "--ff-only", target], repoDir);
}

export async function pushBase(repoDir: string, base: string): Promise<void> {
  await git(["push", "origin", safeRef(base, "base")], repoDir);
}

export async function isMerged(repoDir: string, base: string, branch: string): Promise<boolean> {
  const baseRefName = safeRef(base, "base");
  const target = safeRef(branch);
  const res = await git(["branch", "--merged", baseRefName], repoDir, true);
  if (res.exitCode !== 0) return false;
  return res.stdout.split(/\r?\n/).some((line) => line.replace("*", "").trim() === target);
}

export function repoDisplayName(repoDir: string): string {
  let cleaned = repoDir;
  while (cleaned.length > 0 && (cleaned.endsWith("/") || cleaned.endsWith("\\"))) {
    cleaned = cleaned.slice(0, -1);
  }
  return path.basename(cleaned);
}
