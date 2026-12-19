import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { redact, type Logger } from "../logger.js";
import {
  postDiscordWebhook,
  truncateDiscordContent,
  type DiscordFetchLike,
  type DiscordPostResult,
} from "../integrations/discord.js";
import type { OmegaAgent } from "@future-agi/omega-sdk";
import { runAgent } from "@future-agi/omega-sdk";
import type { JobState, RunState, StepRecord } from "../state/types.js";

export interface ReportInput {
  state: RunState;
  jobs: readonly JobState[];
  /** Path to runs/night-shift.log, read for stop/resume events. */
  logPath?: string;
  /** Explicit log lines (tests); when absent and logPath is set, the file is read. */
  logLines?: readonly string[];
  now?: Date;
  secrets?: readonly string[];
}

export interface MorningReportResult {
  reportPath: string;
  markdown: string;
  discord: DiscordPostResult;
}

/** Write a text file atomically: temp file with fsync, then rename over target. */
export function writeTextAtomic(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmpPath, content, { encoding: "utf8", flush: true });
    renameSync(tmpPath, filePath);
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
}

function stepByName(job: JobState, name: string): StepRecord | undefined {
  return job.steps.find((step) => step.name === name);
}

function dataString(step: StepRecord | undefined, key: string): string | undefined {
  const value = step?.data?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function dataNumber(step: StepRecord | undefined, key: string): number | undefined {
  const value = step?.data?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function dataBoolean(
  step: StepRecord | undefined,
  key: string,
): boolean | undefined {
  const value = step?.data?.[key];
  return typeof value === "boolean" ? value : undefined;
}

export interface JobReportInfo {
  prUrl?: string;
  prNumber?: number;
  gateStatus?: string;
  branch?: string;
  commit?: string;
  files?: string[];
  summary?: string;
  testsPassed?: boolean;
}

/** Pull the report-relevant artifacts out of one job's step records. */
export function jobReportInfo(job: JobState): JobReportInfo {
  const fix = stepByName(job, "fix");
  const test = stepByName(job, "test");
  const pr = stepByName(job, "pull-request");
  const files = Array.isArray(fix?.data?.files)
    ? (fix.data.files as unknown[]).filter(
        (file): file is string => typeof file === "string",
      )
    : undefined;
  return {
    prUrl: dataString(pr, "prUrl"),
    prNumber: dataNumber(pr, "prNumber"),
    gateStatus: dataString(pr, "gateStatus"),
    branch: job.branch,
    commit: dataString(fix, "commit"),
    files,
    summary: dataString(fix, "summary"),
    testsPassed: dataBoolean(test, "passed"),
  };
}

/** Extract stop/resume log lines ("process stopped", "picked up again"). */
export function extractStopResumeEvents(lines: readonly string[]): string[] {
  return lines
    .map((line) => line.trimEnd())
    .filter(
      (line) =>
        line.includes("process stopped") ||
        line.includes("picked up again") ||
        line.includes("resuming workflow from checkpoint") ||
        line.includes("resuming night"),
    );
}

function readLogLines(input: ReportInput): string[] {
  if (input.logLines) return [...input.logLines];
  if (input.logPath && existsSync(input.logPath)) {
    return readFileSync(input.logPath, "utf8").split(/\r?\n/);
  }
  return [];
}

function isTerminal(job: JobState): boolean {
  return (
    job.status === "done" ||
    job.status === "discarded" ||
    job.status === "needs_you"
  );
}

export interface ReportCounts {
  issuesFound: number;
  safe: number;
  needsYou: number;
  fixed: number;
  discarded: number;
  failed: number;
  inProgress: number;
}

export function countJobs(jobs: readonly JobState[]): ReportCounts {
  let fixed = 0;
  let discarded = 0;
  let failed = 0;
  let inProgress = 0;
  for (const job of jobs) {
    if (job.status === "done") fixed += 1;
    else if (job.status === "discarded" || job.status === "needs_you") {
      discarded += 1;
    } else if (job.status === "failed") failed += 1;
    else inProgress += 1;
  }
  return { issuesFound: 0, safe: 0, needsYou: 0, fixed, discarded, failed, inProgress };
}

function oneLine(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}

function describeJob(job: JobState): string {
  const issue = job.issue;
  const location = issue
    ? issue.line
      ? `${issue.file}:${issue.line}`
      : issue.file
    : "unknown file";
  const rule = issue?.rule ?? "unknown rule";
  return `${job.issueKey} (\`${rule}\` at \`${location}\`)`;
}

/**
 * Build the honest morning report markdown from saved state, job files and
 * the night-shift log. Everything is redacted before it is returned.
 */
export function buildMorningReport(input: ReportInput): string {
  const { state, jobs } = input;
  const now = input.now ?? new Date();
  const counts = {
    ...countJobs(jobs),
    issuesFound: state.queue.length,
    safe: state.safeIssueKeys.length,
    needsYou: state.needsYou.length,
  };
  const lines: string[] = [];
  lines.push(`# night-crew morning report — ${state.night}`);
  lines.push("");
  lines.push(`Generated: ${now.toISOString()}`);
  if (state.dryRun) {
    lines.push("");
    lines.push(
      "> **Dry run:** nothing was pushed, no PR was opened and no remote branch was deleted.",
    );
  }
  lines.push("");
  lines.push("## Summary");
  lines.push("");
  lines.push(`- Issues found: ${counts.issuesFound}`);
  lines.push(`- Safe for the crew: ${counts.safe}`);
  lines.push(`- Needs a human from triage: ${counts.needsYou}`);
  lines.push(`- Fixed: ${counts.fixed}`);
  lines.push(`- Rejected/discarded: ${counts.discarded}`);
  lines.push(`- Failed (will not retry past the attempt cap): ${counts.failed}`);
  lines.push(`- Still in progress: ${counts.inProgress}`);

  lines.push("");
  lines.push(`## Issues found (${state.queue.length})`);
  lines.push("");
  if (state.queue.length === 0) {
    lines.push("No open issues were returned by SonarQube.");
  } else {
    for (const issue of state.queue) {
      const location = issue.line ? `${issue.file}:${issue.line}` : issue.file;
      lines.push(
        `- \`${issue.key}\` ${issue.type} ${issue.severity} \`${issue.rule}\` at \`${location}\` — ${oneLine(issue.message)}`,
      );
    }
  }

  lines.push("");
  const fixedJobs = jobs.filter((job) => job.status === "done");
  lines.push(`## Fixed (${fixedJobs.length})`);
  lines.push("");
  if (fixedJobs.length === 0) {
    lines.push("No issue was fixed this run.");
  } else {
    for (const job of fixedJobs) {
      const info = jobReportInfo(job);
      lines.push(`- **${describeJob(job)}**`);
      if (info.prUrl) {
        lines.push(`  - PR: ${info.prUrl}`);
      } else if (state.dryRun) {
        lines.push(
          `  - Branch \`${job.branch}\` would be pushed and a PR would be opened (dry run, not done)`,
        );
      } else if (info.gateStatus === "OK") {
        lines.push(
          `  - Branch \`${job.branch}\`: quality gate OK (GATE_MODE=branch, no PR opened)`,
        );
      } else {
        lines.push(`  - Branch \`${job.branch}\` (no PR link recorded)`);
      }
      if (info.commit) lines.push(`  - Commit: \`${info.commit}\``);
      if (info.files && info.files.length > 0) {
        lines.push(`  - Files: ${info.files.map((file) => `\`${file}\``).join(", ")}`);
      }
      if (info.summary) lines.push(`  - Fixer summary: ${oneLine(info.summary)}`);
    }
  }

  lines.push("");
  const rejectedJobs = jobs.filter(
    (job) => job.status === "discarded" || job.status === "needs_you",
  );
  lines.push(`## Rejected and why (${rejectedJobs.length})`);
  lines.push("");
  if (rejectedJobs.length === 0) {
    lines.push("No job was rejected.");
  } else {
    for (const job of rejectedJobs) {
      lines.push(
        `- **${describeJob(job)}** — ${job.status}: ${oneLine(job.reason ?? "no reason recorded")}`,
      );
    }
  }

  lines.push("");
  lines.push("## SonarQube quality gate status");
  lines.push("");
  const gateRows: string[] = [];
  for (const job of jobs) {
    const info = jobReportInfo(job);
    if (!info.gateStatus && info.prUrl === undefined) continue;
    const pr = info.prUrl
      ? `PR ${info.prUrl}`
      : `branch \`${job.branch}\``;
    const tests =
      info.testsPassed === undefined
        ? "tests not run"
        : info.testsPassed
          ? "tests passed"
          : "tests failed";
    const gate = info.gateStatus ?? "no gate result";
    gateRows.push(
      `- ${job.issueKey}: ${pr} — ${tests}, quality gate ${gate} (${job.status})`,
    );
  }
  if (gateRows.length === 0) {
    lines.push("No quality gate result was recorded.");
  } else {
    lines.push(...gateRows);
  }

  lines.push("");
  const events = extractStopResumeEvents(readLogLines(input));
  lines.push(`## Stop and resume events (${events.length})`);
  lines.push("");
  if (events.length === 0) {
    lines.push("No stop/resume events were recorded.");
  } else {
    lines.push("```");
    lines.push(...events);
    lines.push("```");
  }

  lines.push("");
  const failedJobs = jobs.filter((job) => job.status === "failed");
  const needsYouLines: string[] = [];
  for (const item of state.needsYou) {
    needsYouLines.push(
      `- Triage: \`${item.issueKey}\` \`${item.rule}\` in \`${item.file}\` — ${oneLine(item.reason)}`,
    );
  }
  for (const job of rejectedJobs) {
    needsYouLines.push(
      `- ${job.status}: **${describeJob(job)}** — ${oneLine(job.reason ?? "no reason recorded")}`,
    );
  }
  for (const job of failedJobs) {
    const failedStep = job.steps.find((step) => step.status === "failed");
    const detail = failedStep?.error ?? job.reason ?? "unknown error";
    needsYouLines.push(
      `- Failed job: **${describeJob(job)}** — step ${failedStep ? failedStep.name : "?"} failed: ${oneLine(detail)} (attempts: ${job.attempts})`,
    );
  }
  lines.push(`## Needs you (${needsYouLines.length})`);
  lines.push("");
  if (needsYouLines.length === 0) {
    lines.push("Nothing needs a human right now.");
  } else {
    lines.push(...needsYouLines);
  }

  lines.push("");
  const notes: string[] = [];
  if (state.errors && state.errors.length > 0) {
    for (const error of state.errors) notes.push(`- Run error: ${oneLine(error, 240)}`);
  }
  for (const job of failedJobs) {
    const failedStep = job.steps.find((step) => step.status === "failed");
    if (failedStep) {
      notes.push(
        `- ${job.issueKey}: step ${failedStep.name} failed (${job.attempts} attempt(s)): ${oneLine(failedStep.error ?? "unknown error", 240)}`,
      );
    }
  }
  for (const job of jobs) {
    const fix = stepByName(job, "fix");
    if (job.status === "done" && fix?.data?.reusedCommit === true) {
      notes.push(
        `- ${job.issueKey}: reused an existing local commit on ${job.branch} instead of running Tirion again`,
      );
    }
  }
  lines.push("## Honest notes");
  lines.push("");
  if (notes.length === 0) {
    lines.push("No failures or anomalies recorded.");
  } else {
    lines.push(...notes);
  }
  lines.push("");

  return redact(lines.join("\n"), input.secrets ?? []);
}

/** Short Discord version of the report: counts, PR links, top needs-you items. */
export function buildDiscordMessage(input: ReportInput): string {
  const { state, jobs } = input;
  const counts = {
    ...countJobs(jobs),
    issuesFound: state.queue.length,
    safe: state.safeIssueKeys.length,
    needsYou: state.needsYou.length,
  };
  const lines: string[] = [];
  lines.push(
    `**night-crew morning report — ${state.night}**${state.dryRun ? " (dry run)" : ""}`,
  );
  lines.push(
    `Found ${counts.issuesFound} issue(s): ${counts.safe} safe, ${counts.needsYou} need a human. Fixed ${counts.fixed}, rejected ${counts.discarded}, failed ${counts.failed}.`,
  );
  const fixed = jobs.filter((job) => job.status === "done");
  if (fixed.length > 0) {
    lines.push("Fixed:");
    for (const job of fixed) {
      const info = jobReportInfo(job);
      if (info.prUrl) lines.push(`- ${job.issueKey}: ${info.prUrl}`);
      else if (state.dryRun) lines.push(`- ${job.issueKey}: dry run, branch ${job.branch}`);
      else lines.push(`- ${job.issueKey}: branch ${job.branch}`);
    }
  }
  const needsYou: string[] = [];
  for (const item of state.needsYou.slice(0, 3)) {
    needsYou.push(`- ${item.issueKey}: ${oneLine(item.reason, 100)}`);
  }
  for (const job of jobs.filter(
    (candidate) => candidate.status === "failed" || candidate.status === "discarded",
  ).slice(0, 3)) {
    needsYou.push(
      `- ${job.issueKey}: ${job.status} — ${oneLine(job.reason ?? "no reason recorded", 100)}`,
    );
  }
  if (needsYou.length > 0) {
    lines.push("Needs you:");
    lines.push(...needsYou);
  }
  lines.push("Full report: runs/morning-report.md");
  return truncateDiscordContent(redact(lines.join("\n"), input.secrets ?? []));
}

export interface MorningReportOptions {
  reportPath: string;
  input: ReportInput;
  webhookUrl?: string;
  fetchImpl?: DiscordFetchLike;
  logger?: Logger;
}

/**
 * Write runs/morning-report.md and post the short version to Discord when a
 * webhook is configured. A webhook failure is logged and never fatal.
 */
export async function writeAndSendMorningReport(
  options: MorningReportOptions,
): Promise<MorningReportResult> {
  const markdown = buildMorningReport(options.input);
  writeTextAtomic(options.reportPath, markdown);
  options.logger?.log("Reporter", `wrote morning report to ${options.reportPath}`);

  const webhookUrl = (options.webhookUrl ?? "").trim();
  let discord: DiscordPostResult;
  if (webhookUrl.length === 0) {
    discord = { posted: false, skipped: true };
    options.logger?.log("Reporter", "DISCORD_WEBHOOK_URL not set; skipped Discord post");
  } else {
    const message = buildDiscordMessage(options.input);
    discord = await postDiscordWebhook(webhookUrl, message, options.fetchImpl);
    if (discord.posted) {
      options.logger?.log("Reporter", "posted short morning report to Discord");
    } else {
      options.logger?.log(
        "Reporter",
        `Discord post failed (not fatal): ${discord.error ?? "unknown error"}`,
      );
    }
  }
  return { reportPath: options.reportPath, markdown, discord };
}

/**
 * Optional narrative summary through omega-sdk's runAgent. Disabled by
 * default so everything runs offline; enable with NIGHT_CREW_LLM=1. Returns
 * undefined when disabled or when the model call fails, and the deterministic
 * report stands on its own.
 */
export async function narrativeSummary(
  agent: OmegaAgent,
  facts: string,
): Promise<string | undefined> {
  if (process.env.NIGHT_CREW_LLM !== "1") return undefined;
  try {
    const result = await runAgent(
      agent,
      `Summarize these night-crew results in two plain sentences:\n${facts}`,
    );
    const candidate = result as unknown as { text?: unknown; output?: unknown };
    const text =
      typeof candidate.text === "string"
        ? candidate.text
        : typeof candidate.output === "string"
          ? candidate.output
          : undefined;
    return text && text.trim().length > 0 ? text.trim() : undefined;
  } catch {
    return undefined;
  }
}

export { isTerminal };
