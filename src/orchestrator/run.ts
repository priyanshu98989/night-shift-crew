import fs from "node:fs";
import path from "node:path";
import { loadConfig, hasModelKey } from "../config.js";
import { Logger } from "../logger.js";
import { SonarQubeClient } from "../sonarqube/client.js";
import { filterSafeIssues } from "../sonarqube/filter.js";
import type { SafeIssue, SonarQualityGateStatus, SonarIssue } from "../sonarqube/types.js";
import { pickNextIssueWithOmega } from "../agents/reader.js";
import { runFixer } from "../agents/fixer.js";
import { canMerge, waitForQualityGate, decideGateWithOmega } from "../agents/gate.js";
import { reviewWithOmega } from "../agents/reviewer.js";
import { buildOmegaApp, type OmegaApp } from "../core/omega.js";
import {
  createInitialState,
  getResumeAction,
  isTerminalStatus,
  loadState,
  markStepFailure,
  newRunId,
  saveState,
  setCurrentIssue,
  transitionIssue,
  upsertIssue
} from "../core/state.js";
import { withRetry, sleep } from "../core/retry.js";
import { resolveIssuePath, safeRelativePath, validateChangedFiles } from "../core/scope.js";
import { redactSecrets, safeError, sanitizeText } from "../core/sanitize.js";
import * as git from "../core/git.js";
import {
  parseGitHubRepo,
  findPrForBranch,
  createPullRequest,
  getPullRequest,
  mergePullRequest,
  closePullRequest,
  type GitHubRepo
} from "../core/github.js";
import type { AppConfig } from "../config.js";
import type { GateResult, IssueRecord, RunState } from "../types.js";
import { generateMorningReport } from "../report/morning-report.js";

type SonarLike = {
  fetchOpenIssues(pageSize?: number): Promise<SafeIssue[] | SonarIssue[]>;
  fetchQualityGateStatus(pullRequest?: string): Promise<SonarQualityGateStatus>;
};

class MockSonarClient implements SonarLike {
  private readonly issues: SafeIssue[];
  private readonly repoDir: string;
  readonly mode: "pass" | "fail";

  constructor(repoDir: string, mode: "pass" | "fail" = "pass") {
    this.repoDir = repoDir;
    this.mode = mode;
    this.issues = buildMockIssues(repoDir);
  }

  async fetchOpenIssues(): Promise<SafeIssue[]> {
    return this.issues.filter((issue) => {
      const full = path.isAbsolute(issue.filePath) ? issue.filePath : path.join(this.repoDir, issue.filePath);
      if (!fs.existsSync(full)) return false;
      const content = fs.readFileSync(full, "utf8");
      return content.includes("var ") || content.includes("== null") || content.includes("!= null");
    });
  }

  async fetchQualityGateStatus(_pullRequest?: string): Promise<SonarQualityGateStatus> {
    const status = this.mode === "pass" ? "OK" : "ERROR";
    return {
      projectStatus: {
        status,
        conditions: [
          {
            status: status === "OK" ? "OK" : "ERROR",
            metricKey: "new_violations",
            comparator: "GT",
            errorThreshold: "0",
            actualValue: status === "OK" ? "0" : "2"
          }
        ],
        ignoredConditions: false
      }
    };
  }
}

function buildMockIssues(repoDir: string): SafeIssue[] {
  const candidates = ["src/sample.ts", "src/utils.ts", "src/index.ts"];
  const issues: SafeIssue[] = [];
  for (const rel of candidates) {
    const full = path.join(repoDir, rel);
    if (!fs.existsSync(full)) continue;
    const lines = fs.readFileSync(full, "utf8").split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (/\bvar\b/.test(line) || /[^!=]==\s*null|!=\s*null/.test(line)) {
        const rule = line.includes("var ") ? "typescript:S3504" : "typescript:S1440";
        const message = line.includes("var ")
          ? "Replace 'var' with 'let' or 'const'."
          : "Use strict equality.";
        issues.push({
          key: `MOCK-${rel.replace(/[^\w]/g, "_")}-${idx + 1}`,
          rule,
          severity: "MINOR",
          component: `mock:${rel}`,
          project: "mock",
          line: idx + 1,
          message,
          type: "CODE_SMELL",
          status: "OPEN",
          filePath: rel
        });
      }
    });
  }
  return issues;
}

