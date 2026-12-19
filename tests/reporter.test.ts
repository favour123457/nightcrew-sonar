import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildDiscordMessage,
  buildMorningReport,
  extractStopResumeEvents,
  jobReportInfo,
  writeAndSendMorningReport,
} from "../src/crew/reporter.js";
import {
  DISCORD_CONTENT_LIMIT,
  postDiscordWebhook,
  truncateDiscordContent,
} from "../src/integrations/discord.js";
import { createFileVerdictMemory, createInMemoryVerdictMemory } from "../src/memory.js";
import {
  JOB_STEP_NAMES,
  type JobState,
  type RunState,
  type SafeIssue,
} from "../src/state/types.js";
import { createRunState } from "../src/state/store.js";
import { memoryLogger } from "./helpers/memory-logger.js";

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "night-crew-report-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const ISSUE: SafeIssue = {
  key: "AX-1",
  rule: "S2259",
  type: "BUG",
  severity: "MAJOR",
  project: "proj",
  file: "src/app.js",
  line: 2,
  message: "Fix this null check",
  flows: [],
  estimatedFiles: ["src/app.js"],
};

function makeState(overrides: Partial<RunState> = {}): RunState {
  const state = createRunState({
    night: "2025-01-15",
    dryRun: false,
    now: new Date("2025-01-15T03:00:00Z"),
  });
  state.queue = [ISSUE];
  state.safeIssueKeys = ["AX-1"];
  return { ...state, ...overrides };
}

