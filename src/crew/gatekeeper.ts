import type { CrewConfig } from "../config.js";
import { sanitizedChildEnv } from "../config.js";
import type { Logger } from "../logger.js";
import {
  GitHubClient,
  parseGitHubRepo,
  type CreatePullRequestInput,
  type PullRequest,
} from "../integrations/github.js";
import { assertSafeJobBranch, Git, runShellCommand } from "../integrations/git.js";
import type { QualityGateCondition, QualityGateResult } from "../integrations/sonar.js";
import { JobStoppedError, type StepHandler } from "../state/steps.js";
import type { JobState, SafeIssue } from "../state/types.js";
import { requireAbsoluteCloneDir } from "./fixer.js";

export interface GatekeeperGitHub {
  findOpenPullRequest(head: string): Promise<PullRequest | undefined>;
  createDraftPullRequest(input: CreatePullRequestInput): Promise<PullRequest>;
  markReadyForReview(pr: PullRequest): Promise<PullRequest>;
  closePullRequest(prNumber: number): Promise<PullRequest>;
}

export interface GatekeeperSonar {
  waitForAnalysis(
    ref: { pullRequest: string } | { branch: string },
    options?: { timeoutMs?: number; pollIntervalMs?: number },
  ): Promise<QualityGateResult>;
}

export interface PushConfirmationRequest {
  issueKey: string;
  repoUrl: string;
  branch: string;
  baseBranch: string;
}

export type PushConfirmer = (request: PushConfirmationRequest) => Promise<boolean>;

/** Default pre-push gate: print the destination and wait for the user to type y. */
export async function promptPushConfirmation(
  request: PushConfirmationRequest,
): Promise<boolean> {
  const { createInterface } = await import("node:readline/promises");
  process.stdout.write(
    `About to push branch "${request.branch}" to repo ${request.repoUrl}.\nType y to continue: `,
  );
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question("");
    return answer.trim().toLowerCase() === "y";
  } finally {
    rl.close();
  }
}

export interface GatekeeperOptions {
  config: CrewConfig;
  logger: Logger;
  git: Git;
  sonar: GatekeeperSonar;
  /** Injectable for tests; otherwise built from TARGET_REPO_URL on demand. */
  github?: GatekeeperGitHub;
  cloneDir?: string;
  dryRun?: boolean;
  /** Injectable for tests; defaults to reading a y confirmation from stdin. */
  confirmPush?: PushConfirmer;
}

export function formatFailedConditions(gate: QualityGateResult): string {
  const failed = gate.conditions
    .filter((condition) => condition.status && condition.status !== "OK")
    .map(
      (condition) =>
        `${condition.metricKey} ${condition.actualValue ?? "?"}${condition.comparator ?? ""}${condition.errorThreshold ?? ""} (${condition.status})`,
    );
  return failed.join(", ");
}

export function buildPullRequestTitle(
  issue: SafeIssue | undefined,
  issueKey: string,
): string {
  return `Fix ${issueKey}: ${issue?.rule ?? "SonarQube issue"}`;
}

export function buildPullRequestBody(
  issue: SafeIssue | undefined,
  issueKey: string,
  config: CrewConfig,
): string {
  const lines = [
    `Automated fix by **night-crew** for SonarQube issue \`${issueKey}\`.`,
    "",
  ];
  if (issue) {
    const location = issue.line ? `${issue.file}:${issue.line}` : issue.file;
    lines.push(
      `- Rule: \`${issue.rule}\` (${issue.type}, ${issue.severity})`,
      `- Location: \`${location}\``,
      `- Message: ${issue.message}`,
      "",
    );
  }
  lines.push(
    `SonarQube: ${config.sonarHostUrl}/project/issues?id=${encodeURIComponent(config.sonarProjectKey)}&issues=${encodeURIComponent(issueKey)}`,
    "",
    "This pull request is opened as a draft. It is marked ready for review only after the target tests and the SonarQube quality gate for this PR pass; otherwise night-crew closes it and deletes the branch. It is never merged automatically.",
  );
  return lines.join("\n");
}

function defaultGitHub(config: CrewConfig): GitHubClient {
  const { owner, repo } = parseGitHubRepo(config.targetRepoUrl);
  return new GitHubClient({
    apiUrl: config.githubApiUrl,
    token: config.githubToken,
    owner,
    repo,
  });
}

