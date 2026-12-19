import { join } from "node:path";
import type { DiscordFetchLike, DiscordPostResult } from "../integrations/discord.js";
import type { Logger } from "../logger.js";
import { createRunState, type CrewStore } from "../state/store.js";
import type { JobState, RunState } from "../state/types.js";
import { runCycle, type CycleDeps } from "./workflow.js";
import { writeAndSendMorningReport } from "./reporter.js";

export interface RunCrewOptions extends CycleDeps {
  dryRun: boolean;
  night: boolean;
  store: CrewStore;
  /** Overrides for tests. */
  discordFetch?: DiscordFetchLike;
  webhookUrl?: string;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  /** Cap on HTTP 429 backoffs in single-run mode (night mode backs off until the deadline). */
  maxRateLimitBackoffs?: number;
}

export interface RunCrewResult {
  state: RunState;
  cycles: number;
  reportPath: string;
  discord: DiscordPostResult;
  stopped: boolean;
}

const HOUR_MS = 3_600_000;

export function nightLabel(date: Date): string {
  return date.toISOString().slice(0, 10);
}

const TERMINAL_STATUSES = new Set(["done", "discarded", "needs_you"]);

/** Jobs that can still make progress (not terminal and not past the attempt cap). */
export function countActiveJobs(
  jobs: readonly JobState[],
  maxAttempts: number,
): number {
  let active = 0;
  for (const job of jobs) {
    if (TERMINAL_STATUSES.has(job.status)) continue;
    if (job.status === "failed" && job.attempts >= maxAttempts) continue;
    active += 1;
  }
  return active;
}

/** True when an error (or the workflow error wrapping it) is an HTTP 429. */
export function isRateLimited(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    const candidate = error as {
      status?: unknown;
      statusCode?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    if (candidate.status === 429 || candidate.statusCode === 429) return true;
    if (typeof candidate.message === "string" && /HTTP 429\b/i.test(candidate.message)) {
      return true;
    }
    if (candidate.cause !== undefined && candidate.cause !== error) {
      return isRateLimited(candidate.cause);
    }
  }
  return false;
}

/** Exponential backoff for HTTP 429, capped by the poll interval (min 1 minute). */
export function rateLimitBackoffMs(attempt: number, pollMinutes: number): number {
  const cap = Math.max(60_000, Math.round(pollMinutes * 60_000));
  return Math.min(60_000 * 2 ** Math.max(0, attempt - 1), cap);
}

/**
 * Top-level crew run: start or resume a night run, loop cycles in `--night`
 * mode until RUN_HOURS elapse (heartbeat every cycle, backoff on HTTP 429),
 * and finish with the morning report plus Discord post.
 */