function slug(input: string): string {
  return input.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30) || "issue";
}

function branchNameFor(record: { issueKey: string }): string {
  return `nightshift/${slug(record.issueKey)}`;
}

export type RunOverrides = {
  maxIssues?: number;
  dryRun?: boolean;
  failGate?: boolean;
};

export async function runNightCrew(overrides: RunOverrides = {}): Promise<void> {
  const envConfig = loadConfig(false);
  const explicitDryRun = overrides.dryRun ?? envConfig.dryRun;
  const config = loadConfig(!explicitDryRun);
  const runConfig: AppConfig = {
    ...config,
    dryRun: overrides.dryRun ?? config.dryRun,
    maxIssuesPerRun: overrides.maxIssues ?? config.maxIssuesPerRun
  };
  const dryRun = runConfig.dryRun;
  const state = loadOrCreateState(runConfig);
  const logger = new Logger(runConfig.logDir, state.runId);
  const resuming = fs.existsSync(path.join(runConfig.stateDir, "run.json")) && state.issues && Object.keys(state.issues).length > 0 && state.updatedAt !== state.startedAt;

  const omegaApp: OmegaApp | null = hasModelKey(runConfig.model)
    ? buildOmegaApp(runConfig.model)
    : null;

  logger.info(resuming ? "RUN_RESUME" : "RUN_START", resuming ? "Resuming night crew run" : "Starting night crew run", {
    runId: state.runId,
    dryRun,
    targetRepo: runConfig.targetRepo,
    targetBranch: runConfig.targetBranch,
    model: runConfig.model,
    modelKeyPresent: hasModelKey(runConfig.model)
  });

  if (!runConfig.targetRepo) {
    throw new Error("TARGET_REPO is required. Set it in .env to a local git repo path.");
  }
  const repoDir = path.resolve(runConfig.targetRepo);
  if (!fs.existsSync(repoDir)) {
    throw new Error(`TARGET_REPO does not exist: ${repoDir}`);
  }
  await git.ensureRepo(repoDir);

  const sonar: SonarLike = dryRun
    ? new MockSonarClient(repoDir, overrides.failGate ? "fail" : "pass")
    : new SonarQubeClient({
        host: runConfig.sonarHost,
        token: runConfig.sonarToken,
        projectKey: runConfig.sonarProjectKey,
        organization: runConfig.sonarOrg
      });

  let githubOpts: { token: string; repo: GitHubRepo } | null = null;
  if (!dryRun) {
    if (!runConfig.githubToken) {
      throw new Error("GITHUB_TOKEN is required for PR flow. Set it in .env.");
    }
    if (!runConfig.githubRepo) {
      throw new Error("GITHUB_REPO is required for PR flow (owner/repo). Set it in .env.");
    }
    githubOpts = { token: runConfig.githubToken, repo: parseGitHubRepo(runConfig.githubRepo) };
  }

  if (state.baselineOpenIssues === null) {
    const baseline = await safeFetchIssues(sonar, runConfig, logger);
    state.baselineOpenIssues = baseline.length;
    try {
      const gate = await sonar.fetchQualityGateStatus();
      state.baselineQualityGate = gate.projectStatus.status;
    } catch (err) {
      logger.warn("STEP_FAILED", "Could not fetch baseline quality gate", { error: safeError(err) });
    }
    saveState(runConfig.stateDir, state);
  }

  if (state.currentIssueKey) {
    const current = state.issues[state.currentIssueKey];
    if (current && !isTerminalStatus(current.status)) {
      logger.info("RUN_RESUME", `Resuming issue ${current.issueKey} at step ${current.step}`, { step: current.step }, current.issueKey);
      await processIssue(current, runConfig, state, logger, sonar, repoDir, githubOpts, omegaApp);
    } else {
      setCurrentIssue(state, null);
      saveState(runConfig.stateDir, state);
    }
  }

  let processed = 0;
  while (processed < runConfig.maxIssuesPerRun) {
    let issues: SafeIssue[];
    try {
      issues = await safeFetchIssues(sonar, runConfig, logger);
    } catch (err) {
      logger.error("STEP_FAILED", "Failed to fetch issues; will retry after delay", { error: safeError(err) });
      state.stats.failedSteps += 1;
      saveState(runConfig.stateDir, state);
      await sleep(runConfig.loopDelayMs);
      continue;
    }

    const pick = await pickNextIssueWithOmega(issues, state, omegaApp);
    if (!pick.issue) {
      logger.info("ISSUES_FETCHED", `No more issues: ${pick.reason}`, { remaining: 0 });
      break;
    }

    const issue = pick.issue;
    const record = upsertIssue(state, issue);
    record.branch = record.branch ?? branchNameFor(record);
    setCurrentIssue(state, issue.key);
    saveState(runConfig.stateDir, state);
    logger.info("ISSUE_PICKED", pick.reason, { issueKey: issue.key, file: issue.filePath, line: issue.line, rule: issue.rule }, issue.key);

    await processIssue(record, runConfig, state, logger, sonar, repoDir, githubOpts, omegaApp);

    setCurrentIssue(state, null);
    saveState(runConfig.stateDir, state);
    processed += 1;
    await sleep(Math.min(runConfig.loopDelayMs, 5000));
  }

  try {
    const finalIssues = await safeFetchIssues(sonar, runConfig, logger);
    state.finalOpenIssues = finalIssues.length;
    const gate = await sonar.fetchQualityGateStatus();
    state.finalQualityGate = gate.projectStatus.status;
  } catch (err) {
    logger.warn("STEP_FAILED", "Could not fetch final metrics", { error: safeError(err) });
  }

  state.status = "completed";
  saveState(runConfig.stateDir, state);

  const reportPaths = generateMorningReport(state, logger.filePath, runConfig.reportDir);
  logger.info("REPORT_GENERATED", "Morning report generated", { ...reportPaths });
  logger.info("RUN_END", "Night crew run finished", { stats: state.stats, status: state.status });
}

