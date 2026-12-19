import {
  CommandSubagentRunner,
  LocalSandbox,
  createShellSubagentProfile,
  type Sandbox,
} from "@future-agi/omega-core";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { CrewConfig } from "../config.js";
import type { Logger } from "../logger.js";
import { Git, assertSafeJobBranch, runCommand } from "../integrations/git.js";
import { JobStoppedError, type StepHandler } from "../state/steps.js";
import type { JobState, SafeIssue } from "../state/types.js";
import { isDependencyOrConfigFile, MAX_FIX_FILES, normalizeRepoPath } from "./triage.js";
import { buildFixPrompt } from "./fixer-prompt.js";

export interface TirionRunInput {
  prompt: string;
  cloneDir: string;
  /** Expected checked-out branch; verified before tirion starts. */
  branch?: string;
}

export interface TirionRunResult {
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  status: string;
  stdout: string;
  stderr: string;
  summary: string;
}

export interface TirionRunner {
  run(input: TirionRunInput): Promise<TirionRunResult>;
}

export interface TirionRunnerOptions {
  config: CrewConfig;
  sandboxFactory?: (cloneDir: string, timeoutMs: number) => Sandbox;
  runner?: CommandSubagentRunner;
  defaultSandbox?: Sandbox;
}

/**
 * The clone directory must already be absolute (loadConfig resolves
 * CREW_CLONE_DIR once from the project root); reject anything else with a
 * message naming the bad value instead of letting tirion fail on a relative
 * `--cd` resolved against whatever cwd the child happens to run in.
 */
export function requireAbsoluteCloneDir(cloneDir: string): string {
  if (cloneDir.length === 0 || !isAbsolute(cloneDir)) {
    throw new Error(
      `Clone directory must be an absolute path, got "${cloneDir}". loadConfig resolves CREW_CLONE_DIR (path.resolve from the project root); pass config.cloneDir or an absolute override.`,
    );
  }
  return resolve(cloneDir);
}

/**
 * Verify the clone exists, is a git repository (has .git) and, when a branch
 * is given, that it is checked out. Throws a clear error naming the path so a
 * missing clone is caught before tirion ever starts.
 */
