import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import type { CrewConfig } from "../../src/config.js";
import { runCommand } from "../../src/integrations/git.js";
import type { SafeIssue, SonarIssue } from "../../src/state/types.js";

export const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.test",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.test",
  GIT_TERMINAL_PROMPT: "0",
};

/** Create temp directories that are removed automatically after each test. */
export function useTempDirs(prefix: string): () => string {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return () => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };
}

export async function git(args: string[], cwd?: string): Promise<string> {
  const result = await runCommand("git", args, { cwd, env: GIT_ENV });
  if (result.exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (exit ${result.exitCode}): ${result.stderr}`,
    );
  }
  return result.stdout.trim();
}

export interface MakeOriginOptions {
  packageJson?: boolean;
}

/** Create a local origin repo whose main branch has one initial commit. */
export async function makeOrigin(
  dir: string,
  options: MakeOriginOptions = {},
): Promise<string> {
  const origin = join(dir, "origin");
  mkdirSync(join(origin, "src"), { recursive: true });
  await git(["init", "-b", "main"], origin);
  writeFileSync(
    join(origin, "src", "app.js"),
    "export function f(x) {\n  return x == null ? 0 : x;\n}\n",
  );
  writeFileSync(join(origin, "src", "app.test.js"), "export const ok = true;\n");
  if (options.packageJson) {
    writeFileSync(join(origin, "package.json"), '{ "name": "target" }\n');
  }
  await git(["add", "."], origin);
  await git(["commit", "-m", "initial"], origin);
  return origin;
}

export function makeTestConfig(
  dir: string,
  origin: string,
  tirionBin: string,
  overrides: Partial<CrewConfig> = {},
): CrewConfig {
  return {
    targetRepoUrl: origin,
    targetBaseBranch: "main",
    targetTestCommand: "true",
    sonarHostUrl: "https://sonarcloud.io",
    sonarOrg: "org",
    sonarProjectKey: "proj",
    sonarToken: "sonar-token-value",
    githubToken: "github-token-value",
    githubApiUrl: "https://api.github.com",
    gateMode: "pr",
    discordWebhookUrl: "",
    runHours: 6.5,
    pollMinutes: 15,
    maxAttemptsPerIssue: 3,
    maxFixesPerNight: 0,
    tirionBin,
    tirionAccess: "workspace",
    tirionPermissionMode: "auto-approve-ask",
    tirionTimeoutMs: 20_000,
    sonarAnalysisTimeoutMs: 1_000,
    sonarPollIntervalMs: 100,
    targetTestTimeoutMs: 5_000,
    cloneDir: join(dir, "clone"),
    runsDir: join(dir, "runs"),
    ...overrides,
  };
}

export function makeSonarIssue(
  overrides: Partial<SonarIssue> = {},
): SonarIssue {
  return {
    key: "AX-1",
    rule: "S2259",
    type: "BUG",
    severity: "MAJOR",
    project: "proj",
    file: "src/app.js",
    line: 2,
    message: "Fix this null check",
    flows: [],
    ...overrides,
  };
}

export function makeIssue(key = "AX-1"): SafeIssue {
  return {
    ...makeSonarIssue({ key }),
    estimatedFiles: ["src/app.js"],
  };
}