async function processIssue(
  record: IssueRecord,
  config: AppConfig,
  state: RunState,
  logger: Logger,
  sonar: SonarLike,
  repoDir: string,
  githubOpts: { token: string; repo: GitHubRepo } | null,
  omegaApp: OmegaApp | null
): Promise<void> {
  try {
    await processIssueSteps(record, config, state, logger, sonar, repoDir, githubOpts, omegaApp);
  } catch (err) {
    const message = safeError(err);
    markStepFailure(state, record.issueKey, message);
    logger.error("STEP_FAILED", "Issue processing failed; reverting/skipping", { error: message, step: record.step }, record.issueKey);
    await safeRevert(record, config, state, logger, repoDir, `error:${message}`, githubOpts);
    setCurrentIssue(state, null);
    saveState(config.stateDir, state);
  }
}

async function processIssueSteps(
  record: IssueRecord,
  config: AppConfig,
  state: RunState,
  logger: Logger,
  sonar: SonarLike,
  repoDir: string,
  githubOpts: { token: string; repo: GitHubRepo } | null,
  omegaApp: OmegaApp | null
): Promise<void> {
  const issueKey = record.issueKey;
  const branch = record.branch ?? branchNameFor(record);
  const allowedFile = safeRelativePath(record.filePath);
  let diffFiles: string[] = [];

  if (!allowedFile) {
    logger.warn("DIFF_REJECTED", "Issue file path is outside the repository scope", { file: sanitizeText(record.filePath) }, issueKey);
    await safeRevert(record, config, state, logger, repoDir, "unsafe_file_path", githubOpts);
    return;
  }

  await git.ensureRepo(repoDir);
  const dirty = await git.isDirty(repoDir);
  if (dirty && (record.step === "picked" || record.step === "branch_created")) {
    await git.hardResetToRemoteBase(repoDir, config.targetBranch);
  }

  let action = getResumeAction(record);

  if (action === "tirion") {
    if (record.step === "tirion_running") {
      const changed = await git.listChangedFiles(repoDir);
      if (changed.length > 0) {
        logger.warn("RUN_RESUME", "Found existing diff after interrupted Tirion run; continuing without duplicate Tirion call", { changed }, issueKey);
        transitionIssue(state, issueKey, "tirion_done", "resumed from existing diff");
        saveState(config.stateDir, state);
        action = "commit";
      } else if (record.tirionExit !== null) {
        logger.warn("RUN_RESUME", "Tirion result already recorded; not re-running", { exit: record.tirionExit }, issueKey);
        transitionIssue(state, issueKey, "tirion_done", "resumed from recorded tirion result");
        saveState(config.stateDir, state);
        action = "commit";
      } else {
        logger.warn("RUN_RESUME", "Tirion was interrupted with no diff/result; skipping to avoid a duplicate call", {}, issueKey);
        transitionIssue(state, issueKey, "skipped", "tirion_interrupted");
        saveState(config.stateDir, state);
        return;
      }
    }

    if (getResumeAction(state.issues[issueKey]) === "tirion") {
      await ensureBranch(record, config, state, logger, repoDir, branch);
      transitionIssue(state, issueKey, "tirion_running", "invoking tirion --prompt");
      record.attempts += 1;
      state.stats.tirionCalls += 1;
      saveState(config.stateDir, state);
      logger.info("TIRION_START", "Running Tirion fixer", { branch, attempt: record.attempts, file: record.filePath }, issueKey);

      const { result } = await runFixer(record, {
        tirionBin: config.tirionBin,
        repoDir,
        access: config.tirionAccess,
        permissionMode: config.tirionPermissionMode,
        timeoutMs: 300000,
        dryRun: config.dryRun,
        allowedFile,
        app: omegaApp
      });

      record.tirionSessionId = result.sessionId;
      record.tirionExit = result.exitCode;
      saveState(config.stateDir, state);
      logger.info("TIRION_END", "Tirion finished", {
        ok: result.ok,
        exitCode: result.exitCode,
        exitClassification: result.exitClassification,
        sessionId: result.sessionId
      }, issueKey);

      if (!result.ok) {
        const reason = result.exitClassification === "permission_fail" ? "permission_denied" : `tirion_failed:${result.exitClassification ?? result.exitCode}`;
        await safeRevert(record, config, state, logger, repoDir, reason, githubOpts);
        return;
      }

      transitionIssue(state, issueKey, "tirion_done", "tirion reported success");
      saveState(config.stateDir, state);

      const baseCommit = (await git.git(["rev-parse", `origin/${config.targetBranch}`], repoDir, true)).exitCode === 0
        ? (await git.git(["rev-parse", `origin/${config.targetBranch}`], repoDir)).stdout.trim()
        : (await git.git(["rev-parse", config.targetBranch], repoDir)).stdout.trim();
      const currentHead = await git.getHeadSha(repoDir);
      if (baseCommit && currentHead && baseCommit !== currentHead) {
        await git.softResetToCommit(repoDir, baseCommit);
        logger.info("TIRION_END", "Repository HEAD differed from base commit after Tirion run; ran git reset --soft", { baseCommit, currentHead }, issueKey);
      }

      action = "commit";
    }
  }

  if (action === "commit") {
    await ensureBranch(record, config, state, logger, repoDir, branch);
    const changed = await git.listChangedFiles(repoDir);
    diffFiles = changed;
    logger.info("DIFF_VALIDATED", "Checking diff scope", { changed }, issueKey);

    const disallowed = validateChangedFiles(changed, allowedFile);
    if (changed.length === 0) {
      logger.warn("DIFF_REJECTED", "No changes produced by Tirion", { changed }, issueKey);
      await safeRevert(record, config, state, logger, repoDir, "no_change", githubOpts);
      return;
    }
    if (disallowed.length > 0) {
      logger.warn("DIFF_REJECTED", "Diff touches files outside the issue scope", { changed, disallowed }, issueKey);
      await safeRevert(record, config, state, logger, repoDir, "overscoped_diff", githubOpts);
      return;
    }

    transitionIssue(state, issueKey, "diff_validated", "diff scoped to issue file");
    saveState(config.stateDir, state);

    await git.stageFiles(repoDir, changed);
    const message = sanitizeText(`fix(sonar): ${record.rule} ${record.filePath}:${record.line ?? 0} (${record.issueKey})`, 200).replace(/[\r\n]+/g, " ");
    const sha = await git.commitAll(repoDir, message);
    record.commitSha = sha;
    transitionIssue(state, issueKey, "committed", `commit ${sha}`);
    saveState(config.stateDir, state);
    logger.info("COMMIT_CREATED", "Committed fix", { sha, changed }, issueKey);
    action = "push";
  }

  if (action === "push") {
    await ensureBranch(record, config, state, logger, repoDir, branch);
    if (!record.commitSha) {
      record.commitSha = await git.getHeadSha(repoDir);
    }
    await withRetry(async () => {
      await git.pushBranch(repoDir, branch);
    }, {
      attempts: config.maxRetries,
      baseDelayMs: 2000,
      label: "git push",
      onRetry: ({ attempt, delayMs, error }) => {
        logger.warn("STEP_RETRY", "Push failed, retrying", { attempt, delayMs, error: safeError(error) }, issueKey);
      }
    });
    transitionIssue(state, issueKey, "pushed", `pushed ${branch}`);
    saveState(config.stateDir, state);
    logger.info("PUSHED", "Pushed branch", { branch }, issueKey);
    action = "pr";
  }

  if (action === "pr") {
    if (config.dryRun) {
      record.prNumber = record.prNumber ?? 1;
      record.prUrl = record.prUrl ?? "dry-run://pr/1";
      logger.info("PR_OPENED", "Dry-run PR ready", { branch, prNumber: record.prNumber }, issueKey);
      transitionIssue(state, issueKey, "pr_opened", "dry-run pull request ready");
      saveState(config.stateDir, state);
      action = "gate";
    } else {
      if (!githubOpts) {
        throw new Error("GitHub PR client is not configured");
      }
      let pr = record.prNumber ? await getPullRequest(githubOpts, record.prNumber) : await findPrForBranch(githubOpts, branch);
      let created = false;
      if (!pr) {
        pr = await createPullRequest(githubOpts, {
          title: sanitizeText(`fix(sonar): ${record.rule} (${record.issueKey})`, 200),
          head: branch,
          base: config.targetBranch,
          body: [
            `SonarQube issue: ${sanitizeText(record.issueKey, 200)}`,
            `Rule: ${sanitizeText(record.rule, 200)}`,
            `File: ${sanitizeText(record.filePath, 200)}:${record.line ?? "?"}`,
            `Message: ${sanitizeText(record.message, 1000)}`,
            "",
            "Automated by Tech Debt Night Crew. Merge only when SonarQube quality gate on this PR passes."
          ].join("\n")
        });
        created = true;
      }
      record.prNumber = pr.number;
      record.prUrl = pr.url;
      logger.info(created ? "PR_OPENED" : "RUN_RESUME", created ? "Pull request created" : "Reusing existing pull request", { branch, prNumber: pr.number, url: pr.url, state: pr.state }, issueKey);
      saveState(config.stateDir, state);

      if (pr.state !== "open") {
        const reason = pr.state === "merged" ? "pr_already_merged" : "pr_already_closed";
        logger.warn("RUN_RESUME", "PR is no longer open; skipping to avoid a duplicate", { prNumber: pr.number, state: pr.state }, issueKey);
        transitionIssue(state, issueKey, "skipped", reason);
        saveState(config.stateDir, state);
        return;
      }

      transitionIssue(state, issueKey, "pr_opened", created ? "pull request created" : "existing open pull request reused");
      saveState(config.stateDir, state);
      action = "gate";
    }
  }

  if (action === "reject") {
    const reason = record.reason ?? (record.qualityGate === "OK" ? "quality_gate_not_ok" : "quality_gate_failed");
    logger.info("GATE_RESULT", "Resuming failed quality gate; closing PR", { status: record.qualityGate, reason, pr: record.prNumber }, issueKey);
    await closeAndRevert(record, config, state, logger, repoDir, reason, githubOpts);
    return;
  }

  if (action === "gate") {
    if (!config.dryRun && !record.prNumber) {
      await closeAndRevert(record, config, state, logger, repoDir, "missing_pr_number", githubOpts);
      return;
    }
    transitionIssue(state, issueKey, "waiting_analysis", "waiting for SonarQube analysis/quality gate on PR");
    saveState(config.stateDir, state);

    const prKey = config.dryRun ? undefined : String(record.prNumber);
    let gate = await waitForQualityGate(sonar as SonarQubeClient, {
      pollMs: config.analysisPollMs,
      timeoutMs: config.analysisTimeoutMs,
      dryRun: config.dryRun,
      pullRequest: prKey,
      onPoll: ({ attempt, elapsedMs, status }) => {
        logger.info("ANALYSIS_POLL", "Polled quality gate", { attempt, elapsedMs, status, pr: record.prNumber }, issueKey);
      }
    });
    gate = await decideGateWithOmega(omegaApp, gate);

    record.qualityGate = gate.status;
    transitionIssue(state, issueKey, "gate_checked", sanitizeText(gate.detail, 500));
    saveState(config.stateDir, state);
    logger.info("GATE_RESULT", gate.passed ? "Quality gate passed" : "Quality gate not passed", { status: gate.status, detail: sanitizeText(gate.detail, 500), pr: record.prNumber }, issueKey);

    const review = await reviewWithOmega({ record, gateStatus: gate.status, gateDetail: gate.detail, diffFiles: diffFiles.length > 0 ? diffFiles : [allowedFile] }, omegaApp);
    logger.info("REPORT_GENERATED", "Reviewer summary", { review: sanitizeText(review, 1000) }, issueKey);

    if (!canMerge(gate) || record.qualityGate !== "OK") {
      const reason = gate.detail.includes("Timed out") ? "analysis_timeout" : "quality_gate_failed";
      await closeAndRevert(record, config, state, logger, repoDir, reason, githubOpts);
      return;
    }
    action = "merge";
  }

  if (action === "merge") {
    if (record.qualityGate !== "OK") {
      await closeAndRevert(record, config, state, logger, repoDir, "quality_gate_not_ok", githubOpts);
      return;
    }

    if (!config.dryRun) {
      if (!record.prNumber) {
        await closeAndRevert(record, config, state, logger, repoDir, "missing_pr_number", githubOpts);
        return;
      }
      try {
        const fresh = await sonar.fetchQualityGateStatus(String(record.prNumber));
        const freshGate: GateResult = {
          passed: fresh.projectStatus.status === "OK",
          status: fresh.projectStatus.status,
          detail: `Fresh PR gate check: ${fresh.projectStatus.status}`,
          qualityGate: fresh
        };
        const decided = await decideGateWithOmega(omegaApp, freshGate);
        record.qualityGate = decided.status;
        saveState(config.stateDir, state);
        logger.info("GATE_RESULT", "Re-checked PR quality gate before merge", { status: decided.status, pr: record.prNumber }, issueKey);
        if (!canMerge(decided)) {
          await closeAndRevert(record, config, state, logger, repoDir, "quality_gate_failed_on_resume", githubOpts);
          return;
        }
      } catch (error) {
        await closeAndRevert(record, config, state, logger, repoDir, `quality_gate_fetch_failed:${safeError(error, 120)}`, githubOpts);
        return;
      }
    }

    if (config.dryRun) {
      await git.checkoutBase(repoDir, config.targetBranch);
      await git.mergeBranchFfOnly(repoDir, config.targetBranch, branch).catch(async () => {
        await git.checkoutBase(repoDir, config.targetBranch);
      });
      transitionIssue(state, issueKey, "merged", "dry-run PR merged locally");
      saveState(config.stateDir, state);
      logger.info("PR_MERGED", "Dry-run PR merged", { branch }, issueKey);
      logger.info("MERGED", "Dry-run merge completed", { branch }, issueKey);
      await git.deleteLocalBranch(repoDir, branch);
      return;
    }

    if (!githubOpts) {
      throw new Error("GitHub PR client is not configured");
    }
    const currentPr = await getPullRequest(githubOpts, record.prNumber!);
    if (currentPr.state === "merged") {
      logger.warn("RUN_RESUME", "PR already merged; skipping merge call", { prNumber: record.prNumber }, issueKey);
      transitionIssue(state, issueKey, "skipped", "pr_already_merged");
      saveState(config.stateDir, state);
      return;
    }
    if (currentPr.state !== "open") {
      await closeAndRevert(record, config, state, logger, repoDir, "pr_not_open", githubOpts);
      return;
    }

    await withRetry(async () => {
      const title = sanitizeText(`fix(sonar): ${record.issueKey} ${record.rule}`, 200).replace(/[\r\n]+/g, " ");
      await mergePullRequest(githubOpts, record.prNumber!, title);
    }, {
      attempts: config.maxRetries,
      baseDelayMs: 2000,
      label: "merge PR",
      onRetry: ({ attempt, delayMs, error }) => {
        logger.warn("STEP_RETRY", "PR merge failed, retrying", { attempt, delayMs, error: safeError(error) }, issueKey);
      }
    });
    transitionIssue(state, issueKey, "merged", "pull request merged after PR quality gate passed");
    saveState(config.stateDir, state);
    logger.info("PR_MERGED", "PR merged", { branch, prNumber: record.prNumber, url: record.prUrl }, issueKey);
    logger.info("MERGED", "Merged fix branch via PR", { branch, base: config.targetBranch }, issueKey);
    await git.checkoutBase(repoDir, config.targetBranch);
    await withRetry(() => git.pullFastForward(repoDir), {
      attempts: config.maxRetries,
      baseDelayMs: 2000,
      label: "git pull after merge",
      onRetry: ({ attempt, delayMs, error }) => logger.warn("STEP_RETRY", "Post-merge pull failed", { attempt, delayMs, error: safeError(error) }, issueKey)
    }).catch(() => undefined);
    await git.deleteLocalBranch(repoDir, branch);
    await git.deleteRemoteBranch(repoDir, branch).catch(() => undefined);
  }
}

