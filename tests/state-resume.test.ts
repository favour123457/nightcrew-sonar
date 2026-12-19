import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import {
  beginStep,
  branchNameForIssue,
  completeStep,
  createJob,
  failStep,
  firstIncompleteStep,
  runJob,
  SimulatedCrash,
  skipStep,
  STEP_ROLES,
  type JobRunnerOptions,
  type StepHandler,
} from "../src/state/steps.js";
import {
  createRunState,
  CrewLockedError,
  CrewStore,
  readJsonFile,
  StateFileError,
  writeJsonAtomic,
} from "../src/state/store.js";
import type { JobState, JobStepName } from "../src/state/types.js";

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "night-crew-state-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("atomic JSON persistence", () => {
  it("writes formatted JSON and leaves no temp files behind", () => {
    const dir = tempDir();
    const path = join(dir, "nested", "state.json");
    writeJsonAtomic(path, { hello: "world" });
    expect(readJsonFile<{ hello: string }>(path)).toEqual({ hello: "world" });
    expect(readFileSync(path, "utf8")).toBe('{\n  "hello": "world"\n}\n');
    expect(readdirSync(join(dir, "nested"))).toEqual(["state.json"]);
  });

  it("leaves the previous file intact when serialization fails", () => {
    const dir = tempDir();
    const path = join(dir, "state.json");
    writeJsonAtomic(path, { version: 1 });
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => writeJsonAtomic(path, circular)).toThrow();
    expect(readJsonFile<{ version: number }>(path)).toEqual({ version: 1 });
    expect(readdirSync(dir)).toEqual(["state.json"]);
  });

  it("returns undefined for a missing file and throws StateFileError for corrupt JSON", () => {
    const dir = tempDir();
    expect(readJsonFile(join(dir, "missing.json"))).toBeUndefined();
    const corrupt = join(dir, "corrupt.json");
    writeFileSync(corrupt, "{ not json");
    expect(() => readJsonFile(corrupt)).toThrow(StateFileError);
  });
});

describe("CrewStore", () => {
  it("round-trips run state and jobs and lists them in order", () => {
    const dir = tempDir();
    const store = new CrewStore(join(dir, "runs"));
    expect(store.readState()).toBeUndefined();
    const state = createRunState({
      night: "2026-12-19",
      dryRun: false,
      now: new Date("2026-12-19T03:00:00.000Z"),
    });
    store.writeState(state);
    expect(store.readState()).toEqual(state);

    const jobA = createJob("AX-1", new Date("2026-12-19T03:00:00.000Z"));
    const jobB = createJob("AX-2", new Date("2026-12-19T03:00:01.000Z"));
    store.writeJob(jobB);
    store.writeJob(jobA);
    expect(store.readJob("AX-1")).toEqual(jobA);
    expect(store.listJobs().map((job) => job.issueKey)).toEqual(["AX-1", "AX-2"]);
    expect(store.listJobs()).toHaveLength(2);
  });

  it("sanitizes issue keys for job file names", () => {
    const dir = tempDir();
    const store = new CrewStore(join(dir, "runs"));
    expect(store.jobPath("AX/1:weird key")).toBe(
      join(store.jobsDir, "AX_1_weird_key.json"),
    );
    expect(store.jobPath("///")).toBe(join(store.jobsDir, "issue.json"));
    expect(store.listJobs()).toEqual([]);
  });
});