export async function assertCloneReady(
  cloneDir: string,
  branch?: string,
): Promise<string> {
  const absClone = requireAbsoluteCloneDir(cloneDir);
  const dotGit = join(absClone, ".git");
  if (!existsSync(dotGit)) {
    throw new Error(
      `Clone directory ${absClone} does not exist or is not a git repository (missing ${dotGit}). Run the clone/branch step first or fix CREW_CLONE_DIR.`,
    );
  }
  if (branch !== undefined) {
    const head = await runCommand(
      "git",
      ["-C", absClone, "rev-parse", "--abbrev-ref", "HEAD"],
      { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
    );
    const current = head.stdout.trim();
    if (head.exitCode !== 0 || current !== branch) {
      throw new Error(
        `Clone directory ${absClone} is on branch "${current || "(unknown)"}" but expected "${branch}". Run the branch step first or fix CREW_CLONE_DIR.`,
      );
    }
  }
  return absClone;
}

/**
 * Make sure the clone and its branch exist before the Fixer acts: clone when
 * the directory is missing, then check out the branch, then verify what is
 * actually checked out. Returns the absolute clone path on success.
 */
export async function ensureCloneAndBranch(
  git: Git,
  cloneDir: string,
  branch: string,
  config: CrewConfig,
  logger: Logger,
): Promise<string> {
  const absClone = requireAbsoluteCloneDir(cloneDir);
  const dotGit = join(absClone, ".git");
  if (!existsSync(dotGit)) {
    logger.log(
      "Fixer",
      `${absClone} is missing or not a git repository; running the clone step first`,
    );
    try {
      await git.ensureClone(config.targetRepoUrl, absClone, config.targetBaseBranch);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Clone directory ${absClone} is missing or not a git repository (missing ${dotGit}) and cloning failed: ${detail}`,
      );
    }
    if (!existsSync(dotGit)) {
      throw new Error(
        `Clone directory ${absClone} is missing or not a git repository (missing ${dotGit}) even after cloning. Check CREW_CLONE_DIR and TARGET_REPO_URL.`,
      );
    }
  }
  await git.ensureBranch(absClone, branch, config.targetBaseBranch);
  const current = await git.currentBranch(absClone);
  if (current !== branch) {
    throw new Error(
      `Clone directory ${absClone} is on branch "${current}" but expected "${branch}" after checking out. Check CREW_CLONE_DIR and TARGET_BASE_BRANCH.`,
    );
  }
  return absClone;
}

/**
 * Real headless tirion invocation, using only flags that exist (checked against
 * `tirion --help`): -C, --access, --prompt-permission-mode, --format
 * result-json, --output-last-message, --timeout, --prompt. The clone is
 * verified first and only absolute paths reach git and tirion; the child runs
 * with cwd set to the clone so nothing depends on our own working directory.
 */
export function createTirionRunner(
  options: TirionRunnerOptions,
): TirionRunner {
  const { config } = options;
  const runsDir = resolve(config.runsDir);
  const lastMessagePath = join(runsDir, "last-message.txt");
  const runner = options.runner ?? new CommandSubagentRunner({ defaultTimeoutMs: config.tirionTimeoutMs });
  return {
    async run(input: TirionRunInput): Promise<TirionRunResult> {
      const cloneDir = await assertCloneReady(input.cloneDir, input.branch);
      const args = [
        "-C",
        cloneDir,
        "--access",
        config.tirionAccess,
        "--prompt-permission-mode",
        config.tirionPermissionMode,
        "--format",
        "result-json",
        "--output-last-message",
        lastMessagePath,
        "--timeout",
        String(Math.max(1, Math.ceil(config.tirionTimeoutMs / 1000))),
        "--prompt",
        input.prompt,
      ];
      mkdirSync(runsDir, { recursive: true });
      mkdirSync(dirname(lastMessagePath), { recursive: true });
      rmSync(lastMessagePath, { force: true });
      const profile = createShellSubagentProfile({
        id: "night-crew-fixer-tirion",
        name: "Tirion Fixer",
        runtime: "code-agent",
        command: config.tirionBin,
        args,
        timeoutMs: config.tirionTimeoutMs,
        metadata: { role: "Fixer" },
      });
      const sandbox =
        options.defaultSandbox ??
        options.sandboxFactory?.(cloneDir, config.tirionTimeoutMs) ??
        new LocalSandbox({
          mode: "local",
          root: cloneDir,
          timeoutMs: config.tirionTimeoutMs,
          env: { CI: "1" },
        });
      const result = await runner.run({
        task: input.prompt,
        profile,
        sandbox,
        cwd: cloneDir,
        stdin: "",
        timeoutMs: config.tirionTimeoutMs,
        metadata: { role: "Fixer" },
      });
      let summary = "";
      if (existsSync(lastMessagePath)) {
        summary = readFileSync(lastMessagePath, "utf8").trim().slice(0, 400);
      }
      return {
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        durationMs: result.durationMs,
        status: result.status,
        stdout: result.stdout,
        stderr: result.stderr,
        summary,
      };
    },
  };
}

export interface FixerOptions {
  logger: Logger;
  git: Git;
  tirion: TirionRunner;
  config: CrewConfig;
}

export interface FixOutcome {
  branch: string;
  files: string[];
  commit: string;
  summary: string;
  reusedCommit: boolean;
}

export function commitMessageForIssue(issue: SafeIssue): string {
  const title = issue.message.replace(/\s+/g, " ").trim();
  const clipped =
    title.length > 72 ? `${title.slice(0, 69)}...` : title;
  return `Fix ${issue.key}: ${issue.rule}${clipped ? ` - ${clipped}` : ""}`;
}

/** Enforce the file cap and the denylisted-path rules on the actual diff. */
export function validateChangedFiles(
  files: readonly string[],
  issueKey: string,
): string | undefined {
  const normalized = files.map(normalizeRepoPath);
  if (normalized.length > MAX_FIX_FILES) {
    return `${issueKey} fix touches ${normalized.length} files (limit ${MAX_FIX_FILES}): ${normalized.join(", ")}`;
  }
  const denied = normalized.find(isDependencyOrConfigFile);
  if (denied) {
    return `${issueKey} fix touches dependency/config file ${denied}`;
  }
  return undefined;
}

/** Discard the worktree and delete the local night-crew branch, never the base. */
export async function cleanupLocalBranch(
  git: Git,
  cloneDir: string,
  branch: string,
  baseBranch: string,
  logger: Logger,
): Promise<void> {
  assertSafeJobBranch(branch, baseBranch);
  try {
    await git.resetWorktree(cloneDir);
    await git.deleteLocalBranch(cloneDir, branch, baseBranch);
    logger.log("Fixer", `discarded local branch ${branch}`);
  } catch (error) {
    logger.log(
      "Fixer",
      `cleanup of ${branch} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Fix one issue on its own branch: ensure the branch, call tirion headless,
 * enforce diff safety and commit. Throws JobStoppedError("discarded") when the
 * diff is unsafe so the job machine stops the job without retries.
 */
export async function runFixer(
  cloneDir: string,
  issue: SafeIssue,
  branch: string,
  options: FixerOptions,
): Promise<FixOutcome> {
  const { logger, git, tirion, config } = options;
  assertSafeJobBranch(branch, config.targetBaseBranch);
  const absClone = await ensureCloneAndBranch(
    git,
    cloneDir,
    branch,
    config,
    logger,
  );

  const ahead = await git.commitsAheadOfBase(absClone, config.targetBaseBranch);
  if (ahead > 0) {
    const commit = await git.headSha(absClone);
    const files = await git.changedFilesAgainstBase(
      absClone,
      config.targetBaseBranch,
    );
    logger.log(
      "Fixer",
      `${issue.key}: fix already committed at ${commit.slice(0, 12)}; not running tirion again`,
    );
    return {
      branch,
      files,
      commit,
      summary: "fix already committed before restart",
      reusedCommit: true,
    };
  }
  await git.resetWorktree(absClone);

  const prompt = buildFixPrompt({
    issue,
    baseBranch: config.targetBaseBranch,
    branch,
    maxFiles: MAX_FIX_FILES,
  });
  logger.log("Fixer", `${issue.key}: calling tirion headless on ${branch}`);
  const result = await tirion.run({ prompt, cloneDir: absClone, branch });
  if (result.timedOut) {
    throw new Error(`tirion timed out after ${config.tirionTimeoutMs} ms`);
  }
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim().split("\n").slice(-3).join(" | ").slice(0, 300);
    throw new Error(
      `tirion exited with code ${result.exitCode}${detail ? `: ${detail}` : ""}`,
    );
  }
  logger.log(
    "Fixer",
    `${issue.key}: tirion finished in ${Math.round(result.durationMs / 1000)}s (exit 0)`,
  );

  const files = (await git.changedFiles(absClone)).map(normalizeRepoPath);
  if (files.length === 0) {
    throw new Error("tirion produced no file changes");
  }
  const violation = validateChangedFiles(files, issue.key);
  if (violation) {
    await git.resetWorktree(absClone);
    throw new JobStoppedError("discarded", violation, { files });
  }
  const commit = await git.commitAll(absClone, files, commitMessageForIssue(issue));
  logger.log(
    "Fixer",
    `${issue.key}: committed ${commit.slice(0, 12)} touching ${files.join(", ")}`,
  );
  return {
    branch,
    files,
    commit,
    summary: result.summary || "tirion completed",
    reusedCommit: false,
  };
}

export interface FixerHandlerOptions extends FixerOptions {
  cloneDir?: string;
}

/** Handlers for the first three job steps: claim, branch, fix. */
export function createFixerHandlers(options: FixerHandlerOptions): {
  claim: StepHandler;
  branch: StepHandler;
  fix: StepHandler;
} {
  const { config, git } = options;
  // Resolved once here; every git call and tirion's -C below get this value.
  const cloneDir = requireAbsoluteCloneDir(options.cloneDir ?? config.cloneDir);
  const requireIssue = (job: JobState): SafeIssue => {
    if (!job.issue) {
      throw new Error(`Job ${job.issueKey} has no saved issue snapshot`);
    }
    return job.issue;
  };
  return {
    claim: ({ job, logger: log }: { job: JobState; logger: Logger }) => {
      const issue = requireIssue(job);
      log.log(
        "Crew",
        `claimed ${issue.key} (${issue.rule}, ${issue.severity}) in ${issue.file}`,
      );
      return { issueKey: issue.key, rule: issue.rule, file: issue.file };
    },
    branch: async ({ job, logger: log }: { job: JobState; logger: Logger }) => {
      const issue = requireIssue(job);
      assertSafeJobBranch(job.branch, config.targetBaseBranch);
      const clone = await git.ensureClone(
        config.targetRepoUrl,
        cloneDir,
        config.targetBaseBranch,
      );
      log.log(
        "Fixer",
        clone.cloned
          ? `cloned ${config.targetRepoUrl} into ${cloneDir}`
          : `reused existing clone at ${cloneDir}`,
      );
      const branch = await git.ensureBranch(
        cloneDir,
        job.branch,
        config.targetBaseBranch,
      );
      log.log(
        "Fixer",
        `${issue.key}: ${branch.created ? "created" : "reusing"} branch ${job.branch} from origin/${config.targetBaseBranch}`,
      );
      return { branch: job.branch, created: branch.created };
    },
    fix: async ({ job, logger: log }: { job: JobState; logger: Logger }) => {
      const issue = requireIssue(job);
      try {
        const outcome = await runFixer(cloneDir, issue, job.branch, {
          logger: log,
          git,
          tirion: options.tirion,
          config,
        });
        return {
          branch: outcome.branch,
          files: outcome.files,
          commit: outcome.commit,
          summary: outcome.summary,
          reusedCommit: outcome.reusedCommit,
        };
      } catch (error) {
        if (error instanceof JobStoppedError) {
          await cleanupLocalBranch(
            git,
            cloneDir,
            job.branch,
            config.targetBaseBranch,
            log,
          );
        }
        throw error;
      }
    },
  };
}