export function createGatekeeperHandlers(options: GatekeeperOptions): {
  test: StepHandler;
  publish: StepHandler;
  "pull-request": StepHandler;
} {
  const { config, logger, git, sonar } = options;
  // Absolute from config; reject a relative override instead of resolving it
  // against whatever cwd a later child command happens to run in.
  const cloneDir = requireAbsoluteCloneDir(options.cloneDir ?? config.cloneDir);
  const dryRun = options.dryRun === true;
  const confirmPush = options.confirmPush ?? promptPushConfirmation;
  let githubClient: GatekeeperGitHub | undefined = options.github;
  const getGitHub = (): GatekeeperGitHub => {
    if (!githubClient) githubClient = defaultGitHub(config);
    return githubClient;
  };

  async function rejectWithReason(params: {
    job: JobState;
    pr?: PullRequest;
    gateStatus?: string;
    reason: string;
    log: Logger;
  }): Promise<never> {
    const { job, pr, gateStatus, reason, log } = params;
    const actions: string[] = [];
    if (pr) {
      try {
        await getGitHub().closePullRequest(pr.number);
        log.log("Gatekeeper", `${job.issueKey}: closed PR #${pr.number}`);
        actions.push(`closed PR #${pr.number}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log.log(
          "Gatekeeper",
          `${job.issueKey}: failed to close PR #${pr.number}: ${message}`,
        );
        actions.push(`failed to close PR #${pr.number}`);
      }
    }
    let deleted = false;
    try {
      deleted = await git.deleteRemoteBranch(
        cloneDir,
        job.branch,
        config.targetBaseBranch,
      );
      log.log(
        "Gatekeeper",
        deleted
          ? `${job.issueKey}: deleted remote branch ${job.branch}`
          : `${job.issueKey}: remote branch ${job.branch} was already absent`,
      );
      if (deleted) actions.push(`deleted remote branch ${job.branch}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.log(
        "Gatekeeper",
        `${job.issueKey}: failed to delete remote branch ${job.branch}: ${message}`,
      );
      actions.push(`failed to delete remote branch ${job.branch}`);
    }
    const recorded = actions.length > 0 ? `${reason} (${actions.join(", ")})` : reason;
    throw new JobStoppedError("discarded", recorded, {
      ...(pr ? { prNumber: pr.number } : {}),
      ...(gateStatus ? { gateStatus } : {}),
      reason,
      deletedBranch: deleted,
    });
  }

  const test: StepHandler = async ({ job, logger: log }) => {
    const command = config.targetTestCommand.trim();
    if (command.length === 0) {
      throw new Error(
        "TARGET_TEST_COMMAND is not configured; cannot verify the fix",
      );
    }
    log.log("Gatekeeper", `${job.issueKey}: running target tests: ${command}`);
    const startedAt = Date.now();
    const result = await runShellCommand(command, {
      cwd: cloneDir,
      env: sanitizedChildEnv(process.env),
      timeoutMs: config.targetTestTimeoutMs,
    });
    const durationMs = Date.now() - startedAt;
    const tail = `${result.stdout}\n${result.stderr}`
      .trim()
      .split("\n")
      .slice(-5)
      .join("\n")
      .slice(0, 500);
    if (result.timedOut) {
      throw new Error(
        `target tests timed out after ${config.targetTestTimeoutMs} ms`,
      );
    }
    if (result.exitCode !== 0) {
      throw new Error(
        `target tests failed (exit ${result.exitCode})${tail ? `: ${tail}` : ""}`,
      );
    }
    log.log(
      "Gatekeeper",
      `${job.issueKey}: target tests passed in ${Math.round(durationMs / 1000)}s`,
    );
    return {
      passed: true,
      command,
      exitCode: result.exitCode,
      durationMs,
      outputTail: tail,
    };
  };

  const publish: StepHandler = async ({ job, logger: log }) => {
    assertSafeJobBranch(job.branch, config.targetBaseBranch);
    if (dryRun) {
      log.log(
        "Gatekeeper",
        `dry-run: would push branch ${job.branch} to origin (not pushing)`,
      );
      return { pushed: false, dryRun: true, branch: job.branch };
    }
    const ahead = await git.commitsAheadOfBase(cloneDir, config.targetBaseBranch);
    if (ahead <= 0) {
      throw new Error(
        `nothing to publish for ${job.issueKey}: no commits ahead of ${config.targetBaseBranch}`,
      );
    }
    log.log(
      "Gatekeeper",
      `${job.issueKey}: about to push branch ${job.branch} to repo ${config.targetRepoUrl}; waiting for confirmation`,
    );
    const confirmed = await confirmPush({
      issueKey: job.issueKey,
      repoUrl: config.targetRepoUrl,
      branch: job.branch,
      baseBranch: config.targetBaseBranch,
    });
    if (!confirmed) {
      log.log(
        "Gatekeeper",
        `${job.issueKey}: push to ${config.targetRepoUrl} (${job.branch}) declined; nothing was pushed`,
      );
      throw new Error(
        `push of branch ${job.branch} to ${config.targetRepoUrl} declined; nothing was pushed`,
      );
    }
    await git.pushBranch(cloneDir, job.branch, config.targetBaseBranch);
    log.log(
      "Gatekeeper",
      `${job.issueKey}: pushed branch ${job.branch} to origin`,
    );
    return { pushed: true, dryRun: false, branch: job.branch, commitsAhead: ahead };
  };

  const pullRequest: StepHandler = async ({ job, logger: log }) => {
    const issue = job.issue;
    const issueKey = job.issueKey;

    if (dryRun) {
      log.log(
        "Gatekeeper",
        config.gateMode === "pr"
          ? `dry-run: would open a draft PR for ${job.branch}, wait for its SonarQube quality gate and mark it ready only if tests and gate pass (not doing it)`
          : `dry-run: would wait for the SonarQube branch quality gate of ${job.branch} and delete the branch if it fails (not doing it)`,
      );
      return {
        dryRun: true,
        gateMode: config.gateMode,
        branch: job.branch,
        opened: false,
        ready: false,
      };
    }

    const testStep = job.steps.find((step) => step.name === "test");
    const testsPassed =
      testStep?.status === "done" && testStep.data?.passed === true;
    if (!testsPassed) {
      throw new JobStoppedError(
        "discarded",
        `target tests did not pass for ${issueKey}; refusing to open or mark a PR`,
        { testsPassed: false },
      );
    }

    if (config.gateMode === "branch") {
      let gate: QualityGateResult;
      try {
        log.log(
          "Gatekeeper",
          `${issueKey}: waiting for SonarQube branch analysis of ${job.branch}`,
        );
        gate = await sonar.waitForAnalysis(
          { branch: job.branch },
          {
            timeoutMs: config.sonarAnalysisTimeoutMs,
            pollIntervalMs: config.sonarPollIntervalMs,
          },
        );
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return rejectWithReason({
          job,
          log,
          reason: `SonarQube branch analysis of ${job.branch} did not complete: ${detail}`,
        });
      }
      if (gate.status !== "OK") {
        const conditions = formatFailedConditions(gate);
        return rejectWithReason({
          job,
          log,
          gateStatus: gate.status,
          reason: `quality gate ${gate.status} on branch ${job.branch}${conditions ? `: ${conditions}` : ""}`,
        });
      }
      log.log(
        "Gatekeeper",
        `${issueKey}: quality gate OK on branch ${job.branch} (GATE_MODE=branch, no PR opened)`,
      );
      return {
        gateMode: "branch",
        branch: job.branch,
        gateStatus: gate.status,
        gateConditions: gate.conditions,
        ready: true,
      };
    }

    const github = getGitHub();
    let pr = await github.findOpenPullRequest(job.branch);
    if (pr) {
      log.log(
        "Gatekeeper",
        `${issueKey}: reusing open PR #${pr.number} for ${job.branch}`,
      );
    } else {
      pr = await github.createDraftPullRequest({
        title: buildPullRequestTitle(issue, issueKey),
        body: buildPullRequestBody(issue, issueKey, config),
        head: job.branch,
        base: config.targetBaseBranch,
        draft: true,
      });
      log.log(
        "Gatekeeper",
        `${issueKey}: opened draft PR #${pr.number} (${pr.htmlUrl})`,
      );
    }

    let gate: QualityGateResult;
    try {
      log.log(
        "Gatekeeper",
        `${issueKey}: waiting for SonarQube analysis of PR #${pr.number}`,
      );
      gate = await sonar.waitForAnalysis(
        { pullRequest: String(pr.number) },
        {
          timeoutMs: config.sonarAnalysisTimeoutMs,
          pollIntervalMs: config.sonarPollIntervalMs,
        },
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return rejectWithReason({
        job,
        pr,
        log,
        reason: `SonarQube analysis of PR #${pr.number} did not complete: ${detail}`,
      });
    }

    if (gate.status !== "OK") {
      const conditions = formatFailedConditions(gate);
      return rejectWithReason({
        job,
        pr,
        gateStatus: gate.status,
        log,
        reason: `quality gate ${gate.status} on PR #${pr.number}${conditions ? `: ${conditions}` : ""}`,
      });
    }

    const updated = await github.markReadyForReview(pr);
    log.log(
      "Gatekeeper",
      `${issueKey}: tests passed and quality gate OK; marked PR #${pr.number} ready for review`,
    );
    return {
      gateMode: "pr",
      prNumber: pr.number,
      prUrl: updated.htmlUrl || pr.htmlUrl,
      gateStatus: gate.status,
      gateConditions: gate.conditions,
      draft: false,
      ready: true,
      closed: false,
      deletedBranch: false,
    };
  };

  return { test, publish, "pull-request": pullRequest };
}

export type { QualityGateCondition };