describe("CrewStore lock", () => {
  it("blocks a second writer while the first is alive and releases cleanly", () => {
    const dir = tempDir();
    const store = new CrewStore(join(dir, "runs"), {
      isProcessAlive: () => true,
    });
    const lock = store.acquireLock({ pid: 4242, startedAt: "2026-12-19T03:00:00.000Z" });
    expect(lock.staleRemoved).toBe(false);
    expect(() => store.acquireLock({ pid: 4343 })).toThrow(CrewLockedError);
    try {
      store.acquireLock({ pid: 4343 });
    } catch (error) {
      expect((error as CrewLockedError).pid).toBe(4242);
      expect((error as CrewLockedError).message).toContain("pid 4242");
    }
    lock.release();
    const second = store.acquireLock({ pid: 4343 });
    expect(second.info.pid).toBe(4343);
    second.release();
  });

  it("replaces a stale lock left by a dead process", () => {
    const dir = tempDir();
    const store = new CrewStore(join(dir, "runs"), {
      isProcessAlive: () => false,
    });
    writeJsonAtomic(store.lockPath, {
      pid: 999999,
      startedAt: "2026-12-19T02:00:00.000Z",
      token: "old-token",
    });
    const lock = store.acquireLock({ pid: 5151 });
    expect(lock.staleRemoved).toBe(true);
    expect(lock.info.pid).toBe(5151);
    lock.release();
  });

  it("treats a corrupt lock file as stale and ignores a stale release", () => {
    const dir = tempDir();
    const store = new CrewStore(join(dir, "runs"), {
      isProcessAlive: () => false,
    });
    mkdirSync(join(dir, "runs"), { recursive: true });
    writeFileSync(store.lockPath, "not json");
    const first = store.acquireLock({ pid: 100 });
    expect(first.staleRemoved).toBe(true);

    // Another writer replaced the lock; the old handle must not remove it.
    const current = readJsonFile<{ token: string }>(store.lockPath);
    writeJsonAtomic(store.lockPath, {
      pid: 200,
      startedAt: "2026-12-19T03:00:00.000Z",
      token: "new-token",
    });
    first.release();
    expect(readJsonFile<{ token: string }>(store.lockPath)?.token).toBe(
      "new-token",
    );
    expect(current?.token).toBeDefined();
  });
});

describe("numbered job steps", () => {
  it("creates a job with six numbered steps and a safe branch name", () => {
    const job = createJob("AX/1 weird", new Date("2026-12-19T03:00:00.000Z"));
    expect(job.steps.map((step) => step.name)).toEqual([
      "claim",
      "branch",
      "fix",
      "test",
      "publish",
      "pull-request",
    ]);
    expect(job.branch).toBe("night-crew/ax-1-weird");
    expect(branchNameForIssue("!!!")).toBe("night-crew/issue");
    expect(job.currentStep).toBe(1);
    expect(job.status).toBe("queued");
  });

  it("advances through done and skipped steps and records failures", () => {
    const job = createJob("AX-1", new Date("2026-12-19T03:00:00.000Z"));
    const now = new Date("2026-12-19T03:01:00.000Z");
    beginStep(job, 1, now);
    expect(job.status).toBe("in_progress");
    expect(job.steps[0]?.status).toBe("in_progress");
    expect(job.steps[0]?.attempts).toBe(1);
    completeStep(job, 1, { claimed: true }, now);
    expect(job.steps[0]?.status).toBe("done");
    expect(job.steps[0]?.data).toEqual({ claimed: true });
    expect(firstIncompleteStep(job)?.number).toBe(2);

    skipStep(job, 2, "no branch needed", now);
    expect(job.steps[1]?.status).toBe("skipped");
    expect(job.steps[1]?.data).toEqual({ reason: "no branch needed" });
    expect(firstIncompleteStep(job)?.number).toBe(3);

    beginStep(job, 3, now);
    failStep(job, 3, "tirion failed", now);
    expect(job.status).toBe("failed");
    expect(job.attempts).toBe(1);
    expect(job.reason).toBe("tirion failed");
    expect(job.currentStep).toBe(3);
    expect(job.steps[2]?.status).toBe("failed");

    // Retrying the failed step clears the error and records a second attempt.
    beginStep(job, 3, now);
    expect(job.steps[2]?.status).toBe("in_progress");
    expect(job.steps[2]?.attempts).toBe(2);
    expect(job.steps[2]?.error).toBeUndefined();
  });

  it("marks a job done once every step is finished", () => {
    const job = createJob("AX-1", new Date("2026-12-19T03:00:00.000Z"));
    for (let stepNumber = 1; stepNumber <= 6; stepNumber += 1) {
      beginStep(job, stepNumber);
      completeStep(job, stepNumber);
    }
    expect(job.status).toBe("done");
    expect(job.currentStep).toBe(7);
    expect(firstIncompleteStep(job)).toBeUndefined();
  });

  it("maps every step to a named role", () => {
    expect(STEP_ROLES).toEqual({
      claim: "Crew",
      branch: "Fixer",
      fix: "Fixer",
      test: "Gatekeeper",
      publish: "Gatekeeper",
      "pull-request": "Gatekeeper",
    });
  });
});

