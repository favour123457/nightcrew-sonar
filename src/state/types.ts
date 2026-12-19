/** One source location reported by SonarQube (file path relative to the repo root). */
export interface IssueLocation {
  file: string;
  line?: number;
}

/** A normalized open SonarQube Cloud issue. */
export interface SonarIssue {
  key: string;
  rule: string;
  type: string;
  severity: string;
  project: string;
  file: string;
  line?: number;
  message: string;
  /** Secondary locations, grouped by flow, already normalized to repo-relative files. */
  flows: IssueLocation[][];
}

/** What Scout hands to Triage. */
export interface ScoutResult {
  fetchedAt: string;
  projectKey: string;
  issues: SonarIssue[];
  totalFetched: number;
  duplicatesRemoved: number;
}

/** A safe issue plus the files Triage expects the fix to touch. */
export interface SafeIssue extends SonarIssue {
  estimatedFiles: string[];
}

/** An issue a human must look at, with a one-line reason. */
export interface NeedsYouItem {
  issueKey: string;
  rule: string;
  file: string;
  message: string;
  reason: string;
}

export interface TriageResult {
  safe: SafeIssue[];
  needsYou: NeedsYouItem[];
}

/** The six numbered steps of one issue job, in order. */
export const JOB_STEP_NAMES = [
  "claim",
  "branch",
  "fix",
  "test",
  "publish",
  "pull-request",
] as const;

export type JobStepName = (typeof JOB_STEP_NAMES)[number];
export const TOTAL_JOB_STEPS = JOB_STEP_NAMES.length;

export type StepStatus =
  | "pending"
  | "in_progress"
  | "done"
  | "skipped"
  | "failed";

export interface StepRecord {
  name: JobStepName;
  status: StepStatus;
  attempts: number;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
  data?: Record<string, unknown>;
}

export type JobStatus =
  | "queued"
  | "in_progress"
  | "done"
  | "failed"
  | "discarded"
  | "needs_you";

export interface JobState {
  version: 1;
  issueKey: string;
  /** Snapshot of the issue so a resumed job never needs the original queue. */
  issue?: SafeIssue;
  branch: string;
  status: JobStatus;
  /** Number of the next step to run (1..6), or 7 once every step is finished. */
  currentStep: number;
  /** Failed attempts at this job, capped by MAX_ATTEMPTS_PER_ISSUE. */
  attempts: number;
  steps: StepRecord[];
  reason?: string;
  createdAt: string;
  updatedAt: string;
}

export type RunStage =
  | "scout"
  | "triage"
  | "fixer"
  | "gatekeeper"
  | "reporter"
  | "done";

export interface RunState {
  version: 1;
  night: string;
  dryRun: boolean;
  stage: RunStage;
  startedAt: string;
  updatedAt: string;
  queue: SonarIssue[];
  safeIssueKeys: string[];
  needsYou: NeedsYouItem[];
  jobKeys: string[];
  heartbeat?: string;
  /** Honest failure notes from the run (cycle-level errors), shown in the morning report. */
  errors?: string[];
}
