import {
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
import { Git, runCommand } from "../src/integrations/git.js";
import { SonarApiError, type QualityGateResult, type SonarRef } from "../src/integrations/sonar.js";
import type { PullRequest } from "../src/integrations/github.js";
import { createTirionRunner, type TirionRunner, type TirionRunResult } from "../src/crew/fixer.js";
import {
  type GatekeeperGitHub,
  type GatekeeperSonar,
} from "../src/crew/gatekeeper.js";
import type { ScoutSonar } from "../src/crew/scout.js";
import { runCrew } from "../src/crew/run.js";
import { createFileVerdictMemory } from "../src/memory.js";
import { SimulatedCrash } from "../src/state/steps.js";
import { CrewStore } from "../src/state/store.js";
import type { SonarIssue } from "../src/state/types.js";
import { memoryLogger } from "./helpers/memory-logger.js";
import { createFakeRemoteGit } from "./helpers/fake-remote.js";

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "night-crew-flow-"));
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

async function git(args: string[], cwd: string): Promise<string> {
  const result = await runCommand("git", args, { cwd, env: GIT_ENV });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

async function makeOrigin(dir: string): Promise<string> {
  const origin = join(dir, "origin");
  mkdirSync(join(origin, "src"), { recursive: true });
  await git(["init", "-b", "main"], origin);
  writeFileSync(
    join(origin, "src", "app.js"),
    "export function f(x) {\n  return x == null ? 0 : x;\n}\n",
  );
  writeFileSync(join(origin, "src", "app.test.js"), "export const ok = true;\n");
  await git(["add", "."], origin);
  await git(["commit", "-m", "initial"], origin);
  return origin;
}

function makeConfig(
  dir: string,
  origin: string,
  tirionBin: string,
  overrides: Partial<CrewConfig> = {},
): CrewConfig {
  return {
    targetRepoUrl: origin,
    targetBaseBranch: "main",
    targetTestCommand: "true",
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
    targetTestTimeoutMs: 5_000,
    cloneDir: join(dir, "clone"),
    runsDir: join(dir, "runs"),
    ...overrides,
  };
}

function makeIssue(key = "AX-1"): SonarIssue {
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
  };
}