interface FakeWorld {
  calls: string[];
  branches: Map<string, { createdCount: number; createCalls: number }>;
  prs: Map<string, { url: string; createdCount: number; createCalls: number }>;
  crashAt?: { step: JobStepName; crashed: boolean };
}

function fakeWorld(crashAt?: { step: JobStepName }): FakeWorld {
  return {
    calls: [],
    branches: new Map(),
    prs: new Map(),
    ...(crashAt ? { crashAt: { step: crashAt.step, crashed: false } } : {}),
  };
}

function crashNow(world: FakeWorld, step: JobStepName): void {
  if (world.crashAt && world.crashAt.step === step && !world.crashAt.crashed) {
    world.crashAt.crashed = true;
    throw new SimulatedCrash(`killed during ${step}`);
  }
}

function makeHandlers(world: FakeWorld): Partial<Record<JobStepName, StepHandler>> {
  return {
    claim: (ctx) => {
      world.calls.push("claim");
      return { claimedBy: "night-crew", issueKey: ctx.job.issueKey };
    },
    branch: (ctx) => {
      world.calls.push("branch");
      const existing = world.branches.get(ctx.job.branch);
      if (existing) {
        existing.createCalls += 1;
      } else {
        world.branches.set(ctx.job.branch, { createdCount: 1, createCalls: 1 });
      }
      crashNow(world, "branch");
      return { branch: ctx.job.branch };
    },
    fix: () => {
      world.calls.push("fix");
      return { fixCommit: "abc123" };
    },
    test: () => {
      world.calls.push("test");
      crashNow(world, "test");
      return { testsPassed: true };
    },
    publish: () => {
      world.calls.push("publish");
      return { pushed: true, gateStatus: "OK" };
    },
    "pull-request": (ctx) => {
      world.calls.push("pull-request");
      const existing = world.prs.get(ctx.job.branch);
      if (existing) {
        existing.createCalls += 1;
        crashNow(world, "pull-request");
        return { prUrl: existing.url, prNumber: 1 };
      }
      const created = {
        url: "https://github.test/pull/1",
        createdCount: 1,
        createCalls: 1,
      };
      world.prs.set(ctx.job.branch, created);
      crashNow(world, "pull-request");
      return { prUrl: created.url, prNumber: 1 };
    },
  };
}

function runnerOptions(
  dir: string,
  world: FakeWorld,
  overrides: Partial<JobRunnerOptions> = {},
): JobRunnerOptions {
  const store = new CrewStore(join(dir, "runs"));
  const logger = createLogger({ path: join(dir, "runs", "night-shift.log") });
  return {
    store,
    logger,
    handlers: makeHandlers(world),
    now: () => new Date("2026-12-19T03:00:00.000Z"),
    ...overrides,
  };
}