function makeJob(overrides: Partial<JobState> = {}): JobState {
  const now = "2025-01-15T03:05:00.000Z";
  return {
    version: 1,
    issueKey: "AX-1",
    issue: ISSUE,
    branch: "night-crew/ax-1",
    status: "done",
    currentStep: 7,
    attempts: 0,
    steps: JOB_STEP_NAMES.map((name) => ({ name, status: "done", attempts: 1 })),
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function withStepData(
  job: JobState,
  stepName: string,
  data: Record<string, unknown>,
): JobState {
  return {
    ...job,
    steps: job.steps.map((step) =>
      step.name === stepName ? { ...step, data } : step,
    ),
  };
}

function fixedJob(): JobState {
  let job = makeJob();
  job = withStepData(job, "fix", {
    branch: "night-crew/ax-1",
    files: ["src/app.js"],
    commit: "abc1234",
    summary: "tightened the null check",
  });
  job = withStepData(job, "test", { passed: true, exitCode: 0 });
  job = withStepData(job, "pull-request", {
    prNumber: 7,
    prUrl: "https://github.test/o/r/pull/7",
    gateStatus: "OK",
    ready: true,
  });
  return job;
}

describe("buildMorningReport", () => {
  it("includes issues found, fixed PR links, gate status, stop/resume events and needs-you", () => {
    const fixed = fixedJob();
    const discarded = makeJob({
      issueKey: "AX-2",
      issue: { ...ISSUE, key: "AX-2", rule: "S1234", file: "src/other.js" },
      branch: "night-crew/ax-2",
      status: "discarded",
      reason: "quality gate ERROR on PR #8: new_coverage 42.0LT80",
    });
    const failed = makeJob({
      issueKey: "AX-3",
      issue: { ...ISSUE, key: "AX-3", rule: "S9999", file: "src/bad.js" },
      branch: "night-crew/ax-3",
      status: "failed",
      attempts: 3,
      reason: "tirion exited 1",
      steps: JOB_STEP_NAMES.map((name) =>
        name === "fix"
          ? { name, status: "failed" as const, attempts: 3, error: "tirion exited 1" }
          : name === "claim" || name === "branch"
            ? { name, status: "done" as const, attempts: 1 }
            : { name, status: "pending" as const, attempts: 0 },
      ),
    });
    const state = makeState({
      queue: [
        ISSUE,
        { ...ISSUE, key: "AX-2", rule: "S1234", file: "src/other.js" },
        { ...ISSUE, key: "AX-3", rule: "S9999", file: "src/bad.js" },
        { ...ISSUE, key: "AX-4", rule: "S8888", file: "package-lock.json", severity: "CRITICAL" },
      ],
      safeIssueKeys: ["AX-1", "AX-2", "AX-3"],
      needsYou: [
        {
          issueKey: "AX-4",
          rule: "S8888",
          file: "package-lock.json",
          message: "lockfile issue",
          reason: "touches dependency/config file package-lock.json",
        },
      ],
      errors: ["2025-01-15T03:10:00.000Z cycle 2 failed: fetch timeout"],
    });
    const markdown = buildMorningReport({
      state,
      jobs: [fixed, discarded, failed],
      logLines: [
        "03:12:07 [Gatekeeper] step 5 of 6 (publish) started for AX-1",
        "03:12:30 [Crew] process stopped (SIGKILL)",
        "03:13:01 [Fixer] picked up again from step 4 of 6 for AX-1",
      ],
      now: new Date("2025-01-15T09:00:00Z"),
    });

    expect(markdown).toContain("# night-crew morning report — 2025-01-15");
    expect(markdown).toContain("Issues found: 4");
    expect(markdown).toContain("Safe for the crew: 3");
    expect(markdown).toContain("Fixed: 1");
    expect(markdown).toContain("Rejected/discarded: 1");
    expect(markdown).toContain("Failed (will not retry past the attempt cap): 1");
    expect(markdown).toContain("`AX-1`");
    expect(markdown).toContain("https://github.test/o/r/pull/7");
    expect(markdown).toContain("quality gate OK");
    expect(markdown).toContain("quality gate ERROR on PR #8: new_coverage 42.0LT80");
    expect(markdown).toContain("process stopped (SIGKILL)");
    expect(markdown).toContain("picked up again from step 4 of 6 for AX-1");
    expect(markdown).toContain("## Needs you (3)");
    expect(markdown).toContain("Triage: `AX-4`");
    expect(markdown).toContain("touches dependency/config file package-lock.json");
    expect(markdown).toContain("Failed job: **AX-3");
    expect(markdown).toContain("tirion exited 1");
    expect(markdown).toContain("Run error: 2025-01-15T03:10:00.000Z cycle 2 failed: fetch timeout");
  });

  it("is honest when nothing ran and marks dry runs", () => {
    const state = makeState({ dryRun: true, queue: [], safeIssueKeys: [] });
    const markdown = buildMorningReport({
      state,
      jobs: [],
      logLines: [],
      now: new Date("2025-01-15T09:00:00Z"),
    });
    expect(markdown).toContain("**Dry run:** nothing was pushed");
    expect(markdown).toContain("No open issues were returned by SonarQube.");
    expect(markdown).toContain("No issue was fixed this run.");
    expect(markdown).toContain("No stop/resume events were recorded.");
    expect(markdown).toContain("Nothing needs a human right now.");
    expect(markdown).toContain("No failures or anomalies recorded.");
  });

  it("describes a dry-run fixed job without claiming a PR exists", () => {
    let job = makeJob();
    job = withStepData(job, "fix", {
      files: ["src/app.js"],
      commit: "abc1234",
      summary: "fix",
    });
    job = withStepData(job, "pull-request", { dryRun: true, opened: false });
    const state = makeState({ dryRun: true });
    const markdown = buildMorningReport({
      state,
      jobs: [job],
      logLines: [],
      now: new Date("2025-01-15T09:00:00Z"),
    });
    expect(markdown).toContain("would be pushed and a PR would be opened (dry run, not done)");
    expect(markdown).not.toContain("https://github.test");
  });

  it("redacts secrets from the report", () => {
    const state = makeState({
      errors: [
        "2025-01-15T03:10:00.000Z cycle failed: Authorization Bearer super-secret-token-value rejected for https://user:pass@example.test/x",
      ],
    });
    const markdown = buildMorningReport({
      state,
      jobs: [],
      logLines: ["03:12:30 [Crew] process stopped (token=sonar-secret-123)"],
      secrets: ["sonar-secret-123", "super-secret-token-value"],
      now: new Date("2025-01-15T09:00:00Z"),
    });
    expect(markdown).not.toContain("sonar-secret-123");
    expect(markdown).not.toContain("super-secret-token-value");
    expect(markdown).toContain("[REDACTED]");
  });

  it("reads stop/resume events from a log file", () => {
    const dir = tempDir();
    const logPath = join(dir, "night-shift.log");
    const state = makeState();
    const markdown = buildMorningReport({
      state,
      jobs: [],
      logPath,
      now: new Date("2025-01-15T09:00:00Z"),
    });
    expect(markdown).toContain("No stop/resume events were recorded.");

    writeFileSync(
      logPath,
      "03:12:30 [Crew] process stopped (SIGTERM)\n03:13:00 [Crew] resuming night 2025-01-15 from stage fixer\n",
    );
    const withLog = buildMorningReport({
      state,
      jobs: [],
      logPath,
      now: new Date("2025-01-15T09:00:00Z"),
    });
    expect(withLog).toContain("process stopped (SIGTERM)");
    expect(withLog).toContain("resuming night 2025-01-15 from stage fixer");
  });
});

describe("extractStopResumeEvents", () => {
  it("keeps only stop, resume and checkpoint lines", () => {
    const events = extractStopResumeEvents([
      "01:00 [Scout] fetched 3 issues",
      "02:00 [Crew] process stopped (SIGINT)",
      "02:01 [Crew] picked up again from step 4 of 6 for AX-1",
      "02:02 [Crew] resuming workflow from checkpoint saved at 2025-01-15T02:00:00.000Z",
      "02:03 [Crew] resuming night 2025-01-15 from stage fixer",
      "02:04 [Fixer] step 4 of 6 done",
    ]);
    expect(events).toHaveLength(4);
    expect(events[0]).toContain("process stopped (SIGINT)");
  });
});

describe("jobReportInfo", () => {
  it("pulls PR, gate, commit and test data out of step records", () => {
    const info = jobReportInfo(fixedJob());
    expect(info.prNumber).toBe(7);
    expect(info.prUrl).toBe("https://github.test/o/r/pull/7");
    expect(info.gateStatus).toBe("OK");
    expect(info.commit).toBe("abc1234");
    expect(info.files).toEqual(["src/app.js"]);
    expect(info.testsPassed).toBe(true);
  });
});

describe("buildDiscordMessage", () => {
  it("is short, includes PR links and top needs-you items", () => {
    const state = makeState({
      needsYou: [
        {
          issueKey: "AX-9",
          rule: "S1",
          file: "package.json",
          message: "dep",
          reason: "touches dependency/config file package.json",
        },
      ],
    });
    const message = buildDiscordMessage({
      state,
      jobs: [fixedJob()],
      now: new Date("2025-01-15T09:00:00Z"),
    });
    expect(message).toContain("night-crew morning report — 2025-01-15");
    expect(message).toContain("Found 1 issue(s): 1 safe, 1 need a human");
    expect(message).toContain("- AX-1: https://github.test/o/r/pull/7");
    expect(message).toContain("Needs you:");
    expect(message).toContain("- AX-9: touches dependency/config file package.json");
    expect(message.length).toBeLessThanOrEqual(DISCORD_CONTENT_LIMIT);
  });
});

describe("Discord client", () => {
  it("posts JSON without mentions and reports success", async () => {
    const calls: Array<{ url: string; body: string; headers: Record<string, string> }> = [];
    const result = await postDiscordWebhook(
      "https://discord.test/api/webhooks/1/secret-webhook",
      "hello report",
      async (url, init) => {
        calls.push({ url, body: init.body, headers: init.headers });
        return { ok: true, status: 204 };
      },
    );
    expect(result).toEqual({ posted: true, status: 204 });
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0]!.body)).toEqual({
      content: "hello report",
      allowed_mentions: { parse: [] },
    });
    expect(calls[0]!.headers["Content-Type"]).toBe("application/json");
  });

  it("skips an empty webhook URL", async () => {
    const result = await postDiscordWebhook("   ", "hello", async () => {
      throw new Error("must not be called");
    });
    expect(result).toEqual({ posted: false, skipped: true });
  });

  it("returns failures instead of throwing and never leaks the webhook URL", async () => {
    const secretUrl = "https://discord.test/api/webhooks/1/super-secret-webhook-token";
    const result = await postDiscordWebhook(secretUrl, "hello", async () => ({
      ok: false,
      status: 500,
    }));
    expect(result.posted).toBe(false);
    expect(result.error).toContain("HTTP 500");
    expect(result.error).not.toContain("super-secret-webhook-token");

    const networkFailure = await postDiscordWebhook(secretUrl, "hello", async () => {
      throw new Error("socket hang up");
    });
    expect(networkFailure.posted).toBe(false);
    expect(networkFailure.error).toContain("socket hang up");
    expect(networkFailure.error).not.toContain("super-secret-webhook-token");
  });

  it("truncates long content under the Discord limit", () => {
    const long = "x".repeat(DISCORD_CONTENT_LIMIT + 500);
    const truncated = truncateDiscordContent(long);
    expect(truncated.length).toBeLessThanOrEqual(DISCORD_CONTENT_LIMIT);
    expect(truncated.endsWith("… (truncated)")).toBe(true);
    expect(truncateDiscordContent("short")).toBe("short");
  });
});