function writeFakeTirion(dir: string): string {
  const scriptPath = join(dir, "fake-tirion.mjs");
  const script = `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
let dir = process.cwd();
let out = null;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "-C") dir = args[i + 1];
  else if (args[i] === "--output-last-message") out = args[i + 1];
}
const app = join(dir, "src/app.js");
writeFileSync(app, readFileSync(app, "utf8").replace("x == null", "x === null"));
const test = join(dir, "src/app.test.js");
writeFileSync(test, readFileSync(test, "utf8") + "// tirion edit\\n");
if (out) writeFileSync(out, "fake tirion ok\\n");
process.exit(0);
`;
  writeFileSync(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}

interface FakeGitHubState {
  current?: PullRequest;
  created: number;
  readyCalls: number;
  closeCalls: number;
  failNextMarkReady: boolean;
}

function makeFakeGitHub(): { github: GatekeeperGitHub; state: FakeGitHubState } {
  const state: FakeGitHubState = {
    created: 0,
    readyCalls: 0,
    closeCalls: 0,
    failNextMarkReady: false,
  };
  const createdPr: PullRequest = {
    number: 7,
    nodeId: "PR_node_7",
    htmlUrl: "https://github.test/o/r/pull/7",
    draft: true,
    state: "open",
    head: "night-crew/ax-1",
    base: "main",
  };
  const github: GatekeeperGitHub = {
    async findOpenPullRequest(head) {
      if (state.current && state.current.head === head && state.current.state === "open") {
        return state.current;
      }
      return undefined;
    },
    async createDraftPullRequest(input) {
      state.created += 1;
      state.current = { ...createdPr, head: input.head, base: input.base, draft: input.draft };
      return state.current;
    },
    async markReadyForReview(pr) {
      state.readyCalls += 1;
      if (state.failNextMarkReady) {
        state.failNextMarkReady = false;
        throw new SimulatedCrash("killed while marking PR ready");
      }
      state.current = { ...pr, draft: false };
      return state.current;
    },
    async closePullRequest(prNumber) {
      state.closeCalls += 1;
      state.current = { ...createdPr, number: prNumber, state: "closed" };
      return state.current;
    },
  };
  return { github, state };
}

const GATE_OK: QualityGateResult = {
  status: "OK",
  conditions: [{ metricKey: "new_bugs", status: "OK", actualValue: "0" }],
};

interface FakeSonarState {
  fetches: number;
  waits: Array<{ ref: SonarRef }>;
  failFetches: Set<number>;
}

function makeFakeSonar(
  issues: SonarIssue[],
  options: { failFetches?: number[] } = {},
): { sonar: ScoutSonar & GatekeeperSonar; state: FakeSonarState } {
  const state: FakeSonarState = {
    fetches: 0,
    waits: [],
    failFetches: new Set(options.failFetches ?? []),
  };
  const sonar: ScoutSonar & GatekeeperSonar = {
    async fetchOpenIssues() {
      state.fetches += 1;
      if (state.failFetches.has(state.fetches)) {
        throw new SonarApiError("fetch failed with HTTP 429", 429);
      }
      return issues;
    },
    async waitForAnalysis(ref) {
      state.waits.push({ ref });
      return GATE_OK;
    },
  };
  return { sonar, state };
}

interface Clock {
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  sleeps: number[];
}

function makeClock(startIso = "2025-01-15T03:00:00Z"): Clock {
  let nowMs = Date.parse(startIso);
  const sleeps: number[] = [];
  return {
    now: () => new Date(nowMs),
    sleep: async (ms: number) => {
      sleeps.push(ms);
      nowMs += ms;
    },
    sleeps,
  };
}

interface Fixture {
  dir: string;
  origin: string;
  config: CrewConfig;
  git: Git;
  remote: { branches: Set<string>; pushed: string[] };
  store: CrewStore;
  logger: ReturnType<typeof memoryLogger>;
  gh: { github: GatekeeperGitHub; state: FakeGitHubState };
  sonar: { sonar: ScoutSonar & GatekeeperSonar; state: FakeSonarState };
  clock: Clock;
  tirion: TirionRunner;
  memoryPath: string;
}

async function makeFixture(
  overrides: Partial<CrewConfig> = {},
  options: { issues?: SonarIssue[]; failFetches?: number[] } = {},
): Promise<Fixture> {
  const dir = tempDir();
  const origin = await makeOrigin(dir);
  const config = makeConfig(dir, origin, writeFakeTirion(dir), overrides);
  const { git, remote } = createFakeRemoteGit(GIT_ENV);
  const store = new CrewStore(config.runsDir);
  const logger = memoryLogger();
  const gh = makeFakeGitHub();
  const sonar = makeFakeSonar(options.issues ?? [makeIssue()], {
    ...(options.failFetches ? { failFetches: options.failFetches } : {}),
  });
  const clock = makeClock();
  const tirion = createTirionRunner({ config });
  return {
    dir,
    origin,
    config,
    git,
    remote,
    store,
    logger,
    gh,
    sonar,
    clock,
    tirion,
    memoryPath: join(config.runsDir, "memory.json"),
  };
}

function crewOptions(
  fx: Fixture,
  overrides: {
    night?: boolean;
    dryRun?: boolean;
    store?: CrewStore;
    logger?: ReturnType<typeof memoryLogger>;
    tirion?: TirionRunner;
    memory?: ReturnType<typeof createFileVerdictMemory>;
    maxRateLimitBackoffs?: number;
    signal?: AbortSignal;
    confirmPush?: (request: { repoUrl: string; branch: string }) => Promise<boolean>;
  } = {},
) {
  return {
    config: fx.config,
    logger: overrides.logger ?? fx.logger,
    store: overrides.store ?? fx.store,
    sonar: fx.sonar.sonar,
    git: fx.git,
    tirion: overrides.tirion ?? fx.tirion,
    github: fx.gh.github,
    memory: overrides.memory ?? createFileVerdictMemory(fx.memoryPath),
    cloneDir: fx.config.cloneDir,
    dryRun: overrides.dryRun ?? false,
    night: overrides.night ?? false,
    webhookUrl: "",
    now: fx.clock.now,
    sleep: fx.clock.sleep,
    confirmPush: overrides.confirmPush ?? (async () => true),
    ...(overrides.maxRateLimitBackoffs !== undefined
      ? { maxRateLimitBackoffs: overrides.maxRateLimitBackoffs }
      : {}),
    ...(overrides.signal ? { signal: overrides.signal } : {}),
  };
}

function logText(logger: ReturnType<typeof memoryLogger>): string {
  return logger.lines.join("\n");
}

describe("runCrew full cycle", () => {
  it("runs Scout → Triage → Fixer → Gatekeeper → Reporter and records a durable verdict", async () => {
    const fx = await makeFixture();
    const result = await runCrew(crewOptions(fx));

    expect(result.cycles).toBe(1);
    expect(result.stopped).toBe(false);
    expect(result.state.stage).toBe("done");
    expect(result.state.heartbeat).toBe("2025-01-15T03:00:00.000Z");
    expect(result.state.jobKeys).toEqual(["AX-1"]);
    expect(result.state.errors ?? []).toEqual([]);

    const job = fx.store.readJob("AX-1");
    expect(job?.status).toBe("done");
    expect(job?.currentStep).toBe(7);
    expect(job?.steps.map((step) => step.status)).toEqual([
      "done",
      "done",
      "done",
      "done",
      "done",
      "done",
    ]);

    expect(fx.remote.pushed).toEqual(["night-crew/ax-1"]);
    expect(fx.gh.state.created).toBe(1);
    expect(fx.gh.state.readyCalls).toBe(1);
    expect(fx.gh.state.current?.draft).toBe(false);
    expect(fx.gh.state.current?.state).toBe("open");
    expect(fx.sonar.state.fetches).toBe(1);
    expect(fx.sonar.state.waits).toEqual([{ ref: { pullRequest: "7" } }]);
    expect(fx.store.readCheckpoint()).toBeUndefined();

    const report = readFileSync(result.reportPath, "utf8");
    expect(report).toContain("# night-crew morning report — 2025-01-15");
    expect(report).toContain("https://github.test/o/r/pull/7");
    expect(report).toContain("Fixed (1)");
    expect(report).toContain("quality gate OK");

    const log = logText(fx.logger);
    expect(log).toContain("[Scout] fetching open issues for proj");
    expect(log).toContain("[Fixer] AX-1: created branch night-crew/ax-1");
    expect(log).toContain("[Gatekeeper] AX-1: pushed branch night-crew/ax-1 to origin");
    expect(log).toContain("[Gatekeeper] AX-1: opened draft PR #7");
    expect(log).toContain("[Gatekeeper] AX-1: tests passed and quality gate OK; marked PR #7 ready for review");
    expect(log).toContain("[Reporter] wrote morning report to");
    expect(log).toContain(
      "[Crew] heartbeat: cycle 1 done at 2025-01-15T03:00:00.000Z; 0 active job(s), 1 tracked",
    );

    const verdict = await createFileVerdictMemory(fx.memoryPath).get("AX-1");
    expect(verdict?.status).toBe("fixed");
    expect(verdict?.night).toBe("2025-01-15");
    expect(verdict?.prUrl).toBe("https://github.test/o/r/pull/7");
  });

  it("starts at most MAX_FIXES_PER_NIGHT issues and skips the rest", async () => {
    const fx = await makeFixture(
      { maxFixesPerNight: 1 },
      { issues: [makeIssue("AX-1"), makeIssue("AX-2")] },
    );
    const result = await runCrew(crewOptions(fx));

    expect(result.state.stage).toBe("done");
    expect(result.state.safeIssueKeys).toEqual(["AX-1", "AX-2"]);
    expect(result.state.jobKeys).toEqual(["AX-1"]);
    expect(fx.store.readJob("AX-1")?.status).toBe("done");
    expect(fx.store.readJob("AX-2")).toBeUndefined();
    expect(fx.remote.pushed).toEqual(["night-crew/ax-1"]);
    expect(logText(fx.logger)).toContain(
      "[Fixer] AX-2: skipped, MAX_FIXES_PER_NIGHT=1 already reached this night",
    );
  });

  it("dry-run commits locally but pushes nothing, opens no PR, waits on no gate and records no verdict", async () => {
    const fx = await makeFixture();
    const result = await runCrew(crewOptions(fx, { dryRun: true }));

    expect(result.state.dryRun).toBe(true);
    expect(result.state.stage).toBe("done");
    const job = fx.store.readJob("AX-1");
    expect(job?.status).toBe("done");
    expect(job?.steps[2]?.data?.commit).toEqual(expect.any(String));

    expect(fx.remote.pushed).toEqual([]);
    expect(fx.gh.state.created).toBe(0);
    expect(fx.gh.state.readyCalls).toBe(0);
    expect(fx.sonar.state.waits).toEqual([]);
    expect(await createFileVerdictMemory(fx.memoryPath).list()).toEqual([]);

    const log = logText(fx.logger);
    expect(log).toContain("dry-run: would push branch night-crew/ax-1 to origin (not pushing)");
    expect(log).toContain("dry-run: would open a draft PR for night-crew/ax-1");
    const report = readFileSync(result.reportPath, "utf8");
    expect(report).toContain("**Dry run:** nothing was pushed");
    expect(report).toContain("would be pushed and a PR would be opened (dry run, not done)");
  });
});

describe("crash and checkpoint resume", () => {
  it("resumes a crash mid-fix from the workflow checkpoint without re-scouting or redoing finished steps", async () => {
    const fx = await makeFixture();
    const realTirion = fx.tirion;
    let crashOnce = true;
    const crashingTirion: TirionRunner = {
      async run(input) {
        if (crashOnce) {
          crashOnce = false;
          throw new SimulatedCrash("killed mid-fix");
        }
        return realTirion.run(input);
      },
    };

    const first = await runCrew(crewOptions(fx, { tirion: crashingTirion }));
    expect(first.cycles).toBe(1);
    expect(first.stopped).toBe(false);
    expect(first.state.stage).toBe("fixer");
    expect(first.state.errors?.[0]).toContain("cycle 1 failed:");
    expect(logText(fx.logger)).toContain("[Crew] cycle 1 failed:");

    const checkpoint = fx.store.readCheckpoint();
    expect(checkpoint).toBeDefined();
    const crashedJob = fx.store.readJob("AX-1");
    expect(crashedJob?.status).toBe("in_progress");
    expect(crashedJob?.currentStep).toBe(3);
    expect(crashedJob?.attempts).toBe(0);
    expect(crashedJob?.steps[0]?.status).toBe("done");
    expect(crashedJob?.steps[1]?.status).toBe("done");
    expect(crashedJob?.steps[2]?.status).toBe("in_progress");
    expect(fx.remote.pushed).toEqual([]);
    expect(fx.gh.state.created).toBe(0);
    expect(fx.sonar.state.fetches).toBe(1);
    expect(fx.sonar.state.waits).toEqual([]);
    const firstReport = readFileSync(first.reportPath, "utf8");
    expect(firstReport).toContain("Run error:");

    // Restart: fresh store, logger and memory pointing at the same runs dir.
    const store2 = new CrewStore(fx.config.runsDir);
    const logger2 = memoryLogger();
    const second = await runCrew(
      crewOptions(fx, {
        store: store2,
        logger: logger2,
        memory: createFileVerdictMemory(fx.memoryPath),
      }),
    );

    expect(second.cycles).toBe(1);
    expect(second.state.stage).toBe("done");
    expect(second.state.night).toBe("2025-01-15");
    const log2 = logText(logger2);
    expect(log2).toContain("[Crew] resuming night 2025-01-15 from stage fixer");
    expect(log2).toContain("[Crew] resuming workflow from checkpoint saved at");
    expect(log2).toContain("(resumed from checkpoint)");
    expect(log2).toContain("[Fixer] picked up again from step 3 of 6 for AX-1");
    expect(log2).not.toContain("[Scout] fetching");

    expect(fx.sonar.state.fetches).toBe(1);
    expect(fx.sonar.state.waits).toEqual([{ ref: { pullRequest: "7" } }]);
    expect(fx.remote.pushed).toEqual(["night-crew/ax-1"]);
    expect(fx.gh.state.created).toBe(1);
    expect(fx.gh.state.current?.draft).toBe(false);

    const resumedJob = store2.readJob("AX-1");
    expect(resumedJob?.status).toBe("done");
    expect(resumedJob?.steps[1]?.attempts).toBe(1);
    expect(resumedJob?.steps[2]?.attempts).toBe(2);
    expect(store2.readCheckpoint()).toBeUndefined();
    expect((await createFileVerdictMemory(fx.memoryPath).get("AX-1"))?.status).toBe("fixed");
    expect(readFileSync(second.reportPath, "utf8")).toContain("https://github.test/o/r/pull/7");
  });

  it("reuses the existing draft PR and does not push again when resuming after a crash before marking ready", async () => {
    const fx = await makeFixture();
    fx.gh.state.failNextMarkReady = true;

    const first = await runCrew(crewOptions(fx));
    expect(first.state.stage).toBe("gatekeeper");
    expect(first.state.errors?.[0]).toContain("killed while marking PR ready");
    expect(fx.store.readCheckpoint()).toBeDefined();
    expect(fx.remote.pushed).toEqual(["night-crew/ax-1"]);
    expect(fx.gh.state.created).toBe(1);
    expect(fx.gh.state.current?.draft).toBe(true);
    expect(fx.sonar.state.waits).toHaveLength(1);
    const crashedJob = fx.store.readJob("AX-1");
    expect(crashedJob?.status).toBe("in_progress");
    expect(crashedJob?.currentStep).toBe(6);
    expect(crashedJob?.steps[5]?.status).toBe("in_progress");
    expect(crashedJob?.steps[4]?.status).toBe("done");

    const store2 = new CrewStore(fx.config.runsDir);
    const logger2 = memoryLogger();
    const second = await runCrew(
      crewOptions(fx, {
        store: store2,
        logger: logger2,
        memory: createFileVerdictMemory(fx.memoryPath),
      }),
    );

    expect(second.state.stage).toBe("done");
    const log2 = logText(logger2);
    expect(log2).toContain("[Crew] resuming workflow from checkpoint saved at");
    expect(log2).toContain("[Gatekeeper] picked up again from step 6 of 6 for AX-1");
    expect(log2).toContain("[Gatekeeper] AX-1: reusing open PR #7 for night-crew/ax-1");
    expect(log2).toContain("marked PR #7 ready for review");

    expect(fx.gh.state.created).toBe(1);
    expect(fx.gh.state.current?.draft).toBe(false);
    expect(fx.remote.pushed).toEqual(["night-crew/ax-1"]);
    expect(fx.sonar.state.waits).toHaveLength(2);
    expect(fx.sonar.state.fetches).toBe(1);
    const job = store2.readJob("AX-1");
    expect(job?.status).toBe("done");
    expect(job?.steps[5]?.attempts).toBe(2);
    expect(store2.readCheckpoint()).toBeUndefined();
    expect((await createFileVerdictMemory(fx.memoryPath).get("AX-1"))?.status).toBe("fixed");
  });
});

describe("night loop", () => {
  it("loops until RUN_HOURS with a heartbeat every cycle and skips issues already fixed", async () => {
    const fx = await makeFixture({ runHours: 1, pollMinutes: 15 });
    const result = await runCrew(crewOptions(fx, { night: true }));

    expect(result.cycles).toBe(5);
    expect(fx.clock.sleeps).toEqual([900_000, 900_000, 900_000, 900_000]);
    expect(result.state.stage).toBe("done");
    expect(result.state.heartbeat).toBe("2025-01-15T04:00:00.000Z");

    const log = logText(fx.logger);
    expect(log).toContain(
      "[Crew] heartbeat: cycle 1 done at 2025-01-15T03:00:00.000Z; 0 active job(s), 1 tracked",
    );
    expect(log).toContain(
      "[Crew] heartbeat: cycle 5 done at 2025-01-15T04:00:00.000Z; 0 active job(s), 1 tracked",
    );
    expect(log.match(/sleeping 15 minute\(s\) until the next cycle/g)).toHaveLength(4);
    expect(
      log.match(/\[Fixer\] AX-1: skipped, already fixed on night 2025-01-15/g),
    ).toHaveLength(4);
    expect(log.match(/\[Crew\] job AX-1 already done; skipping/g)).toHaveLength(4);

    expect(fx.sonar.state.fetches).toBe(5);
    expect(fx.gh.state.created).toBe(1);
    expect(fx.remote.pushed).toEqual(["night-crew/ax-1"]);
    const report = readFileSync(result.reportPath, "utf8");
    expect(report).toContain("Fixed (1)");
    expect(report).toContain("https://github.test/o/r/pull/7");
  });

  it("stops retrying a failing issue after MAX_ATTEMPTS_PER_ISSUE and records the failure", async () => {
    const fx = await makeFixture({
      runHours: 1,
      pollMinutes: 15,
      maxAttemptsPerIssue: 2,
    });
    let tirionCalls = 0;
    const failingTirion: TirionRunner = {
      async run(): Promise<TirionRunResult> {
        tirionCalls += 1;
        return {
          exitCode: 1,
          timedOut: false,
          durationMs: 10,
          status: "failed",
          stdout: "",
          stderr: "boom",
          summary: "",
        };
      },
    };

    const result = await runCrew(
      crewOptions(fx, { night: true, tirion: failingTirion }),
    );

    expect(result.cycles).toBe(5);
    expect(tirionCalls).toBe(2);
    const job = fx.store.readJob("AX-1");
    expect(job?.status).toBe("failed");
    expect(job?.attempts).toBe(2);
    expect(job?.reason).toContain("tirion exited with code 1: boom");
    expect(job?.steps[2]?.attempts).toBe(2);

    const log = logText(fx.logger);
    expect(
      log.match(/step 3 of 6 \(fix\) failed for AX-1: tirion exited with code 1: boom/g),
    ).toHaveLength(2);
    expect(log).toContain("[Fixer] AX-1: skipped, already failed on night 2025-01-15");
    expect(log).toContain("0 active job(s), 1 tracked");

    const verdict = await createFileVerdictMemory(fx.memoryPath).get("AX-1");
    expect(verdict?.status).toBe("failed");
    expect(verdict?.reason).toContain("tirion exited with code 1: boom");

    const report = readFileSync(result.reportPath, "utf8");
    expect(report).toContain("Failed (will not retry past the attempt cap): 1");
    expect(report).toContain("Failed job: **AX-1");
    expect(report).toContain("tirion exited with code 1: boom");
    expect(result.state.stage).toBe("done");
  });

  it("leaves state resumable and stops when SIGTERM/SIGINT aborts the night loop", async () => {
    const fx = await makeFixture({ runHours: 6.5, pollMinutes: 15 });
    const controller = new AbortController();
    const abortingClock: Clock = {
      now: fx.clock.now,
      sleep: async (ms: number) => {
        fx.clock.sleeps.push(ms);
        controller.abort();
      },
      sleeps: fx.clock.sleeps,
    };
    const result = await runCrew({
      ...crewOptions(fx, { night: true, signal: controller.signal }),
      sleep: abortingClock.sleep,
    });

    expect(result.stopped).toBe(true);
    expect(result.cycles).toBe(1);
    expect(result.state.stage).toBe("scout");
    expect(logText(fx.logger)).toContain(
      "[Crew] stop requested; leaving state resumable for the next run",
    );
    expect(readFileSync(result.reportPath, "utf8")).toContain("morning report");
  });
});

describe("HTTP 429 backoff", () => {
  it("backs off 60s on a 429 and retries the cycle successfully", async () => {
    const fx = await makeFixture({}, { failFetches: [1] });
    const result = await runCrewSingle(fx);

    expect(result.cycles).toBe(2);
    expect(fx.clock.sleeps).toEqual([60_000]);
    const log = logText(fx.logger);
    expect(log).toContain("[Scout] fetch failed: fetch failed with HTTP 429");
    expect(log).toContain("[Crew] rate limited (HTTP 429); backing off 60s before retrying");
    expect(result.state.stage).toBe("done");
    expect(result.state.errors?.[0]).toContain("cycle 1 rate limited (HTTP 429); backed off 60s");
    expect(fx.gh.state.created).toBe(1);
    const report = readFileSync(result.reportPath, "utf8");
    expect(report).toContain("Run error:");
    expect(report).toContain("rate limited (HTTP 429)");
  });

  it("gives up after the single-run backoff cap and leaves the run resumable", async () => {
    const fx = await makeFixture({}, { failFetches: [1, 2, 3] });
    const result = await runCrew(crewOptions(fx, { maxRateLimitBackoffs: 1 }));

    expect(result.cycles).toBe(2);
    expect(fx.clock.sleeps).toEqual([60_000]);
    expect(result.state.stage).toBe("scout");
    expect(result.state.errors?.join("\n")).toContain(
      "cycle 2 rate limited (HTTP 429); gave up after 1 backoff(s)",
    );
    const log = logText(fx.logger);
    expect(log).toContain("[Crew] rate limited (HTTP 429); giving up after 1 backoff(s)");
    expect(readFileSync(result.reportPath, "utf8")).toContain("gave up after 1 backoff(s)");
  });
});

async function runCrewSingle(fx: Fixture) {
  return runCrew(crewOptions(fx));
}
