import "dotenv/config";
import path from "node:path";
import { redactSecrets } from "./core/sanitize.js";

export type AppConfig = {
  sonarHost: string;
  sonarToken: string;
  sonarProjectKey: string;
  sonarOrg: string;
  targetRepo: string;
  targetBranch: string;
  githubToken: string;
  githubRepo: string;
  model: string;
  tirionBin: string;
  tirionAccess: string;
  tirionPermissionMode: string;
  maxIssuesPerRun: number;
  loopDelayMs: number;
  analysisPollMs: number;
  analysisTimeoutMs: number;
  maxRetries: number;
  dryRun: boolean;
  stateDir: string;
  logDir: string;
  reportDir: string;
};

function optional(name: string): string {
  return process.env[name]?.trim() ?? "";
}

function required(name: string): string {
  const value = optional(name);
  if (!value) {
    throw new Error(`Missing required env var: ${name}. Set it in .env (see .env.example).`);
  }
  return value;
}

function numberEnv(name: string, fallback: number): number {
  const raw = optional(name);
  if (!raw) {
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`Invalid numeric env var ${name}="${redactSecrets(raw)}"`);
  }
  return n;
}

function boolEnv(name: string, fallback: boolean): boolean {
  const raw = optional(name).toLowerCase();
  if (!raw) {
    return fallback;
  }
  if (["1", "true", "yes", "y"].includes(raw)) {
    return true;
  }
  if (["0", "false", "no", "n"].includes(raw)) {
    return false;
  }
  throw new Error(`Invalid boolean env var ${name}="${redactSecrets(raw)}"`);
}

export function loadConfig(requireSonar = true): AppConfig {
  let rawSonarHost = optional("SONAR_HOST") || "https://sonarcloud.io";
  while (rawSonarHost.endsWith("/")) {
    rawSonarHost = rawSonarHost.slice(0, -1);
  }
  const sonarHost = rawSonarHost;
  let parsedHost: URL;
  try {
    parsedHost = new URL(sonarHost);
  } catch {
    throw new Error("Invalid SONAR_HOST. Expected an absolute https:// URL.");
  }
  const allowInsecure = optional("ALLOW_INSECURE_SONAR").toLowerCase() === "true";
  if (parsedHost.protocol !== "https:" && !(parsedHost.protocol === "http:" && allowInsecure)) {
    throw new Error("SONAR_HOST must use https:// unless ALLOW_INSECURE_SONAR=true");
  }
  const sonarToken = requireSonar ? required("SONAR_TOKEN") : optional("SONAR_TOKEN");
  const sonarProjectKey = requireSonar ? required("SONAR_PROJECT_KEY") : optional("SONAR_PROJECT_KEY");
  const sonarOrg = requireSonar ? required("SONAR_ORG") : optional("SONAR_ORG");
  const model = optional("MODEL") || "google:gemini-2.0-flash";

  return {
    sonarHost,
    sonarToken,
    sonarProjectKey,
    sonarOrg,
    targetRepo: optional("TARGET_REPO"),
    targetBranch: optional("TARGET_BRANCH") || "main",
    githubToken: optional("GITHUB_TOKEN"),
    githubRepo: optional("GITHUB_REPO"),
    model,
    tirionBin: optional("TIRION_BIN") || "tirion",
    tirionAccess: optional("TIRION_ACCESS") || "auto",
    tirionPermissionMode: optional("TIRION_PERMISSION_MODE") || "fail-on-ask",
    maxIssuesPerRun: numberEnv("MAX_ISSUES_PER_RUN", 50),
    loopDelayMs: numberEnv("LOOP_DELAY_MS", 30000),
    analysisPollMs: numberEnv("ANALYSIS_POLL_MS", 20000),
    analysisTimeoutMs: numberEnv("ANALYSIS_TIMEOUT_MS", 900000),
    maxRetries: numberEnv("MAX_RETRIES", 3),
    dryRun: boolEnv("DRY_RUN", false),
    stateDir: path.resolve(optional("STATE_DIR") || "state"),
    logDir: path.resolve(optional("LOG_DIR") || "logs"),
    reportDir: path.resolve(optional("REPORT_DIR") || "reports")
  };
}

export function hasModelKey(model: string): boolean {
  const provider = model.split(":")[0]?.toLowerCase();
  const envByProvider: Record<string, string> = {
    openai: "OPENAI_API_KEY",
    anthropic: "ANTHROPIC_API_KEY",
    google: "GEMINI_API_KEY",
    gemini: "GEMINI_API_KEY",
    groq: "GROQ_API_KEY",
    openrouter: "OPENROUTER_API_KEY",
    xai: "XAI_API_KEY",
    deepseek: "DEEPSEEK_API_KEY",
    mistral: "MISTRAL_API_KEY",
    azure: "AZURE_OPENAI_API_KEY"
  };
  const envName = envByProvider[provider];
  if (!envName) {
    return false;
  }
  return optional(envName).length > 0;
}
