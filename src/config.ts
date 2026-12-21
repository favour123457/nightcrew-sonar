import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export type GateMode = "pr" | "branch";

export interface CrewConfig {
  targetRepoUrl: string;
  targetBaseBranch: string;
  targetTestCommand: string;
  sonarHostUrl: string;
  sonarOrg: string;
  sonarProjectKey: string;
  sonarToken: string;
  githubToken: string;
  githubApiUrl: string;
  gateMode: GateMode;
  discordWebhookUrl: string;
  runHours: number;
  pollMinutes: number;
  maxAttemptsPerIssue: number;
  /** Cap on issues started per night; 0 means unlimited. */
  maxFixesPerNight: number;
  tirionBin: string;
  tirionAccess: string;
  tirionPermissionMode: string;
  tirionTimeoutMs: number;
  sonarAnalysisTimeoutMs: number;
  sonarPollIntervalMs: number;
  targetTestTimeoutMs: number;
  cloneDir: string;
  runsDir: string;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const REQUIRED_KEYS = [
  "TARGET_REPO_URL",
  "SONAR_ORG",
  "SONAR_PROJECT_KEY",
  "SONAR_TOKEN",
  "GITHUB_TOKEN",
] as const;

/** Parse a simple .env file (KEY=VALUE, optional quotes, # comments). */
export function parseDotEnv(content: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

/**
 * Load `.env` from disk into `env` without overriding values already present.
 * Returns the keys that were added.
 */
export function loadDotEnv(
  env: NodeJS.ProcessEnv = process.env,
  filePath = ".env",
): string[] {
  if (!existsSync(filePath)) return [];
  const parsed = parseDotEnv(readFileSync(filePath, "utf8"));
  const added: string[] = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (env[key] === undefined) {
      env[key] = value;
      added.push(key);
    }
  }
  return added;
}

function readString(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback?: string,
): string {
  const value = env[key];
  if (value !== undefined && value.trim().length > 0) return value.trim();
  if (fallback !== undefined) return fallback;
  throw new ConfigError(`Missing required environment variable ${key}`);
}

function readNumber(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
  minimum: number,
): number {
  const raw = env[key];
  if (raw === undefined || raw.trim().length === 0) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < minimum) {
    throw new ConfigError(
      `Environment variable ${key} must be a number >= ${minimum} (got "${raw}")`,
    );
  }
  return value;
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return value.slice(0, end);
}

