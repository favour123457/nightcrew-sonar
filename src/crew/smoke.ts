import type { CrewConfig } from "../config.js";
import type { Logger } from "../logger.js";
import { SonarClient } from "../integrations/sonar.js";
import { Git, assertSafeJobBranch } from "../integrations/git.js";
import { JobStoppedError } from "../state/steps.js";
import type { SafeIssue } from "../state/types.js";
import { runScout } from "./scout.js";
import { triageIssues } from "./triage.js";
import {
  cleanupLocalBranch,
  requireAbsoluteCloneDir,
  runFixer,
  type TirionRunner,
} from "./fixer.js";

export class SmokeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SmokeError";
  }
}

export type SmokeOutcome =
  | "no-eligible-issue"
  | "needs-you"
  | "discarded"
  | "fixed-not-pushed"
  | "failed";

export interface SmokeResult {
  outcome: SmokeOutcome;
  issue?: SafeIssue;
  branch?: string;
  commit?: string;
  files?: string[];
  reason?: string;
  needsYouCount?: number;
}

export interface SmokeOptions {
  logger: Logger;
  config: CrewConfig;
  /** Overrides for tests. */
  sonar?: Pick<SonarClient, "fetchOpenIssues">;
  tirion?: TirionRunner;
  git?: Git;
  cloneDir?: string;
}

/**
 * One-issue live check: Scout -> Triage -> Fixer, never push, never PR.
 * The fix is committed on a local night-crew branch so you can inspect it.
 */
/**
 * Smoke must never push or delete anything on the remote. Wrap the git client
 * so an accidental push/remote-delete throws instead of reaching origin.
 */
export function guardSmokeGit(git: Git): Git {
  const forbidden = new Set<PropertyKey>(["pushBranch", "deleteRemoteBranch"]);
  return new Proxy(git, {
    get(target, prop, receiver) {
      if (forbidden.has(prop)) {
        return async (): Promise<never> => {
          throw new SmokeError(
            `smoke must never call git.${String(prop)}; it only commits locally and never pushes`,
          );
        };
      }
      const value = Reflect.get(target, prop, receiver) as unknown;
      return typeof value === "function"
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

export async function runSmoke(options: SmokeOptions): Promise<SmokeResult> {
  const { logger, config } = options;
  const rawGit = options.git ?? new Git({ env: { ...process.env } });
  const git = guardSmokeGit(rawGit);
  logger.log(
    "Crew",
    `smoke: one issue against ${config.sonarProjectKey}, no push`,
  );

  try {
    const cloneDir = requireAbsoluteCloneDir(options.cloneDir ?? config.cloneDir);
    const sonar = options.sonar ?? new SonarClient({
      hostUrl: config.sonarHostUrl,
      token: config.sonarToken,
      organization: config.sonarOrg,
      projectKey: config.sonarProjectKey,
    });
    const scouted = await runScout(sonar, logger, {
      projectKey: config.sonarProjectKey,
    });
    const triage = triageIssues(scouted.issues, logger);
    if (triage.safe.length === 0) {
      logger.log(
        "Crew",
        `smoke: no eligible issue right now (${triage.needsYou.length} need a human)`,
      );
      return {
        outcome: "no-eligible-issue",
        needsYouCount: triage.needsYou.length,
      };
    }
    const issue: SafeIssue = triage.safe[0]!;
    const branch = `night-crew/${issue.key}`;

    await git.ensureClone(
      config.targetRepoUrl,
      cloneDir,
      config.targetBaseBranch,
    );
    await git.ensureBranch(cloneDir, branch, config.targetBaseBranch);
    try {
      const outcome = await runFixer(cloneDir, issue, branch, {
        logger,
        git,
        tirion: options.tirion ?? missingTirion(),
        config,
      });
      logger.log(
        "Crew",
        `smoke done: ${issue.key} fixed on ${branch}; nothing pushed — inspect and delete the branch afterwards`,
      );
      return {
        outcome: "fixed-not-pushed",
        issue,
        branch,
        commit: outcome.commit,
        files: outcome.files,
      };
    } catch (error) {
      if (error instanceof JobStoppedError && error.status === "discarded") {
        await cleanupLocalBranch(
          git,
          cloneDir,
          branch,
          config.targetBaseBranch,
          logger,
        );
        logger.log("Crew", `smoke: discarded: ${error.reason}`);
        return {
          outcome: "discarded",
          issue,
          branch,
          reason: error.reason,
        };
      }
      throw error;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.log("Crew", `smoke failed: ${message}`);
    return { outcome: "failed", reason: message };
  }
}

function missingTirion(): TirionRunner {
  return {
    async run() {
      throw new SmokeError("no tirion runner configured for smoke");
    },
  };
}

/** Guard used by the smoke script so a misuse can never reach a push path. */
export function assertSmokeBranch(branch: string | undefined, config: CrewConfig): void {
  if (branch) assertSafeJobBranch(branch, config.targetBaseBranch);
}
