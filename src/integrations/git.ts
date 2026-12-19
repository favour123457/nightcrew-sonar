import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
}

export interface RunCommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  stdin?: string;
}

export type RunCommand = (
  command: string,
  args: readonly string[],
  options?: RunCommandOptions,
) => Promise<CommandResult>;

/** Run one program directly (no shell) and capture stdout, stderr and exit code. */
export function runCommand(
  command: string,
  args: readonly string[],
  options: RunCommandOptions = {},
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer =
      options.timeoutMs !== undefined && options.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
          }, options.timeoutMs)
        : undefined;
    // A child that exits before reading stdin closes the pipe; ignore EPIPE.
    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      if (timer) clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: code ?? 1, timedOut });
    });
    child.stdin.end(options.stdin ?? "");
  });
}

/** Run a shell command line (used for TARGET_TEST_COMMAND). */
export function runShellCommand(
  command: string,
  options: RunCommandOptions = {},
): Promise<CommandResult> {
  return runCommand("/bin/sh", ["-c", command], options);
}

export class GitError extends Error {
  readonly args: readonly string[];
  readonly exitCode: number;

  constructor(message: string, args: readonly string[], exitCode: number) {
    super(message);
    this.name = "GitError";
    this.args = args;
    this.exitCode = exitCode;
  }
}

export const GIT_BRANCH_PREFIX = "night-crew/";

/**
 * Every branch the crew creates or deletes must be a night-crew branch and must
 * never be the base branch. This is the last line of defence against touching
 * main.
 */
export function assertSafeJobBranch(branch: string, baseBranch: string): void {
  if (branch === baseBranch) {
    throw new Error(`Refusing to touch the base branch "${baseBranch}"`);
  }
  if (!branch.startsWith(GIT_BRANCH_PREFIX)) {
    throw new Error(
      `Refusing to touch branch "${branch}": crew branches must start with ${GIT_BRANCH_PREFIX}`,
    );
  }
  if (
    branch.length <= GIT_BRANCH_PREFIX.length ||
    /[\s~^:?*[\\]/.test(branch) ||
    branch.includes("..") ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.endsWith(".lock")
  ) {
    throw new Error(`Refusing to touch invalid branch name "${branch}"`);
  }
}

export interface GitAuthOptions {
  token?: string;
  askPassPath?: string;
}

/** Git environment: commit identity, no interactive prompts, optional askpass auth. */
export function buildGitEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  auth: GitAuthOptions = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "night-crew",
    GIT_AUTHOR_EMAIL: "night-crew@users.noreply.github.com",
    GIT_COMMITTER_NAME: "night-crew",
    GIT_COMMITTER_EMAIL: "night-crew@users.noreply.github.com",
  };
  if (auth.token && auth.askPassPath) {
    env.GIT_ASKPASS = auth.askPassPath;
    env.NIGHT_CREW_GIT_TOKEN = auth.token;
  }
  return env;
}

/** Write a small askpass helper so the token never appears in git argv or URLs. */
export function ensureAskPass(runsDir: string): string {
  const scriptPath = join(runsDir, "git-askpass.sh");
  mkdirSync(dirname(scriptPath), { recursive: true });
  const script = [
    "#!/bin/sh",
    'case "$1" in',
    '  *sername*) printf "%s\\n" "x-access-token" ;;',
    '  *) printf "%s\\n" "$NIGHT_CREW_GIT_TOKEN" ;;',
    "esac",
    "",
  ].join("\n");
  if (!existsSync(scriptPath) || readFileSync(scriptPath, "utf8") !== script) {
    writeFileSync(scriptPath, script, { mode: 0o700 });
  }
  return scriptPath;
}

export interface GitOptions {
  env?: NodeJS.ProcessEnv;
  run?: RunCommand;
  timeoutMs?: number;
}

export interface EnsureCloneResult {
  cloned: boolean;
}

export interface EnsureBranchResult {
  branch: string;
  created: boolean;
}

/** Thin, idempotent git wrapper. Never force-pushes and never touches the base branch. */
function comparePaths(a: string, b: string): number {
  return a.localeCompare(b, "en");
}

export class Git {
  private readonly env: NodeJS.ProcessEnv;
  private readonly run: RunCommand;
  private readonly timeoutMs: number;

  constructor(options: GitOptions = {}) {
    this.env = options.env ?? buildGitEnv();
    this.run = options.run ?? runCommand;
    this.timeoutMs = options.timeoutMs ?? 120_000;
  }

  private async exec(
    cloneDir: string,
    args: readonly string[],
    timeoutMs: number = this.timeoutMs,
  ): Promise<CommandResult> {
    return this.run("git", ["-C", cloneDir, ...args], {
      env: this.env,
      timeoutMs,
    });
  }

