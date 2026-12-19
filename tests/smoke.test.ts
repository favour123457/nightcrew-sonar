import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CrewConfig } from "../src/config.js";
import { runCommand } from "../src/integrations/git.js";
import { createTirionRunner } from "../src/crew/fixer.js";
import { guardSmokeGit, runSmoke } from "../src/crew/smoke.js";
import type { SonarIssue } from "../src/state/types.js";
import { memoryLogger } from "./helpers/memory-logger.js";
import { createFakeRemoteGit } from "./helpers/fake-remote.js";

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "night-crew-smoke-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.test",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.test",
  GIT_TERMINAL_PROMPT: "0",
};

async function git(args: string[], cwd: string): Promise<void> {
  const result = await runCommand("git", args, { cwd, env: GIT_ENV });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
}

async function makeOrigin(dir: string): Promise<string> {
  const origin = join(dir, "origin");
  mkdirSync(join(origin, "src"), { recursive: true });
  await git(["init", "-b", "main"], origin);
  writeFileSync(
    join(origin, "src", "app.js"),
    "export function f(x) {\n  return x == null ? 0 : x;\n}\n",
  );
  writeFileSync(join(origin, "src", "app.test.js"), "export const ok = true;\n");
  await git(["add", "."], origin);
  await git(["commit", "-m", "initial"], origin);
  return origin;
}

function makeConfig(dir: string, origin: string, tirionBin: string): CrewConfig {
  return {
    targetRepoUrl: origin,
    targetBaseBranch: "main",
    targetTestCommand: "",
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
    targetTestTimeoutMs: 1_000,
    cloneDir: join(dir, "clone"),
    runsDir: join(dir, "runs"),
  };
}