describe("writeAndSendMorningReport", () => {
  it("writes the report file atomically and posts to Discord", async () => {
    const dir = tempDir();
    const reportPath = join(dir, "runs", "morning-report.md");
    const logger = memoryLogger();
    let postedBody = "";
    const result = await writeAndSendMorningReport({
      reportPath,
      input: { state: makeState(), jobs: [fixedJob()], logLines: [] },
      webhookUrl: "https://discord.test/api/webhooks/1/token",
      fetchImpl: async (_url, init) => {
        postedBody = init.body;
        return { ok: true, status: 204 };
      },
      logger,
    });
    expect(result.discord.posted).toBe(true);
    expect(readFileSync(reportPath, "utf8")).toContain("# night-crew morning report");
    expect(JSON.parse(postedBody).content).toContain("AX-1");
    expect(logger.lines.some((line) => line.includes("[Reporter] wrote morning report"))).toBe(true);
    expect(logger.lines.some((line) => line.includes("posted short morning report to Discord"))).toBe(true);
  });

  it("logs a Discord failure without failing the report", async () => {
    const dir = tempDir();
    const reportPath = join(dir, "morning-report.md");
    const logger = memoryLogger();
    const result = await writeAndSendMorningReport({
      reportPath,
      input: { state: makeState(), jobs: [], logLines: [] },
      webhookUrl: "https://discord.test/api/webhooks/1/token",
      fetchImpl: async () => ({ ok: false, status: 503 }),
      logger,
    });
    expect(result.discord.posted).toBe(false);
    expect(readFileSync(reportPath, "utf8")).toContain("morning report");
    expect(logger.lines.some((line) => line.includes("Discord post failed (not fatal)"))).toBe(true);
  });

  it("skips Discord when no webhook is configured", async () => {
    const dir = tempDir();
    const logger = memoryLogger();
    const result = await writeAndSendMorningReport({
      reportPath: join(dir, "morning-report.md"),
      input: { state: makeState(), jobs: [], logLines: [] },
      logger,
    });
    expect(result.discord).toEqual({ posted: false, skipped: true });
    expect(logger.lines.some((line) => line.includes("DISCORD_WEBHOOK_URL not set"))).toBe(true);
  });
});