function validateUrlLike(key: string, value: string): void {
  const urlLike = /^(https?:\/\/|ssh:\/\/|git@|file:\/\/|\/)/;
  if (!urlLike.test(value)) {
    throw new ConfigError(
      `Environment variable ${key} must be an https/ssh/git/file URL or an absolute path (got "${value}")`,
    );
  }
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  baseDir: string = process.cwd(),
): CrewConfig {
  const missing = REQUIRED_KEYS.filter(
    (key) => env[key] === undefined || env[key]?.trim().length === 0,
  );
  if (missing.length > 0) {
    throw new ConfigError(
      `Missing required environment variable(s): ${missing.join(", ")}. Copy .env.example to .env and fill them in.`,
    );
  }

  const targetRepoUrl = readString(env, "TARGET_REPO_URL");
  validateUrlLike("TARGET_REPO_URL", targetRepoUrl);

  const sonarHostUrl = stripTrailingSlashes(
    readString(env, "SONAR_HOST_URL", "https://sonarcloud.io"),
  );
  validateUrlLike("SONAR_HOST_URL", sonarHostUrl);

  const gateModeRaw = readString(env, "GATE_MODE", "pr");
  if (gateModeRaw !== "pr" && gateModeRaw !== "branch") {
    throw new ConfigError(
      `Environment variable GATE_MODE must be "pr" or "branch" (got "${gateModeRaw}")`,
    );
  }

  const discordWebhookUrl = readString(env, "DISCORD_WEBHOOK_URL", "");

  const githubApiUrl = stripTrailingSlashes(
    readString(env, "GITHUB_API_URL", "https://api.github.com"),
  );
  validateUrlLike("GITHUB_API_URL", githubApiUrl);

  const absPath = (value: string): string => resolve(baseDir, value);
  const rawTirionBin = readString(env, "TIRION_BIN", "tirion");
  // A bare command name stays on PATH; anything with a path separator or a
  // leading dot is resolved once here so it never depends on a child cwd.
  const tirionBin =
    rawTirionBin.includes("/") ||
    rawTirionBin.includes("\\") ||
    rawTirionBin.startsWith(".")
      ? absPath(rawTirionBin)
      : rawTirionBin;

  return {
    targetRepoUrl,
    targetBaseBranch: readString(env, "TARGET_BASE_BRANCH", "main"),
    targetTestCommand: readString(env, "TARGET_TEST_COMMAND", ""),
    sonarHostUrl,
    sonarOrg: readString(env, "SONAR_ORG"),
    sonarProjectKey: readString(env, "SONAR_PROJECT_KEY"),
    sonarToken: readString(env, "SONAR_TOKEN"),
    githubToken: readString(env, "GITHUB_TOKEN"),
    githubApiUrl,
    gateMode: gateModeRaw,
    discordWebhookUrl,
    runHours: readNumber(env, "RUN_HOURS", 6.5, 0.01),
    pollMinutes: readNumber(env, "POLL_MINUTES", 15, 0.01),
    maxAttemptsPerIssue: Math.floor(
      readNumber(env, "MAX_ATTEMPTS_PER_ISSUE", 3, 1),
    ),
    maxFixesPerNight: Math.floor(readNumber(env, "MAX_FIXES_PER_NIGHT", 0, 0)),
    tirionBin,
    tirionAccess: readString(env, "TIRION_ACCESS", "workspace"),
    tirionPermissionMode: readString(
      env,
      "TIRION_PERMISSION_MODE",
      "auto-approve-ask",
    ),
    tirionTimeoutMs: readNumber(env, "TIRION_TIMEOUT_MS", 900_000, 1000),
    sonarAnalysisTimeoutMs: readNumber(
      env,
      "SONAR_ANALYSIS_TIMEOUT_MS",
      600_000,
      1000,
    ),
    sonarPollIntervalMs: readNumber(env, "SONAR_POLL_INTERVAL_MS", 15_000, 100),
    targetTestTimeoutMs: readNumber(
      env,
      "TARGET_TEST_TIMEOUT_MS",
      600_000,
      1000,
    ),
    cloneDir: absPath(readString(env, "CREW_CLONE_DIR", "var/clones/target")),
    runsDir: absPath(readString(env, "RUNS_DIR", "runs")),
  };
}

const SECRET_KEY_PATTERN =
  /(TOKEN|SECRET|PASSWORD|PASSWD|WEBHOOK_URL|API_KEY|PRIVATE_KEY)$/i;

/** Collect secret values that must never appear in logs or reports. */
export function collectSecrets(
  env: NodeJS.ProcessEnv = process.env,
  config?: CrewConfig,
): string[] {
  const secrets = new Set<string>();
  for (const [key, value] of Object.entries(env)) {
    if (value && value.length >= 4 && SECRET_KEY_PATTERN.test(key)) {
      secrets.add(value);
    }
  }
  if (config) {
    for (const value of [
      config.sonarToken,
      config.githubToken,
      config.discordWebhookUrl,
    ]) {
      if (value.length >= 4) secrets.add(value);
    }
  }
  return [...secrets];
}

/**
 * Environment for child processes that do not need the crew's credentials
 * (target tests, Tirion): everything except secret-looking variables.
 */
export function sanitizedChildEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (SECRET_KEY_PATTERN.test(key)) continue;
    clean[key] = value;
  }
  return clean;
}