async function ensureBranch(record: IssueRecord, config: AppConfig, state: RunState, logger: Logger, repoDir: string, branch: string): Promise<void> {
  if (record.branch && record.step !== "picked") {
    const current = await git.getCurrentBranch(repoDir);
    if (current !== record.branch) {
      await git.checkoutExistingOrCreate(repoDir, record.branch, config.targetBranch);
    }
    return;
  }
  await git.createBranchFrom(repoDir, branch, config.targetBranch);
  record.branch = branch;
  transitionIssue(state, record.issueKey, "branch_created", `branch ${branch}`);
  saveState(config.stateDir, state);
  logger.info("BRANCH_CREATED", "Created/resetted work branch", { branch, base: config.targetBranch }, record.issueKey);
}

async function closeAndRevert(
  record: IssueRecord,
  config: AppConfig,
  state: RunState,
  logger: Logger,
  repoDir: string,
  reason: string,
  githubOpts: { token: string; repo: GitHubRepo } | null
): Promise<void> {
  if (!config.dryRun && githubOpts && record.prNumber) {
    try {
      const pr = await getPullRequest(githubOpts, record.prNumber);
      if (pr.state === "open") {
        await closePullRequest(githubOpts, record.prNumber);
        logger.info("PR_CLOSED", "Closed PR after failed gate", { prNumber: record.prNumber, url: record.prUrl }, record.issueKey);
      }
    } catch (err) {
      logger.warn("STEP_FAILED", "Could not close PR (continuing)", { error: safeError(err) }, record.issueKey);
    }
  }
  await safeRevert(record, config, state, logger, repoDir, reason, githubOpts);
}