function safeSonarIssue(overrides: Partial<SonarIssue> = {}): SonarIssue {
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

function writeFakeTirion(dir: string, behavior: "ok" | "config"): string {
  const scriptPath = join(dir, `fake-tirion-${behavior}.mjs`);
  const script = `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
let dir = process.cwd();
let out = null;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "-C") dir = args[i + 1];
  else if (args[i] === "--output-last-message") out = args[i + 1];
}
if (${JSON.stringify(behavior)} === "ok") {
  const app = join(dir, "src/app.js");
  writeFileSync(app, readFileSync(app, "utf8").replace("x == null", "x === null"));
  const test = join(dir, "src/app.test.js");
  writeFileSync(test, readFileSync(test, "utf8") + "// tirion edit\\n");
} else {
  writeFileSync(join(dir, "package.json"), "{}\\n");
}
if (out) writeFileSync(out, "fake tirion: smoke ok\\n");
process.exit(0);
`;
  writeFileSync(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}

describe("runSmoke", () => {
  it("fixes one safe issue locally and never pushes", async () => {
    const dir = tempDir();
    const origin = await makeOrigin(dir);
    const config = makeConfig(dir, origin, writeFakeTirion(dir, "ok"));
    const logger = memoryLogger();
    const { git: gitClient, remote } = createFakeRemoteGit(GIT_ENV);
    const tirion = createTirionRunner({ config });

    const result = await runSmoke({
      logger,
      config,
      git: gitClient,
      tirion,
      sonar: {
        fetchOpenIssues: async () => [
          safeSonarIssue(),
          safeSonarIssue({ key: "AX-2", severity: "BLOCKER" }),
        ],
      },
    });

    expect(result.outcome).toBe("fixed-not-pushed");
    expect(result.issue?.key).toBe("AX-1");
    expect(result.branch).toBe("night-crew/AX-1");
    expect(result.files).toEqual(["src/app.js", "src/app.test.js"]);
    expect(result.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(remote.pushed).toEqual([]);
    expect(remote.branches.size).toBe(0);
    expect(
      await gitClient.localBranchExists(config.cloneDir, "night-crew/AX-1"),
    ).toBe(true);
    expect(
      logger.lines.some((line) => line.startsWith("[Scout] fetched 2 open issue")),
    ).toBe(true);
    expect(
      logger.lines.some((line) => line.startsWith("[Triage] scored 2 issue")),
    ).toBe(true);
    expect(
      logger.lines.some((line) => line.includes("nothing pushed")),
    ).toBe(true);
  });

  it("reports no eligible issue without touching the clone", async () => {
    const dir = tempDir();
    const origin = await makeOrigin(dir);
    const config = makeConfig(dir, origin, writeFakeTirion(dir, "ok"));
    const logger = memoryLogger();
    const { git: gitClient, remote } = createFakeRemoteGit(GIT_ENV);

    const result = await runSmoke({
      logger,
      config,
      git: gitClient,
      sonar: {
        fetchOpenIssues: async () => [
          safeSonarIssue({ type: "VULNERABILITY" }),
          safeSonarIssue({ key: "AX-2", file: "package.json" }),
        ],
      },
    });

    expect(result.outcome).toBe("no-eligible-issue");
    expect(result.needsYouCount).toBe(2);
    expect(remote.pushed).toEqual([]);
  });

  it("discards an unsafe fix and deletes the local branch", async () => {
    const dir = tempDir();
    const origin = await makeOrigin(dir);
    const config = makeConfig(dir, origin, writeFakeTirion(dir, "config"));
    const logger = memoryLogger();
    const { git: gitClient, remote } = createFakeRemoteGit(GIT_ENV);
    const tirion = createTirionRunner({ config });

    const result = await runSmoke({
      logger,
      config,
      git: gitClient,
      tirion,
      sonar: { fetchOpenIssues: async () => [safeSonarIssue()] },
    });

    expect(result.outcome).toBe("discarded");
    expect(result.reason).toContain("dependency/config file package.json");
    expect(remote.pushed).toEqual([]);
    expect(
      await gitClient.localBranchExists(config.cloneDir, "night-crew/AX-1"),
    ).toBe(false);
  });

  it("returns failed when Sonar cannot be reached", async () => {
    const dir = tempDir();
    const origin = await makeOrigin(dir);
    const config = makeConfig(dir, origin, writeFakeTirion(dir, "ok"));
    const logger = memoryLogger();
    const { git: gitClient } = createFakeRemoteGit(GIT_ENV);

    const result = await runSmoke({
      logger,
      config,
      git: gitClient,
      sonar: {
        fetchOpenIssues: async () => {
          throw new Error("SonarQube issue search failed with HTTP 401");
        },
      },
    });

    expect(result.outcome).toBe("failed");
    expect(result.reason).toContain("HTTP 401");
    expect(
      logger.lines.some((line) => line.startsWith("[Crew] smoke failed:")),
    ).toBe(true);
  });

  it("fails cleanly when the clone directory is relative", async () => {
    const dir = tempDir();
    const origin = await makeOrigin(dir);
    const config = {
      ...makeConfig(dir, origin, writeFakeTirion(dir, "ok")),
      cloneDir: "var/clones/target",
    };
    const logger = memoryLogger();
    const { git: gitClient, remote } = createFakeRemoteGit(GIT_ENV);

    const result = await runSmoke({
      logger,
      config,
      git: gitClient,
      sonar: { fetchOpenIssues: async () => [safeSonarIssue()] },
    });

    expect(result.outcome).toBe("failed");
    expect(result.reason).toMatch(/absolute path/);
    expect(result.reason).toContain("var/clones/target");
    expect(remote.pushed).toEqual([]);
  });

  it("smoke git wrapper refuses any push or remote branch delete", async () => {
    const dir = tempDir();
    await makeOrigin(dir);
    const { git: realGit, remote } = createFakeRemoteGit(GIT_ENV);
    const guarded = guardSmokeGit(realGit);
    const clone = join(dir, "clone");
    await expect(
      guarded.pushBranch(clone, "night-crew/AX-1", "main"),
    ).rejects.toThrow(/must never call git\.pushBranch/);
    await expect(
      guarded.deleteRemoteBranch(clone, "night-crew/AX-1", "main"),
    ).rejects.toThrow(/must never call git\.deleteRemoteBranch/);
    expect(remote.pushed).toEqual([]);
  });

  it("smoke runner reads the fake tirion summary from --output-last-message", async () => {
    const dir = tempDir();
    const origin = await makeOrigin(dir);
    const config = makeConfig(dir, origin, writeFakeTirion(dir, "ok"));
    const logger = memoryLogger();
    const { git: gitClient } = createFakeRemoteGit(GIT_ENV);
    const tirion = createTirionRunner({ config });
    const result = await runSmoke({
      logger,
      config,
      git: gitClient,
      tirion,
      sonar: { fetchOpenIssues: async () => [safeSonarIssue()] },
    });
    expect(result.outcome).toBe("fixed-not-pushed");
    const lastMessage = readFileSync(
      join(config.runsDir, "last-message.txt"),
      "utf8",
    );
    expect(lastMessage).toContain("fake tirion: smoke ok");
  });
});