  private async text(
    cloneDir: string,
    args: readonly string[],
    timeoutMs?: number,
  ): Promise<string> {
    const result = await this.exec(cloneDir, args, timeoutMs);
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim() || result.stdout.trim();
      throw new GitError(
        `git ${args[0] ?? ""} failed (exit ${result.exitCode})${detail ? `: ${detail}` : ""}`,
        args,
        result.exitCode,
      );
    }
    return result.stdout.trim();
  }

  private async refExists(cloneDir: string, ref: string): Promise<boolean> {
    const result = await this.exec(cloneDir, [
      "show-ref",
      "--verify",
      "--quiet",
      ref,
    ]);
    return result.exitCode === 0;
  }

  async ensureClone(
    repoUrl: string,
    cloneDir: string,
    baseBranch: string,
  ): Promise<EnsureCloneResult> {
    let cloned = false;
    if (!existsSync(join(cloneDir, ".git"))) {
      mkdirSync(dirname(cloneDir), { recursive: true });
      const result = await this.run("git", ["clone", repoUrl, cloneDir], {
        env: this.env,
        timeoutMs: Math.max(this.timeoutMs, 600_000),
      });
      if (result.exitCode !== 0) {
        const detail = result.stderr.trim() || result.stdout.trim();
        throw new GitError(
          `git clone failed (exit ${result.exitCode})${detail ? `: ${detail}` : ""}`,
          ["clone"],
          result.exitCode,
        );
      }
      cloned = true;
    }
    await this.text(cloneDir, ["fetch", "origin", "--prune"]);
    await this.text(cloneDir, [
      "checkout",
      "-B",
      baseBranch,
      `origin/${baseBranch}`,
    ]);
    return { cloned };
  }

  async currentBranch(cloneDir: string): Promise<string> {
    return this.text(cloneDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
  }

  async localBranchExists(cloneDir: string, branch: string): Promise<boolean> {
    return this.refExists(cloneDir, `refs/heads/${branch}`);
  }

  async remoteBranchExists(cloneDir: string, branch: string): Promise<boolean> {
    return this.refExists(cloneDir, `refs/remotes/origin/${branch}`);
  }

  async ensureBranch(
    cloneDir: string,
    branch: string,
    baseBranch: string,
  ): Promise<EnsureBranchResult> {
    assertSafeJobBranch(branch, baseBranch);
    if (await this.localBranchExists(cloneDir, branch)) {
      await this.text(cloneDir, ["checkout", branch]);
      return { branch, created: false };
    }
    if (await this.remoteBranchExists(cloneDir, branch)) {
      await this.text(cloneDir, [
        "checkout",
        "-b",
        branch,
        "--track",
        `origin/${branch}`,
      ]);
      return { branch, created: true };
    }
    await this.text(cloneDir, [
      "checkout",
      "-b",
      branch,
      `origin/${baseBranch}`,
    ]);
    return { branch, created: true };
  }

  /** Uncommitted + staged + untracked files in the working tree, normalized and sorted. */
  async changedFiles(cloneDir: string): Promise<string[]> {
    const [unstaged, staged, untracked] = await Promise.all([
      this.text(cloneDir, ["diff", "--name-only"]),
      this.text(cloneDir, ["diff", "--cached", "--name-only"]),
      this.text(cloneDir, ["ls-files", "--others", "--exclude-standard"]),
    ]);
    const files = new Set<string>();
    for (const chunk of [unstaged, staged, untracked]) {
      for (const line of chunk.split("\n")) {
        const file = line.trim().replace(/\\/g, "/").replace(/^\.\//, "");
        if (file.length > 0) files.add(file);
      }
    }
    return [...files].sort(comparePaths);
  }

  async commitAll(
    cloneDir: string,
    files: readonly string[],
    message: string,
  ): Promise<string> {
    if (files.length === 0) {
      throw new Error("Refusing to commit: no files to stage");
    }
    await this.text(cloneDir, ["add", "--", ...files]);
    await this.text(cloneDir, ["commit", "-m", message]);
    return this.text(cloneDir, ["rev-parse", "HEAD"]);
  }

  async headSha(cloneDir: string): Promise<string> {
    return this.text(cloneDir, ["rev-parse", "HEAD"]);
  }

  async commitsAheadOfBase(cloneDir: string, baseBranch: string): Promise<number> {
    const count = await this.text(cloneDir, [
      "rev-list",
      "--count",
      `origin/${baseBranch}..HEAD`,
    ]);
    return Number.parseInt(count, 10);
  }

  async changedFilesAgainstBase(
    cloneDir: string,
    baseBranch: string,
  ): Promise<string[]> {
    const out = await this.text(cloneDir, [
      "diff",
      "--name-only",
      `origin/${baseBranch}...HEAD`,
    ]);
    return out
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .sort(comparePaths);
  }

  /** Throw away uncommitted changes in the crew's clone. */
  async resetWorktree(cloneDir: string): Promise<void> {
    await this.text(cloneDir, ["reset", "--hard", "HEAD"]);
    await this.text(cloneDir, ["clean", "-fd"]);
  }

  /** Push only a night-crew branch; never the base branch and never with force. */
  async pushBranch(
    cloneDir: string,
    branch: string,
    baseBranch: string,
  ): Promise<void> {
    assertSafeJobBranch(branch, baseBranch);
    await this.text(cloneDir, [
      "push",
      "--set-upstream",
      "origin",
      `refs/heads/${branch}:refs/heads/${branch}`,
    ]);
  }

  /** Delete a remote night-crew branch. Idempotent: already missing returns false. */
  async deleteRemoteBranch(
    cloneDir: string,
    branch: string,
    baseBranch: string,
  ): Promise<boolean> {
    assertSafeJobBranch(branch, baseBranch);
    const existing = await this.text(cloneDir, [
      "ls-remote",
      "--heads",
      "origin",
      `refs/heads/${branch}`,
    ]);
    if (existing.length === 0) return false;
    await this.text(cloneDir, ["push", "origin", "--delete", branch]);
    return true;
  }

  /** Delete a local night-crew branch and return to the base branch. Idempotent. */
  async deleteLocalBranch(
    cloneDir: string,
    branch: string,
    baseBranch: string,
  ): Promise<boolean> {
    assertSafeJobBranch(branch, baseBranch);
    if ((await this.currentBranch(cloneDir)) === branch) {
      await this.text(cloneDir, ["checkout", baseBranch]);
    }
    if (!(await this.localBranchExists(cloneDir, branch))) return false;
    await this.text(cloneDir, ["branch", "-D", branch]);
    return true;
  }
}
