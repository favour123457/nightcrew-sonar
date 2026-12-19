import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CrewConfig } from "../src/config.js";
import {
  Git,
  GitError,
  assertSafeJobBranch,
  buildGitEnv,
  ensureAskPass,
  runCommand,
} from "../src/integrations/git.js";
import { buildFixPrompt } from "../src/crew/fixer-prompt.js";
import {
  commitMessageForIssue,
  createFixerHandlers,
  createTirionRunner,
  runFixer,
  validateChangedFiles,
} from "../src/crew/fixer.js";
import { JobStoppedError, runJob } from "../src/state/steps.js";
import { CrewStore } from "../src/state/store.js";
import type { JobStepName, SafeIssue } from "../src/state/types.js";
import { memoryLogger } from "./helpers/memory-logger.js";
import { createFakeRemoteGit } from "./helpers/fake-remote.js";

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "night-crew-fixer-"));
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

async function git(args: string[], cwd?: string): Promise<string> {
  const result = await runCommand("git", args, { cwd, env: GIT_ENV });
  if (result.exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (exit ${result.exitCode}): ${result.stderr}`,
    );
  }
  return result.stdout.trim();
}

/** Create a local origin repo whose main branch has one initial commit. */
async function makeOrigin(dir: string): Promise<string> {
  const origin = join(dir, "origin");
  mkdirSync(join(origin, "src"), { recursive: true });
  await git(["init", "-b", "main"], origin);
  writeFileSync(
    join(origin, "src", "app.js"),
    "export function f(x) {\n  return x == null ? 0 : x;\n}\n",
  );
  writeFileSync(join(origin, "src", "app.test.js"), "export const ok = true;\n");
  writeFileSync(join(origin, "package.json"), '{ "name": "target" }\n');
  await git(["add", "."], origin);
  await git(["commit", "-m", "initial"], origin);
  return origin;
}

function makeConfig(
  dir: string,
  origin: string,
  tirionBin = "tirion",
): CrewConfig {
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

function makeIssue(key = "AX-1"): SafeIssue {
  return {
    key,
    rule: "S2259",
    type: "BUG",
    severity: "MAJOR",
    project: "proj",
    file: "src/app.js",
    line: 2,
    message: "Fix this null check",
    flows: [],
    estimatedFiles: ["src/app.js"],
  };
}

function writeFakeTirion(dir: string, behavior: string, extra = ""): string {
  const scriptPath = join(dir, `fake-tirion-${behavior}.mjs`);
  const script = `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
let dir = process.cwd();
let out = null;
let prompt = "";
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "-C") dir = args[i + 1];
  else if (args[i] === "--output-last-message") out = args[i + 1];
  else if (args[i] === "--prompt") prompt = args[i + 1] ?? "";
}
${extra}
const behavior = ${JSON.stringify(behavior)};
if (behavior === "fail") {
  process.stderr.write("fake tirion failure\\n");
  process.exit(3);
}
if (behavior === "ok") {
  const app = join(dir, "src/app.js");
  writeFileSync(app, readFileSync(app, "utf8").replace("x == null", "x === null"));
  const test = join(dir, "src/app.test.js");
  writeFileSync(test, readFileSync(test, "utf8") + "// tirion edit\\n");
}
if (behavior === "config") {
  writeFileSync(join(dir, "package.json"), "{}\\n");
}
if (behavior === "three-files") {
  for (const name of ["a.js", "b.js", "c.js"]) {
    writeFileSync(join(dir, "src", name), name + "\\n");
  }
}
if (out) writeFileSync(out, "fake tirion: " + behavior + (prompt.includes("AX-1") ? " for AX-1" : ""));
process.exit(0);
`;
  writeFileSync(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}

describe("validateChangedFiles", () => {
  it("accepts up to two ordinary source files", () => {
    expect(validateChangedFiles(["src/app.js"], "AX-1")).toBeUndefined();
    expect(
      validateChangedFiles(["src/app.js", "src/app.test.js"], "AX-1"),
    ).toBeUndefined();
  });

  it("rejects more than two files", () => {
    const reason = validateChangedFiles(
      ["src/a.js", "src/b.js", "src/c.js"],
      "AX-1",
    );
    expect(reason).toContain("touches 3 files (limit 2)");
  });

  it("rejects denylisted dependency and config files", () => {
    for (const file of [
      "package.json",
      "package-lock.json",
      "yarn.lock",
      "tsconfig.json",
      ".github/workflows/ci.yml",
      "vitest.config.ts",
      ".env",
      "sonar-project.properties",
      "Dockerfile",
    ]) {
      const reason = validateChangedFiles([file], "AX-1");
      expect(reason, file).toContain("dependency/config file");
    }
  });

  it("normalizes backslashes and leading ./ before checking", () => {
    expect(validateChangedFiles(["./package.json"], "AX-1")).toContain(
      "dependency/config file package.json",
    );
  });
});

describe("assertSafeJobBranch", () => {
  it("accepts night-crew branches", () => {
    expect(() =>
      assertSafeJobBranch("night-crew/ax-1", "main"),
    ).not.toThrow();
  });

  it("refuses the base branch and non-crew branches", () => {
    expect(() => assertSafeJobBranch("main", "main")).toThrow(/base branch/);
    expect(() => assertSafeJobBranch("feature/x", "main")).toThrow(
      /must start with night-crew\//,
    );
    expect(() => assertSafeJobBranch("night-crew/", "main")).toThrow(/invalid/);
    expect(() => assertSafeJobBranch("night-crew/a..b", "main")).toThrow(
      /invalid/,
    );
  });
});

describe("prompt and commit message", () => {
  it("builds an issue-specific prompt", () => {
    const prompt = buildFixPrompt({
      issue: makeIssue(),
      baseBranch: "main",
      branch: "night-crew/ax-1",
      maxFiles: 2,
    });
    expect(prompt).toContain("Key: AX-1");
    expect(prompt).toContain("Rule: S2259");
    expect(prompt).toContain("Location: src/app.js:2");
    expect(prompt).toContain("Message: Fix this null check");
    expect(prompt).toContain("at most 2 files");
    expect(prompt).toContain("Do not switch branches, commit, push");
    expect(prompt).toContain("base branch is main");
  });

  it("formats a concise commit message", () => {
    expect(commitMessageForIssue(makeIssue())).toBe(
      "Fix AX-1: S2259 - Fix this null check",
    );
    const long = makeIssue();
    long.message = "x".repeat(200);
    expect(commitMessageForIssue(long).length).toBeLessThanOrEqual(72 + 30);
  });
});

describe("git helpers", () => {
  it("clones, branches, commits and pushes only night-crew branches", async () => {
    const dir = tempDir();
    const origin = await makeOrigin(dir);
    const cloneDir = join(dir, "clone");
    const { git: gitClient, remote } = createFakeRemoteGit(GIT_ENV);

    const clone = await gitClient.ensureClone(origin, cloneDir, "main");
    expect(clone.cloned).toBe(true);
    expect(await gitClient.ensureClone(origin, cloneDir, "main")).toEqual({
      cloned: false,
    });

    const branch = await gitClient.ensureBranch(
      cloneDir,
      "night-crew/ax-1",
      "main",
    );
    expect(branch).toEqual({ branch: "night-crew/ax-1", created: true });
    expect(await gitClient.currentBranch(cloneDir)).toBe("night-crew/ax-1");
    expect(
      await gitClient.ensureBranch(cloneDir, "night-crew/ax-1", "main"),
    ).toEqual({ branch: "night-crew/ax-1", created: false });

    writeFileSync(
      join(cloneDir, "src", "app.js"),
      readFileSync(join(cloneDir, "src", "app.js"), "utf8").replace(
        "x == null",
        "x === null",
      ),
    );
    writeFileSync(join(cloneDir, "src", "new.js"), "export const n = 1;\n");
    expect(await gitClient.changedFiles(cloneDir)).toEqual([
      "src/app.js",
      "src/new.js",
    ]);

    const commit = await gitClient.commitAll(
      cloneDir,
      ["src/app.js", "src/new.js"],
      "Fix AX-1: S2259",
    );
    expect(commit).toMatch(/^[0-9a-f]{40}$/);
    expect(await gitClient.commitsAheadOfBase(cloneDir, "main")).toBe(1);
    expect(await gitClient.changedFilesAgainstBase(cloneDir, "main")).toEqual([
      "src/app.js",
      "src/new.js",
    ]);
    expect(await gitClient.headSha(cloneDir)).toBe(commit);

    await expect(
      gitClient.pushBranch(cloneDir, "main", "main"),
    ).rejects.toThrow(/base branch/);
    await gitClient.pushBranch(cloneDir, "night-crew/ax-1", "main");
    expect(remote.pushed).toEqual(["night-crew/ax-1"]);
    expect(remote.branches.has("night-crew/ax-1")).toBe(true);
    expect(await gitClient.remoteBranchExists(cloneDir, "night-crew/ax-1")).toBe(
      true,
    );

    expect(
      await gitClient.deleteRemoteBranch(cloneDir, "night-crew/ax-1", "main"),
    ).toBe(true);
    expect(remote.branches.has("night-crew/ax-1")).toBe(false);
    expect(
      await gitClient.deleteRemoteBranch(cloneDir, "night-crew/ax-1", "main"),
    ).toBe(false);

    expect(
      await gitClient.deleteLocalBranch(cloneDir, "night-crew/ax-1", "main"),
    ).toBe(true);
    expect(
      await gitClient.deleteLocalBranch(cloneDir, "night-crew/ax-1", "main"),
    ).toBe(false);
    expect(await gitClient.currentBranch(cloneDir)).toBe("main");
  });

  it("resets dirty worktrees and reports failed commands", async () => {
    const dir = tempDir();
    const origin = await makeOrigin(dir);
    const cloneDir = join(dir, "clone");
    const gitClient = new Git({ env: buildGitEnv(GIT_ENV) });
    await gitClient.ensureClone(origin, cloneDir, "main");
    writeFileSync(join(cloneDir, "src", "app.js"), "dirty\n");
    writeFileSync(join(cloneDir, "scratch.txt"), "untracked\n");
    await gitClient.resetWorktree(cloneDir);
    expect(await gitClient.changedFiles(cloneDir)).toEqual([]);
    await expect(
      gitClient.commitAll(cloneDir, [], "empty"),
    ).rejects.toThrow(/no files/);
    await expect(
      gitClient.changedFilesAgainstBase(cloneDir, "does-not-exist"),
    ).rejects.toBeInstanceOf(GitError);
  });

  it("writes an askpass helper without embedding the token", () => {
    const dir = tempDir();
    const askPass = ensureAskPass(dir);
    const content = readFileSync(askPass, "utf8");
    expect(content).toContain("NIGHT_CREW_GIT_TOKEN");
    expect(content).not.toContain("github-token-value");
    const env = buildGitEnv(
      { PATH: "/usr/bin" },
      { token: "github-token-value", askPassPath: askPass },
    );
    expect(env.GIT_ASKPASS).toBe(askPass);
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.NIGHT_CREW_GIT_TOKEN).toBe("github-token-value");
  });
});

describe("createTirionRunner", () => {
  it("invokes tirion headless with the confirmed flags and returns its summary", async () => {
    const dir = tempDir();
    const origin = await makeOrigin(dir);
    const argvPath = join(dir, "argv.json");
    const fake = writeFakeTirion(
      dir,
      "argv",
      `writeFileSync(${JSON.stringify(argvPath)}, JSON.stringify(args));`,
    );
    const config = makeConfig(dir, origin, fake);
    const gitClient = new Git({ env: buildGitEnv(GIT_ENV) });
    await gitClient.ensureClone(config.targetRepoUrl, config.cloneDir, "main");
    const logger = memoryLogger();
    const runner = createTirionRunner({ config });
    const result = await runner.run({
      prompt: "fix AX-1 please",
      cloneDir: config.cloneDir,
    });
    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.summary).toBe("fake tirion: argv for AX-1");
    const argv = JSON.parse(readFileSync(argvPath, "utf8")) as string[];
    expect(argv).toContain("-C");
    expect(argv).toContain("--access");
    expect(argv).toContain("workspace");
    expect(argv).toContain("--prompt-permission-mode");
    expect(argv).toContain("auto-approve-ask");
    expect(argv).toContain("--format");
    expect(argv).toContain("result-json");
    expect(argv).toContain("--output-last-message");
    expect(argv).toContain("--timeout");
    expect(argv).toContain("--prompt");
    expect(argv[argv.length - 1]).toBe("fix AX-1 please");
    expect(logger.lines).toEqual([]);
    // --cd and --output-last-message must be absolute: tirion's own cwd is the
    // clone (set explicitly), and nothing may depend on our process cwd.
    const cdIndex = argv.indexOf("-C");
    expect(cdIndex).toBeGreaterThanOrEqual(0);
    expect(argv[cdIndex + 1]).toBe(config.cloneDir);
    const outIndex = argv.indexOf("--output-last-message");
    expect(outIndex).toBeGreaterThanOrEqual(0);
    expect(argv[outIndex + 1]).toBe(join(config.runsDir, "last-message.txt"));
  });

  it("returns the non-zero exit code and stderr from tirion", async () => {
    const dir = tempDir();
    const origin = await makeOrigin(dir);
    const fake = writeFakeTirion(dir, "fail");
    const config = makeConfig(dir, origin, fake);
    const gitClient = new Git({ env: buildGitEnv(GIT_ENV) });
    await gitClient.ensureClone(config.targetRepoUrl, config.cloneDir, "main");
    const runner = createTirionRunner({ config });
    const result = await runner.run({
      prompt: "fix AX-1",
      cloneDir: config.cloneDir,
    });
    expect(result.exitCode).toBe(3);
    expect(result.status).toBe("failed");
    expect(result.stderr).toContain("fake tirion failure");
  });

  it("refuses a relative clone directory without running tirion", async () => {
    const dir = tempDir();
    const origin = await makeOrigin(dir);
    const argvPath = join(dir, "argv.json");
    const fake = writeFakeTirion(
      dir,
      "argv",
      `writeFileSync(${JSON.stringify(argvPath)}, JSON.stringify(args));`,
    );
    const config = makeConfig(dir, origin, fake);
    const runner = createTirionRunner({ config });
    await expect(
      runner.run({ prompt: "fix AX-1", cloneDir: "var/clones/target" }),
    ).rejects.toThrow(/absolute path[\s\S]*var\/clones\/target/);
    expect(existsSync(argvPath)).toBe(false);
  });

  it("refuses a missing clone directory, naming the path", async () => {
    const dir = tempDir();
    const origin = await makeOrigin(dir);
    const fake = writeFakeTirion(dir, "ok");
    const config = makeConfig(dir, origin, fake);
    const missing = join(dir, "does-not-exist");
    const runner = createTirionRunner({ config });
    const escaped = missing.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    await expect(
      runner.run({ prompt: "fix AX-1", cloneDir: missing }),
    ).rejects.toThrow(new RegExp(`${escaped}.*not a git repository`));
  });

  it("refuses a clone whose expected branch is not checked out", async () => {
    const dir = tempDir();
    const origin = await makeOrigin(dir);
    const fake = writeFakeTirion(dir, "ok");
    const config = makeConfig(dir, origin, fake);
    const gitClient = new Git({ env: buildGitEnv(GIT_ENV) });
    await gitClient.ensureClone(config.targetRepoUrl, config.cloneDir, "main");
    const runner = createTirionRunner({ config });
    const escaped = config.cloneDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    await expect(
      runner.run({ prompt: "fix AX-1", cloneDir: config.cloneDir, branch: "night-crew/ax-1" }),
    ).rejects.toThrow(
      new RegExp(
        `${escaped}.*on branch "main" but expected "night-crew/ax-1"`,
      ),
    );
  });
});

describe("runFixer", () => {
  it("clones, branches, runs tirion, enforces limits and commits two files", async () => {
    const dir = tempDir();
    const origin = await makeOrigin(dir);
    const fake = writeFakeTirion(dir, "ok");
    const config = makeConfig(dir, origin, fake);
    const logger = memoryLogger();
    const gitClient = new Git({ env: buildGitEnv(GIT_ENV) });
    await gitClient.ensureClone(config.targetRepoUrl, config.cloneDir, "main");
    await gitClient.ensureBranch(config.cloneDir, "night-crew/ax-1", "main");
    const tirion = createTirionRunner({ config });

    const outcome = await runFixer(
      config.cloneDir,
      makeIssue(),
      "night-crew/ax-1",
      { logger, git: gitClient, tirion, config },
    );

    expect(outcome.branch).toBe("night-crew/ax-1");
    expect(outcome.files).toEqual(["src/app.js", "src/app.test.js"]);
    expect(outcome.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(outcome.reusedCommit).toBe(false);
    expect(outcome.summary).toBe("fake tirion: ok for AX-1");
    expect(await gitClient.changedFiles(config.cloneDir)).toEqual([]);
    expect(await gitClient.commitsAheadOfBase(config.cloneDir, "main")).toBe(
      1,
    );
    expect(
      await gitClient.remoteBranchExists(config.cloneDir, "night-crew/ax-1"),
    ).toBe(false);
    expect(
      logger.lines.some((line) =>
        line.startsWith("[Fixer] AX-1: committed"),
      ),
    ).toBe(true);
  });

  it("discards a fix that touches a config file", async () => {
    const dir = tempDir();
    const origin = await makeOrigin(dir);
    const fake = writeFakeTirion(dir, "config");
    const config = makeConfig(dir, origin, fake);
    const logger = memoryLogger();
    const gitClient = new Git({ env: buildGitEnv(GIT_ENV) });
    await gitClient.ensureClone(config.targetRepoUrl, config.cloneDir, "main");
    await gitClient.ensureBranch(config.cloneDir, "night-crew/ax-1", "main");
    const tirion = createTirionRunner({ config });

    const error = await runFixer(
      config.cloneDir,
      makeIssue(),
      "night-crew/ax-1",
      { logger, git: gitClient, tirion, config },
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(JobStoppedError);
    const stopped = error as JobStoppedError;
    expect(stopped.status).toBe("discarded");
    expect(stopped.reason).toContain("dependency/config file package.json");
    expect(await gitClient.changedFiles(config.cloneDir)).toEqual([]);
    expect(await gitClient.commitsAheadOfBase(config.cloneDir, "main")).toBe(0);
  });

  it("discards a fix that touches more than two files", async () => {
    const dir = tempDir();
    const origin = await makeOrigin(dir);
    const fake = writeFakeTirion(dir, "three-files");
    const config = makeConfig(dir, origin, fake);
    const logger = memoryLogger();
    const gitClient = new Git({ env: buildGitEnv(GIT_ENV) });
    await gitClient.ensureClone(config.targetRepoUrl, config.cloneDir, "main");
    await gitClient.ensureBranch(config.cloneDir, "night-crew/ax-1", "main");
    const tirion = createTirionRunner({ config });

    await expect(
      runFixer(config.cloneDir, makeIssue(), "night-crew/ax-1", {
        logger,
        git: gitClient,
        tirion,
        config,
      }),
    ).rejects.toThrow(/touches 3 files \(limit 2\)/);
  });

  it("throws (not discards) when tirion makes no changes", async () => {
    const dir = tempDir();
    const origin = await makeOrigin(dir);
    const fake = writeFakeTirion(dir, "noop");
    const config = makeConfig(dir, origin, fake);
    const logger = memoryLogger();
    const gitClient = new Git({ env: buildGitEnv(GIT_ENV) });
    await gitClient.ensureClone(config.targetRepoUrl, config.cloneDir, "main");
    await gitClient.ensureBranch(config.cloneDir, "night-crew/ax-1", "main");
    const tirion = createTirionRunner({ config });

    await expect(
      runFixer(config.cloneDir, makeIssue(), "night-crew/ax-1", {
        logger,
        git: gitClient,
        tirion,
        config,
      }),
    ).rejects.toThrow(/no file changes/);
  });

  it("throws with tirion's exit code and stderr detail when tirion fails", async () => {
    const dir = tempDir();
    const origin = await makeOrigin(dir);
    const fake = writeFakeTirion(dir, "fail");
    const config = makeConfig(dir, origin, fake);
    const logger = memoryLogger();
    const gitClient = new Git({ env: buildGitEnv(GIT_ENV) });
    await gitClient.ensureClone(config.targetRepoUrl, config.cloneDir, "main");
    await gitClient.ensureBranch(config.cloneDir, "night-crew/ax-1", "main");
    const tirion = createTirionRunner({ config });

    await expect(
      runFixer(config.cloneDir, makeIssue(), "night-crew/ax-1", {
        logger,
        git: gitClient,
        tirion,
        config,
      }),
    ).rejects.toThrow(/tirion exited with code 3.*fake tirion failure/);
  });

  it("reuses an existing commit on resume instead of calling tirion again", async () => {
    const dir = tempDir();
    const origin = await makeOrigin(dir);
    const config = makeConfig(dir, origin, writeFakeTirion(dir, "ok"));
    const logger = memoryLogger();
    const gitClient = new Git({ env: buildGitEnv(GIT_ENV) });
    await gitClient.ensureClone(config.targetRepoUrl, config.cloneDir, "main");
    await gitClient.ensureBranch(config.cloneDir, "night-crew/ax-1", "main");
    const first = await runFixer(
      config.cloneDir,
      makeIssue(),
      "night-crew/ax-1",
      {
        logger,
        git: gitClient,
        tirion: createTirionRunner({ config }),
        config,
      },
    );

    const failingConfig = makeConfig(dir, origin, writeFakeTirion(dir, "fail"));
    const second = await runFixer(
      config.cloneDir,
      makeIssue(),
      "night-crew/ax-1",
      {
        logger,
        git: gitClient,
        tirion: createTirionRunner({ config: failingConfig }),
        config: failingConfig,
      },
    );
    expect(second.reusedCommit).toBe(true);
    expect(second.commit).toBe(first.commit);
    expect(second.files).toEqual(first.files);
  });

  it("rejects a relative clone directory in runFixer", async () => {
    const dir = tempDir();
    const origin = await makeOrigin(dir);
    const config = makeConfig(dir, origin, writeFakeTirion(dir, "ok"));
    const logger = memoryLogger();
    const gitClient = new Git({ env: buildGitEnv(GIT_ENV) });
    await expect(
      runFixer("var/clones/target", makeIssue(), "night-crew/ax-1", {
        logger,
        git: gitClient,
        tirion: createTirionRunner({ config }),
        config,
      }),
    ).rejects.toThrow(/absolute path[\s\S]*var\/clones\/target/);
  });

  it("runs the clone step first when the clone directory is missing", async () => {
    const dir = tempDir();
    const origin = await makeOrigin(dir);
    const config = makeConfig(dir, origin, writeFakeTirion(dir, "ok"));
    const logger = memoryLogger();
    const gitClient = new Git({ env: buildGitEnv(GIT_ENV) });
    expect(existsSync(join(config.cloneDir, ".git"))).toBe(false);
    const outcome = await runFixer(
      config.cloneDir,
      makeIssue(),
      "night-crew/ax-1",
      {
        logger,
        git: gitClient,
        tirion: createTirionRunner({ config }),
        config,
      },
    );
    expect(outcome.reusedCommit).toBe(false);
    expect(outcome.files).toContain("src/app.js");
    expect(existsSync(join(config.cloneDir, ".git"))).toBe(true);
    expect(await gitClient.currentBranch(config.cloneDir)).toBe(
      "night-crew/ax-1",
    );
    expect(
      logger.lines.some((line) =>
        line.includes("running the clone step first"),
      ),
    ).toBe(true);
  });

  it("fails clearly naming the clone path when missing and cloning fails", async () => {
    const dir = tempDir();
    const origin = await makeOrigin(dir);
    const badConfig = {
      ...makeConfig(dir, origin, writeFakeTirion(dir, "ok")),
      targetRepoUrl: join(dir, "no-such-origin"),
    };
    const missing = join(dir, "missing-clone");
    const logger = memoryLogger();
    const gitClient = new Git({ env: buildGitEnv(GIT_ENV) });
    const escaped = missing.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    await expect(
      runFixer(missing, makeIssue(), "night-crew/ax-1", {
        logger,
        git: gitClient,
        tirion: createTirionRunner({ config: badConfig }),
        config: badConfig,
      }),
    ).rejects.toThrow(
      new RegExp(`${escaped}.*missing or not a git repository`),
    );
  });
});

describe("createFixerHandlers + runJob", () => {
  function jobHandlers(
    config: CrewConfig,
    gitClient: Git,
    tirion: ReturnType<typeof createTirionRunner>,
    logger: ReturnType<typeof memoryLogger>,
  ): Parameters<typeof runJob>[0]["handlers"] {
    const fixer = createFixerHandlers({
      config,
      logger,
      git: gitClient,
      tirion,
    });
    const noop = async (): Promise<Record<string, unknown>> => ({});
    const handlers: Parameters<typeof runJob>[0]["handlers"] = {
      claim: fixer.claim,
      branch: fixer.branch,
      fix: fixer.fix,
      test: noop,
      publish: noop,
      "pull-request": noop,
    };
    return handlers;
  }

  it("runs claim, branch and fix and completes the job", async () => {
    const dir = tempDir();
    const origin = await makeOrigin(dir);
    const config = makeConfig(dir, origin, writeFakeTirion(dir, "ok"));
    const logger = memoryLogger();
    const gitClient = new Git({ env: buildGitEnv(GIT_ENV) });
    const tirion = createTirionRunner({ config });
    const store = new CrewStore(dir);
    const result = await runJob(
      {
        store,
        logger,
        handlers: jobHandlers(config, gitClient, tirion, logger),
      },
      "AX-1",
      "night-crew/ax-1",
      makeIssue(),
    );
    expect(result.job.status).toBe("done");
    const fixStep = result.job.steps[2]!;
    expect(fixStep.data?.files).toEqual(["src/app.js", "src/app.test.js"]);
    expect(logger.lines.some((line) => line.startsWith("[Crew] claimed AX-1"))).toBe(
      true,
    );
    expect(
      logger.lines.some((line) =>
        line.includes("[Fixer] AX-1: created branch night-crew/ax-1"),
      ),
    ).toBe(true);
  });

  it("stops a job as discarded and deletes its local branch on an unsafe diff", async () => {
    const dir = tempDir();
    const origin = await makeOrigin(dir);
    const config = makeConfig(dir, origin, writeFakeTirion(dir, "config"));
    const logger = memoryLogger();
    const gitClient = new Git({ env: buildGitEnv(GIT_ENV) });
    const tirion = createTirionRunner({ config });
    const store = new CrewStore(dir);
    const result = await runJob(
      {
        store,
        logger,
        handlers: jobHandlers(config, gitClient, tirion, logger),
      },
      "AX-1",
      "night-crew/ax-1",
      makeIssue(),
    );
    expect(result.job.status).toBe("discarded");
    expect(result.job.reason).toContain("dependency/config file package.json");
    expect(result.job.steps[3]!.status).toBe("skipped");
    expect(result.job.steps[5]!.status).toBe("skipped");
    expect(
      await gitClient.localBranchExists(config.cloneDir, "night-crew/ax-1"),
    ).toBe(false);
    expect(
      logger.lines.some((line) =>
        line.includes("[Fixer] discarded local branch night-crew/ax-1"),
      ),
    ).toBe(true);
  });
});