async function safeRevert(
  record: IssueRecord,
  config: AppConfig,
  state: RunState,
  logger: Logger,
  repoDir: string,
  reason: string,
  githubOpts: { token: string; repo: GitHubRepo } | null
): Promise<void> {
  logger.warn("REVERTED", "Reverting issue attempt", { reason, branch: record.branch }, record.issueKey);
  try {
    await git.hardResetToRemoteBase(repoDir, config.targetBranch);
    if (record.branch) {
      await git.deleteLocalBranch(repoDir, record.branch);
      if (record.step === "pushed" || record.step === "pr_opened" || record.step === "waiting_analysis" || record.step === "gate_checked") {
        if (config.dryRun) {
          await git.deleteRemoteBranch(repoDir, record.branch).catch(() => undefined);
        } else if (githubOpts && record.prNumber) {
          // PR already closed by closeAndRevert; leave remote branch for audit.
        }
      }
    }
  } catch (err) {
    logger.error("STEP_FAILED", "Cleanup after revert failed (continuing)", { error: safeError(err) }, record.issueKey);
  }
  record.reason = reason;
  if (!isTerminalStatus(record.status)) {
    const terminal = reason === "no_change" || reason === "analysis_timeout" || reason === "permission_denied" || reason === "tirion_interrupted" || reason === "unsafe_file_path" || reason === "overscoped_diff" || reason.startsWith("quality_gate") || reason.startsWith("pr_already") || reason.startsWith("missing_pr") ? "skipped" : "reverted";
    transitionIssue(state, record.issueKey, terminal, reason);
  } else {
    record.reason = reason;
  }
  setCurrentIssue(state, null);
  saveState(config.stateDir, state);
}

