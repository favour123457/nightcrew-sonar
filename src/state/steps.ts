import type { Logger, Role } from "../logger.js";
import type { CrewStore } from "./store.js";
import {
  JOB_STEP_NAMES,
  TOTAL_JOB_STEPS,
  type JobState,
  type JobStepName,
  type SafeIssue,
  type StepRecord,
} from "./types.js";

/** Thrown by tests (or crash hooks) to simulate a process killed mid-step. */
export class SimulatedCrash extends Error {
  constructor(message = "simulated crash") {
    super(message);
    this.name = "SimulatedCrash";
  }
}

/**
 * Thrown by a step handler to stop the job cleanly: the step is recorded as
 * done with an outcome, the remaining steps are skipped and the job becomes
 * `discarded` or `needs_you` (both terminal, never retried).
 */
export class JobStoppedError extends Error {
  readonly status: "discarded" | "needs_you";
  readonly reason: string;
  readonly data?: Record<string, unknown>;

  constructor(
    status: "discarded" | "needs_you",
    reason: string,
    data?: Record<string, unknown>,
  ) {
    super(reason);
    this.name = "JobStoppedError";
    this.status = status;
    this.reason = reason;
    if (data) this.data = data;
  }
}

/** Which role owns each numbered step (used for log lines and resume lines). */
export const STEP_ROLES: Record<JobStepName, Role> = {
  claim: "Crew",
  branch: "Fixer",
  fix: "Fixer",
  test: "Gatekeeper",
  publish: "Gatekeeper",
  "pull-request": "Gatekeeper",
};

export function branchNameForIssue(issueKey: string): string {
  let slug = issueKey.toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
  let start = 0;
  let end = slug.length;
  while (start < end && slug[start] === "-") start += 1;
  while (end > start && slug[end - 1] === "-") end -= 1;
  slug = slug.slice(start, end);
  return `night-crew/${slug || "issue"}`;
}