describe("runJob crash safety and resume", () => {
  it("runs all six numbered steps in order and logs each with its role", async () => {
    const dir = tempDir();
    const world = fakeWorld();
    const options = runnerOptions(dir, world);

    const result = await runJob(options, "AX-1");

    expect(result.skipped).toBe(false);
    expect(result.resumedFromStep).toBeUndefined();
    expect(result.job.status).toBe("done");
    expect(result.job.currentStep).toBe(7);
    expect(result.job.steps.every((step) => step.status === "done")).toBe(true);
    expect(world.calls).toEqual([
      "claim",
      "branch",
      "fix",
      "test",
      "publish",
      "pull-request",
    ]);

    const log = readFileSync(join(dir, "runs", "night-shift.log"), "utf8");
    expect(log).toContain("[Crew] step 1 of 6 (claim) started for AX-1");
    expect(log).toContain("[Fixer] step 2 of 6 (branch) done for AX-1");
    expect(log).toContain("[Fixer] step 3 of 6 (fix) done for AX-1");
    expect(log).toContain("[Gatekeeper] step 4 of 6 (test) done for AX-1");
    expect(log).toContain("[Gatekeeper] step 5 of 6 (publish) done for AX-1");
    expect(log).toContain("[Gatekeeper] step 6 of 6 (pull-request) done for AX-1");
    expect(log).not.toContain("picked up again");
  });

  it("resumes at the interrupted step without redoing finished steps", async () => {
    const dir = tempDir();
    const world = fakeWorld({ step: "test" });
    const options = runnerOptions(dir, world);

    await expect(runJob(options, "AX-1")).rejects.toBeInstanceOf(SimulatedCrash);

    const crashed = new CrewStore(join(dir, "runs")).readJob("AX-1");
    expect(crashed?.status).toBe("in_progress");
    expect(crashed?.currentStep).toBe(4);
    expect(crashed?.steps.map((step) => step.status)).toEqual([
      "done",
      "done",
      "done",
      "in_progress",
      "pending",
      "pending",
    ]);
    expect(crashed?.steps[3]?.attempts).toBe(1);

    // Simulate the process stopping and a fresh process picking the job up.
    const logger = createLogger({ path: join(dir, "runs", "night-shift.log") });
    logger.stop("Crew", "SIGTERM");

    const resumed = runnerOptions(dir, world);
    const result = await runJob(resumed, "AX-1");

    expect(result.skipped).toBe(false);
    expect(result.resumedFromStep).toBe(4);
    expect(result.job.status).toBe("done");
    expect(result.job.steps[3]?.attempts).toBe(2);
    // Steps 1-3 ran once; the interrupted step ran twice; 5-6 ran once.
    expect(world.calls).toEqual([
      "claim",
      "branch",
      "fix",
      "test",
      "test",
      "publish",
      "pull-request",
    ]);
    expect(world.branches.size).toBe(1);
    expect(world.prs.size).toBe(1);

    const log = readFileSync(join(dir, "runs", "night-shift.log"), "utf8");
    expect(log).toMatch(/process stopped \(SIGTERM\)/);
    expect(log).toContain("[Gatekeeper] picked up again from step 4 of 6 for AX-1");
    expect(log.match(/step 1 of 6 \(claim\) started for AX-1/g)).toHaveLength(1);
    expect(log.match(/step 4 of 6 \(test\) started for AX-1/g)).toHaveLength(2);
  });

  it("does not create a duplicate branch when killed right after creating it", async () => {
    const dir = tempDir();
    const world = fakeWorld({ step: "branch" });
    const options = runnerOptions(dir, world);

    await expect(runJob(options, "AX-1")).rejects.toBeInstanceOf(SimulatedCrash);
    const afterCrash = new CrewStore(join(dir, "runs")).readJob("AX-1");
    expect(afterCrash?.steps[1]?.status).toBe("in_progress");

    const result = await runJob(runnerOptions(dir, world), "AX-1");
    expect(result.resumedFromStep).toBe(2);
    expect(result.job.status).toBe("done");
    expect(world.branches.size).toBe(1);
    const branch = world.branches.get("night-crew/ax-1");
    expect(branch?.createdCount).toBe(1);
    expect(branch?.createCalls).toBe(2);
  });

  it("does not open a duplicate PR when killed right after opening it", async () => {
    const dir = tempDir();
    const world = fakeWorld({ step: "pull-request" });
    const options = runnerOptions(dir, world);

    await expect(runJob(options, "AX-1")).rejects.toBeInstanceOf(SimulatedCrash);
    const afterCrash = new CrewStore(join(dir, "runs")).readJob("AX-1");
    expect(afterCrash?.steps[5]?.status).toBe("in_progress");
    expect(afterCrash?.steps[5]?.data?.prUrl).toBeUndefined();

    const result = await runJob(runnerOptions(dir, world), "AX-1");
    expect(result.resumedFromStep).toBe(6);
    expect(result.job.status).toBe("done");
    expect(world.prs.size).toBe(1);
    const pr = world.prs.get("night-crew/ax-1");
    expect(pr?.createdCount).toBe(1);
    expect(pr?.createCalls).toBe(2);
    expect(result.job.steps[5]?.data?.prUrl).toBe("https://github.test/pull/1");
  });

  it("skips a finished job instead of redoing it", async () => {
    const dir = tempDir();
    const world = fakeWorld();
    await runJob(runnerOptions(dir, world), "AX-1");
    const callsAfterFirstRun = [...world.calls];

    const second = await runJob(runnerOptions(dir, world), "AX-1");
    expect(second.skipped).toBe(true);
    expect(second.job.status).toBe("done");
    expect(world.calls).toEqual(callsAfterFirstRun);
    const log = readFileSync(join(dir, "runs", "night-shift.log"), "utf8");
    expect(log).toContain("job AX-1 already done; skipping");
  });

  it("caps failed attempts per issue and leaves the job for a human", async () => {
    const dir = tempDir();
    const calls: string[] = [];
    const failing: Partial<Record<JobStepName, StepHandler>> = {
      claim: () => {
        calls.push("claim");
        return {};
      },
      branch: () => {
        calls.push("branch");
        throw new Error("git clone failed");
      },
    };

    const run = () =>
      runJob(
        runnerOptions(dir, fakeWorld(), {
          handlers: failing,
          maxAttempts: 2,
        }),
        "AX-1",
      );

    await expect(run()).rejects.toThrow("git clone failed");
    await expect(run()).rejects.toThrow("git clone failed");
    const skipped = await run();
    expect(skipped.skipped).toBe(true);
    expect(skipped.job.status).toBe("failed");
    expect(skipped.job.attempts).toBe(2);
    expect(calls).toEqual(["claim", "branch", "branch"]);

    const log = readFileSync(join(dir, "runs", "night-shift.log"), "utf8");
    expect(log).toContain(
      "[Fixer] step 2 of 6 (branch) failed for AX-1: git clone failed",
    );
    expect(log).toContain(
      "[Fixer] job AX-1 failed after 2 attempt(s); not retrying: git clone failed",
    );
  });

  it("refuses to run when a step has no handler", async () => {
    const dir = tempDir();
    const options = runnerOptions(dir, fakeWorld(), { handlers: {} });
    await expect(runJob(options, "AX-1")).rejects.toThrow(
      "No handler registered for step 1 (claim) of job AX-1",
    );
  });

  it("keeps a persisted job untouched when a crash happens before any step finishes", async () => {
    const dir = tempDir();
    const world = fakeWorld({ step: "claim" });
    const crashing: Partial<Record<JobStepName, StepHandler>> = {
      ...makeHandlers(world),
      claim: () => {
        world.calls.push("claim");
        throw new SimulatedCrash("killed during claim");
      },
    };
    await expect(
      runJob(runnerOptions(dir, world, { handlers: crashing }), "AX-1"),
    ).rejects.toBeInstanceOf(SimulatedCrash);
    const job: JobState | undefined = new CrewStore(join(dir, "runs")).readJob("AX-1");
    expect(job?.status).toBe("in_progress");
    expect(job?.currentStep).toBe(1);
    expect(job?.steps[0]?.status).toBe("in_progress");
  });
});
