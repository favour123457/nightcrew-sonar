import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { JobState, RunState } from "./types.js";

export class StateFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StateFileError";
  }
}

export class CrewLockedError extends Error {
  readonly pid: number;

  constructor(pid: number, startedAt?: string) {
    super(
      `night-crew is already running (pid ${pid}${startedAt ? `, started ${startedAt}` : ""})`,
    );
    this.name = "CrewLockedError";
    this.pid = pid;
  }
}

/**
 * Write JSON atomically: serialize first (so a bad value never touches disk),
 * write a temp file with an fsync flush, then rename over the target. A crash
 * mid-write leaves the previous file intact.
 */
export function writeJsonAtomic(filePath: string, value: unknown): void {
  const payload = `${JSON.stringify(value, null, 2)}\n`;
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmpPath, payload, { encoding: "utf8", flush: true });
    renameSync(tmpPath, filePath);
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
}

/** Read a JSON state file; undefined when the file does not exist yet. */
export function readJsonFile<T>(filePath: string): T | undefined {
  if (!existsSync(filePath)) return undefined;
  const text = readFileSync(filePath, "utf8");
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    throw new StateFileError(
      `State file ${filePath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function safeFileName(key: string): string {
  const cleaned = key
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^_+/, "")
    .replace(/_+$/, "");
  return cleaned.length > 0 ? cleaned : "issue";
}

export function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface LockInfo {
  pid: number;
  startedAt: string;
  token: string;
}

export interface LockOptions {
  pid?: number;
  startedAt?: string;
  isProcessAlive?: (pid: number) => boolean;
}

export interface LockHandle {
  info: LockInfo;
  staleRemoved: boolean;
  release(): void;
}

export interface CrewStoreOptions {
  isProcessAlive?: (pid: number) => boolean;
}

/** A saved Omega workflow checkpoint plus when it was written. */
export interface CheckpointEntry {
  savedAt: string;
  checkpoint: unknown;
}

export interface CreateRunStateOptions {
  night: string;
  dryRun: boolean;
  now?: Date;
}

export function createRunState(options: CreateRunStateOptions): RunState {
  const timestamp = (options.now ?? new Date()).toISOString();
  return {
    version: 1,
    night: options.night,
    dryRun: options.dryRun,
    stage: "scout",
    startedAt: timestamp,
    updatedAt: timestamp,
    queue: [],
    safeIssueKeys: [],
    needsYou: [],
    jobKeys: [],
  };
}

/**
 * Disk-backed crew state under `runsDir`:
 *   state.json       run-level state (queue, triage, stage)
 *   jobs/<key>.json  one numbered-step job per issue
 *   crew.lock        single-writer lock with stale-lock recovery
 */
export class CrewStore {
  readonly runsDir: string;
  private readonly isProcessAlive: (pid: number) => boolean;

  constructor(runsDir: string, options: CrewStoreOptions = {}) {
    this.runsDir = runsDir;
    this.isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive;
  }

  get statePath(): string {
    return join(this.runsDir, "state.json");
  }

  get checkpointPath(): string {
    return join(this.runsDir, "checkpoint.json");
  }

  get lockPath(): string {
    return join(this.runsDir, "crew.lock");
  }

  get jobsDir(): string {
    return join(this.runsDir, "jobs");
  }

  jobPath(issueKey: string): string {
    return join(this.jobsDir, `${safeFileName(issueKey)}.json`);
  }

  readState(): RunState | undefined {
    return readJsonFile<RunState>(this.statePath);
  }

  writeState(state: RunState): void {
    writeJsonAtomic(this.statePath, state);
  }

  readCheckpoint(): CheckpointEntry | undefined {
    return readJsonFile<CheckpointEntry>(this.checkpointPath);
  }

  writeCheckpoint(entry: CheckpointEntry): void {
    writeJsonAtomic(this.checkpointPath, entry);
  }

  clearCheckpoint(): void {
    rmSync(this.checkpointPath, { force: true });
  }

  readJob(issueKey: string): JobState | undefined {
    return readJsonFile<JobState>(this.jobPath(issueKey));
  }

  writeJob(job: JobState): void {
    writeJsonAtomic(this.jobPath(job.issueKey), job);
  }

  listJobs(): JobState[] {
    if (!existsSync(this.jobsDir)) return [];
    const files = readdirSync(this.jobsDir)
      .filter((file) => file.endsWith(".json"))
      .sort();
    const jobs: JobState[] = [];
    for (const file of files) {
      const job = readJsonFile<JobState>(join(this.jobsDir, file));
      if (job) jobs.push(job);
    }
    return jobs;
  }

  acquireLock(options: LockOptions = {}): LockHandle {
    mkdirSync(this.runsDir, { recursive: true });
    const isAlive = options.isProcessAlive ?? this.isProcessAlive;
    let staleRemoved = false;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const info: LockInfo = {
        pid: options.pid ?? process.pid,
        startedAt: options.startedAt ?? new Date().toISOString(),
        token: randomBytes(8).toString("hex"),
      };
      try {
        writeFileSync(this.lockPath, `${JSON.stringify(info, null, 2)}\n`, {
          encoding: "utf8",
          flag: "wx",
          flush: true,
        });
        return {
          info,
          staleRemoved,
          release: () => this.releaseLock(info.token),
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }

      const existing = this.readLockInfo();
      if (existing && isAlive(existing.pid)) {
        throw new CrewLockedError(existing.pid, existing.startedAt);
      }
      // Missing, corrupt or dead-pid lock: it is stale, so clear it and retry.
      rmSync(this.lockPath, { force: true });
      staleRemoved = true;
    }
    throw new CrewLockedError(options.pid ?? process.pid);
  }

  private readLockInfo(): LockInfo | undefined {
    try {
      return readJsonFile<LockInfo>(this.lockPath);
    } catch (error) {
      if (error instanceof StateFileError) return undefined;
      throw error;
    }
  }

  private releaseLock(token: string): void {
    const existing = this.readLockInfo();
    if (existing?.token === token) {
      rmSync(this.lockPath, { force: true });
    }
  }
}