describe("verdict memory", () => {
  it("persists prior verdicts in omega-memory's FileMemoryStore", async () => {
    const dir = tempDir();
    const filePath = join(dir, "memory.json");
    const memory = createFileVerdictMemory(filePath);
    await memory.record({
      issueKey: "AX-1",
      status: "discarded",
      night: "2025-01-14",
      reason: "quality gate ERROR",
    });
    await memory.record({
      issueKey: "AX-1",
      status: "fixed",
      night: "2025-01-15",
      prUrl: "https://github.test/o/r/pull/7",
    });
    await memory.record({
      issueKey: "AX-2",
      status: "failed",
      night: "2025-01-15",
      reason: "tirion exited 1",
    });

    const reopened = createFileVerdictMemory(filePath);
    const latest = await reopened.get("AX-1");
    expect(latest?.status).toBe("fixed");
    expect(latest?.night).toBe("2025-01-15");
    expect(latest?.prUrl).toBe("https://github.test/o/r/pull/7");
    expect((await reopened.get("AX-2"))?.status).toBe("failed");
    expect(await reopened.get("AX-404")).toBeUndefined();
    expect((await reopened.list()).map((v) => v.issueKey)).toEqual([
      "AX-1",
      "AX-1",
      "AX-2",
    ]);
  });

  it("keeps in-memory verdicts for tests", async () => {
    const memory = createInMemoryVerdictMemory();
    await memory.record({ issueKey: "AX-1", status: "needs_you", night: "2025-01-15" });
    expect((await memory.get("AX-1"))?.status).toBe("needs_you");
    expect(await memory.list()).toHaveLength(1);
  });
});