export function createJob(
  issueKey: string,
  now: Date = new Date(),
  branch: string = branchNameForIssue(issueKey),
  issue?: SafeIssue,
): JobState {
  const timestamp = now.toISOString();
  return {
    version: 1,
    issueKey,
    ...(issue ? { issue } : {}),
    branch,
    status: "queued",
    currentStep: 1,
    attempts: 0,
    steps: JOB_STEP_NAMES.map((name) => ({
      name,
      status: "pending",
      attempts: 0,
    })),
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

function stepAt(job: JobState, stepNumber: number): StepRecord {
  const step = job.steps[stepNumber - 1];
  if (!step) {
    throw new Error(
      `Step ${stepNumber} is out of range for job ${job.issueKey} (1..${TOTAL_JOB_STEPS})`,
    );
  }
  return step;
}

export function firstIncompleteStep(
  job: JobState,
): { number: number; step: StepRecord } | undefined {
  for (let index = 0; index < job.steps.length; index += 1) {
    const step = job.steps[index]!;
    if (step.status !== "done" && step.status !== "skipped") {
      return { number: index + 1, step };
    }
  }
  return undefined;
}

function advance(job: JobState): void {
  const next = firstIncompleteStep(job);
  if (next) {
    job.currentStep = next.number;
    job.status = "in_progress";
  } else {
    job.currentStep = TOTAL_JOB_STEPS + 1;
    job.status = "done";
  }
}

export function beginStep(
  job: JobState,
  stepNumber: number,
  now: Date = new Date(),
): StepRecord {
  const step = stepAt(job, stepNumber);
  const timestamp = now.toISOString();
  step.status = "in_progress";
  step.attempts += 1;
  step.startedAt = timestamp;
  delete step.error;
  job.status = "in_progress";
  job.currentStep = stepNumber;
  job.updatedAt = timestamp;
  return step;
}

export function completeStep(
  job: JobState,
  stepNumber: number,
  data: Record<string, unknown> = {},
  now: Date = new Date(),
): void {
  const step = stepAt(job, stepNumber);
  const timestamp = now.toISOString();
  step.status = "done";
  step.finishedAt = timestamp;
  step.data = { ...(step.data ?? {}), ...data };
  delete step.error;
  delete job.reason;
  job.updatedAt = timestamp;
  advance(job);
}

export function skipStep(
  job: JobState,
  stepNumber: number,
  reason: string,
  now: Date = new Date(),
): void {
  const step = stepAt(job, stepNumber);
  const timestamp = now.toISOString();
  step.status = "skipped";
  step.finishedAt = timestamp;
  step.data = { ...(step.data ?? {}), reason };
  delete step.error;
  job.updatedAt = timestamp;
  advance(job);
}

export function failStep(
  job: JobState,
  stepNumber: number,
  error: string,
  now: Date = new Date(),
): void {
  const step = stepAt(job, stepNumber);
  const timestamp = now.toISOString();
  step.status = "failed";
  step.finishedAt = timestamp;
  step.error = error;
  job.status = "failed";
  job.currentStep = stepNumber;
  job.attempts += 1;
  job.reason = error;
  job.updatedAt = timestamp;
}

export interface StepContext {
  job: JobState;
  step: StepRecord;
  stepNumber: number;
  totalSteps: number;
  logger: Logger;
  /** Persist the in-progress job (for handlers that checkpoint side effects). */
  save: () => void;
}

export type StepHandler = (
  context: StepContext,
) => Promise<Record<string, unknown> | void> | Record<string, unknown> | void;

export interface JobRunnerOptions {
  store: CrewStore;
  logger: Logger;
  handlers: Partial<Record<JobStepName, StepHandler>>;
  /** Failed attempts allowed per issue before the job is left for a human. */
  maxAttempts?: number;
  /** Stop after completing this step number (used to hand a job between roles). */
  stopAfterStep?: number;
  now?: () => Date;
}

export interface RunJobResult {
  job: JobState;
  /** Set when this call resumed an unfinished job at the given step number. */
  resumedFromStep?: number;
  skipped: boolean;
}

const TERMINAL_STATUSES = new Set(["done", "discarded", "needs_you"]);

/**
 * Drive one issue job through its six numbered steps, persisting state before
 * and after every step. Calling it again after a crash resumes at the first
 * unfinished step; finished steps are never re-run.
 */
export async function runJob(
  options: JobRunnerOptions,
  issueKey: string,
  branch: string = branchNameForIssue(issueKey),
  issue?: SafeIssue,
): Promise<RunJobResult> {
  const { store, logger, handlers } = options;
  const now = options.now ?? (() => new Date());
  const maxAttempts = options.maxAttempts ?? 3;

  let job = store.readJob(issueKey);
  const loaded = job !== undefined;
  if (!job) {
    job = createJob(issueKey, now(), branch, issue);
    store.writeJob(job);
  }

  if (TERMINAL_STATUSES.has(job.status)) {
    logger.log("Crew", `job ${issueKey} already ${job.status}; skipping`);
    return { job, skipped: true };
  }

  if (job.status === "failed" && job.attempts >= maxAttempts) {
    const failed = job.steps.find((step) => step.status === "failed");
    const role = failed ? STEP_ROLES[failed.name] : "Crew";
    logger.log(
      role,
      `job ${issueKey} failed after ${job.attempts} attempt(s); not retrying: ${job.reason ?? "unknown error"}`,
    );
    return { job, skipped: true };
  }

  let next = firstIncompleteStep(job);
  let resumedFromStep: number | undefined;
  if (
    loaded &&
    next &&
    (next.number > 1 ||
      next.step.status === "in_progress" ||
      next.step.status === "failed")
  ) {
    resumedFromStep = next.number;
    logger.resumed(STEP_ROLES[next.step.name], {
      step: next.number,
      total: TOTAL_JOB_STEPS,
      key: issueKey,
    });
  }

  while (next) {
    const { number, step } = next;
    const role = STEP_ROLES[step.name];
    const handler = handlers[step.name];
    if (!handler) {
      throw new Error(
        `No handler registered for step ${number} (${step.name}) of job ${issueKey}`,
      );
    }

    beginStep(job, number, now());
    store.writeJob(job);
    logger.log(
      role,
      `step ${number} of ${TOTAL_JOB_STEPS} (${step.name}) started for ${issueKey}`,
    );

    try {
      const data = (await handler({
        job,
        step,
        stepNumber: number,
        totalSteps: TOTAL_JOB_STEPS,
        logger,
        save: () => store.writeJob(job),
      })) ?? {};
      completeStep(job, number, data, now());
      store.writeJob(job);
      logger.log(
        role,
        `step ${number} of ${TOTAL_JOB_STEPS} (${step.name}) done for ${issueKey}`,
      );
    } catch (error) {
      if (error instanceof SimulatedCrash) throw error;
      if (error instanceof JobStoppedError) {
        completeStep(
          job,
          number,
          {
            ...(error.data ?? {}),
            outcome: error.status,
            reason: error.reason,
          },
          now(),
        );
        for (const remaining of job.steps) {
          if (remaining.status === "pending") {
            remaining.status = "skipped";
            remaining.data = {
              ...(remaining.data ?? {}),
              reason: `job ${error.status}: ${error.reason}`,
            };
          }
        }
        job.status = error.status;
        job.reason = error.reason;
        job.currentStep = TOTAL_JOB_STEPS + 1;
        job.updatedAt = now().toISOString();
        store.writeJob(job);
        logger.log(role, `job ${issueKey} ${error.status}: ${error.reason}`);
        return {
          job,
          ...(resumedFromStep !== undefined ? { resumedFromStep } : {}),
          skipped: false,
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      failStep(job, number, message, now());
      store.writeJob(job);
      logger.log(
        role,
        `step ${number} of ${TOTAL_JOB_STEPS} (${step.name}) failed for ${issueKey}: ${message}`,
      );
      throw error;
    }

    if (
      options.stopAfterStep !== undefined &&
      number >= options.stopAfterStep
    ) {
      return {
        job,
        ...(resumedFromStep !== undefined ? { resumedFromStep } : {}),
        skipped: false,
      };
    }

    next = firstIncompleteStep(job);
  }

  return {
    job,
    ...(resumedFromStep !== undefined ? { resumedFromStep } : {}),
    skipped: false,
  };
}