async function safeFetchIssues(sonar: SonarLike, config: AppConfig, logger: Logger): Promise<SafeIssue[]> {
  const raw = await withRetry(() => sonar.fetchOpenIssues(200), {
    attempts: config.maxRetries,
    baseDelayMs: 2000,
    label: "fetchOpenIssues",
    onRetry: ({ attempt, delayMs, error }) => logger.warn("STEP_RETRY", "SonarQube fetch failed, retrying", { attempt, delayMs, error: safeError(error) })
  });
  const maybeSafe = raw as Array<SafeIssue | SonarIssue>;
  const hasFilePath = maybeSafe.length === 0 || "filePath" in (maybeSafe[0] as object);
  const safe = hasFilePath ? (maybeSafe as SafeIssue[]) : filterSafeIssues(maybeSafe as SonarIssue[]);
  logger.info("ISSUES_FETCHED", "Fetched issues", { count: safe.length, dryRun: config.dryRun });
  return safe;
}

function loadOrCreateState(config: AppConfig): RunState {
  const existing = loadState(config.stateDir);
  if (existing && existing.status === "running") {
    return existing;
  }
  if (existing && existing.status !== "running") {
    const archive = path.join(config.stateDir, `run-${existing.runId}.json`);
    fs.mkdirSync(config.stateDir, { recursive: true });
    fs.writeFileSync(archive, JSON.stringify(existing, null, 2));
  }
  const state = createInitialState({
    runId: newRunId(),
    targetRepo: config.targetRepo,
    targetBranch: config.targetBranch,
    dryRun: config.dryRun
  });
  saveState(config.stateDir, state);
  return state;
}