export async function runCrew(options: RunCrewOptions): Promise<RunCrewResult> {
  const { config, logger, store } = options;
  const now = options.now ?? (() => new Date());
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const dryRun = options.dryRun;

  const lock = store.acquireLock({ startedAt: now().toISOString() });
  if (lock.staleRemoved) {
    logger.log("Crew", "removed a stale crew.lock left by a previous process");
  }

  let cycles = 0;
  let stopped = false;
  let failedCycle = false;
  let consecutiveRateLimits = 0;
  const maxBackoffs =
    options.maxRateLimitBackoffs ?? (options.night ? Number.POSITIVE_INFINITY : 3);

  try {
    let state = store.readState();
    const resuming = state !== undefined && state.stage !== "done";
    if (!state || !resuming) {
      state = createRunState({ night: nightLabel(now()), dryRun, now: now() });
      store.writeState(state);
      logger.log(
        "Crew",
        `starting night run ${state.night} (dryRun=${dryRun}, night=${options.night})`,
      );
    } else {
      state.dryRun = dryRun;
      state.updatedAt = now().toISOString();
      store.writeState(state);
      logger.log(
        "Crew",
        `resuming night ${state.night} from stage ${state.stage} (dryRun=${dryRun}, night=${options.night})`,
      );
    }

    const deadlineMs = Date.parse(state.startedAt) + config.runHours * HOUR_MS;

    const appendError = (message: string): void => {
      const current = store.readState() ?? state!;
      current.errors = [
        ...(current.errors ?? []),
        `${now().toISOString()} ${message}`,
      ];
      current.updatedAt = now().toISOString();
      store.writeState(current);
    };

    for (;;) {
      if (options.signal?.aborted) {
        stopped = true;
        break;
      }
      cycles += 1;
      failedCycle = false;
      try {
        const result = await runCycle({ ...options, now });
        consecutiveRateLimits = 0;
        logger.log(
          "Crew",
          `cycle ${cycles} finished: ${result.queued} queued, ${result.safe} safe, ${result.needsYou} need a human${result.resumedFromCheckpoint ? " (resumed from checkpoint)" : ""}`,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (isRateLimited(error)) {
          consecutiveRateLimits += 1;
          if (consecutiveRateLimits > maxBackoffs) {
            failedCycle = true;
            appendError(
              `cycle ${cycles} rate limited (HTTP 429); gave up after ${maxBackoffs} backoff(s): ${message}`,
            );
            logger.log(
              "Crew",
              `rate limited (HTTP 429); giving up after ${maxBackoffs} backoff(s)`,
            );
            break;
          }
          const delayMs = rateLimitBackoffMs(
            consecutiveRateLimits,
            config.pollMinutes,
          );
          const delaySeconds = Math.round(delayMs / 1000);
          appendError(
            `cycle ${cycles} rate limited (HTTP 429); backed off ${delaySeconds}s`,
          );
          logger.log(
            "Crew",
            `rate limited (HTTP 429); backing off ${delaySeconds}s before retrying`,
          );
          await sleep(delayMs);
          continue;
        }
        failedCycle = true;
        appendError(`cycle ${cycles} failed: ${message}`);
        logger.log("Crew", `cycle ${cycles} failed: ${message}`);
        if (!options.night) break;
      }

      const jobs = store.listJobs();
      const active = countActiveJobs(jobs, config.maxAttemptsPerIssue);
      const current = store.readState()!;
      current.heartbeat = now().toISOString();
      current.updatedAt = current.heartbeat;
      store.writeState(current);
      logger.log(
        "Crew",
        `heartbeat: cycle ${cycles} done at ${current.heartbeat}; ${active} active job(s), ${jobs.length} tracked`,
      );

      if (!options.night) break;
      if (options.signal?.aborted) {
        stopped = true;
        break;
      }
      if (now().getTime() >= deadlineMs) break;
      logger.log(
        "Crew",
        `sleeping ${config.pollMinutes} minute(s) until the next cycle`,
      );
      await sleep(Math.round(config.pollMinutes * 60_000));
    }

    state = store.readState()!;
    if (stopped || (!options.night && failedCycle)) {
      // Leave the state resumable: the next `npm run crew` picks up from here.
      if (stopped) {
        logger.log(
          "Crew",
          "stop requested; leaving state resumable for the next run",
        );
      }
    } else {
      state.stage = "done";
    }
    state.updatedAt = now().toISOString();
    store.writeState(state);

    const jobs = store.listJobs();
    const reportPath = join(config.runsDir, "morning-report.md");
    const report = await writeAndSendMorningReport({
      reportPath,
      input: {
        state,
        jobs,
        logPath: logger.path,
        now: now(),
        secrets: options.secrets ?? [],
      },
      webhookUrl: options.webhookUrl ?? config.discordWebhookUrl,
      ...(options.discordFetch ? { fetchImpl: options.discordFetch } : {}),
      logger,
    });
    logger.log(
      "Crew",
      `night run ${state.night} finished after ${cycles} cycle(s)`,
    );
    return {
      state,
      cycles,
      reportPath: report.reportPath,
      discord: report.discord,
      stopped,
    };
  } finally {
    lock.release();
  }
}

