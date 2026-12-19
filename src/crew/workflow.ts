import { join } from "node:path";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ToolRegistry,
  defineWorkflow,
  tool,
  toolStep,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunOutput,
  type JsonObject,
} from "@future-agi/omega-core";
import type { CrewConfig } from "../config.js";
import type { Logger } from "../logger.js";
import type { Git } from "../integrations/git.js";
import type { ScoutSonar } from "./scout.js";
import { runScout } from "./scout.js";
import { collectTouchedFiles, triageIssues } from "./triage.js";
import { createFixerHandlers, type TirionRunner } from "./fixer.js";
import {
  createGatekeeperHandlers,
  type GatekeeperGitHub,
  type GatekeeperSonar,
  type PushConfirmer,
} from "./gatekeeper.js";
import { buildMorningReport, writeTextAtomic } from "./reporter.js";
import type { VerdictMemory } from "../memory.js";
import {
  JobStoppedError,
  SimulatedCrash,
  firstIncompleteStep,
  runJob,
  type StepHandler,
} from "../state/steps.js";
import { branchNameForIssue } from "../state/steps.js";
import { CrewStore } from "../state/store.js";
import type { JobState, RunState, SafeIssue } from "../state/types.js";

export class CycleFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CycleFailedError";
  }
}

export interface CycleDeps {
  config: CrewConfig;
  logger: Logger;
  store: CrewStore;
  sonar: ScoutSonar & GatekeeperSonar;
  git: Git;
  tirion: TirionRunner;
  github?: GatekeeperGitHub;
  memory: VerdictMemory;
  cloneDir?: string;
  dryRun?: boolean;
  secrets?: readonly string[];
  now?: () => Date;
  /** Injectable pre-push confirmation; defaults to prompting on stdin. */
  confirmPush?: PushConfirmer;
}

export interface CycleResult {
  status: "succeeded";
  resumedFromCheckpoint: boolean;
  reportPath: string;
  queued: number;
  safe: number;
  needsYou: number;
}

const TERMINAL_STATUSES = new Set(["done", "discarded", "needs_you"]);

function isTerminal(job: JobState): boolean {
  return TERMINAL_STATUSES.has(job.status);
}

function safeIssueFor(state: RunState, issueKey: string): SafeIssue | undefined {
  const issue = state.queue.find((candidate) => candidate.key === issueKey);
  if (!issue) return undefined;
  return { ...issue, estimatedFiles: collectTouchedFiles(issue) };
}

function stepData(job: JobState, stepName: string): Record<string, unknown> {
  return job.steps.find((step) => step.name === stepName)?.data ?? {};
}

/**
 * One night cycle: Scout -> Triage -> Fixer -> Gatekeeper -> Reporter, run as
 * an Omega workflow (defineWorkflow + AgentWorkflowRunner) whose checkpoints
 * are written atomically to runs/checkpoint.json so a restart resumes from the
 * last completed stage instead of redoing it.
 */
export async function runCycle(deps: CycleDeps): Promise<CycleResult> {
  const { config, logger, store, sonar, git, tirion, memory } = deps;
  const now = deps.now ?? (() => new Date());
  const cloneDir = deps.cloneDir ?? config.cloneDir;
  const dryRun = deps.dryRun === true;

  const loadState = (): RunState => {
    const state = store.readState();
    if (!state) {
      throw new CycleFailedError("No run state found; start a run first");
    }
    return state;
  };

  const touch = (state: RunState, stage: RunState["stage"]): void => {
    state.stage = stage;
    state.updatedAt = now().toISOString();
    store.writeState(state);
  };

  const maybeRecordVerdict = async (job: JobState | undefined): Promise<void> => {
    if (!job || dryRun) return;
    const state = loadState();
    const prUrl = stepData(job, "pull-request").prUrl;
    if (job.status === "done") {
      await memory.record({
        issueKey: job.issueKey,
        status: "fixed",
        night: state.night,
        ...(typeof prUrl === "string" ? { prUrl } : {}),
      });
    } else if (job.status === "discarded" || job.status === "needs_you") {
      await memory.record({
        issueKey: job.issueKey,
        status: job.status,
        night: state.night,
        ...(job.reason ? { reason: job.reason } : {}),
      });
    } else if (
      job.status === "failed" &&
      job.attempts >= config.maxAttemptsPerIssue
    ) {
      await memory.record({
        issueKey: job.issueKey,
        status: "failed",
        night: state.night,
        ...(job.reason ? { reason: job.reason } : {}),
      });
    }
  };

  const rememberJobKey = (issueKey: string): void => {
    const state = loadState();
    if (!state.jobKeys.includes(issueKey)) {
      state.jobKeys.push(issueKey);
      state.updatedAt = now().toISOString();
      store.writeState(state);
    }
  };

  const scoutStage = async (): Promise<{ queued: number }> => {
    const state = loadState();
    const result = await runScout(sonar, logger, {
      projectKey: config.sonarProjectKey,
      now,
    });
    state.queue = result.issues;
    state.safeIssueKeys = [];
    state.needsYou = [];
    touch(state, "triage");
    return { queued: result.issues.length };
  };

  const triageStage = async (): Promise<{ safe: number; needsYou: number }> => {
    const state = loadState();
    const triage = triageIssues(state.queue, logger);
    state.safeIssueKeys = triage.safe.map((issue) => issue.key);
    state.needsYou = triage.needsYou;
    touch(state, "fixer");
    return { safe: triage.safe.length, needsYou: triage.needsYou.length };
  };

  const fixerStage = async (): Promise<{ processed: number }> => {
    const state = loadState();
    const fixerHandlers = createFixerHandlers({
      config,
      logger,
      git,
      tirion,
      cloneDir,
    });
    let processed = 0;
    const maxFixes = config.maxFixesPerNight;
    const handledThisNight = new Set(state.jobKeys);
    let fixesThisNight = handledThisNight.size;
    for (const issueKey of state.safeIssueKeys) {
      const issue = safeIssueFor(state, issueKey);
      if (!issue) {
        logger.log("Fixer", `${issueKey}: not in the saved queue; skipping`);
        continue;
      }
      const verdict = await memory.get(issueKey);
      if (verdict) {
        logger.log(
          "Fixer",
          `${issueKey}: skipped, already ${verdict.status} on night ${verdict.night}${verdict.reason ? `: ${verdict.reason}` : ""}`,
        );
        continue;
      }
      const existing = store.readJob(issueKey);
      if (existing) {
        if (isTerminal(existing)) {
          logger.log("Crew", `job ${issueKey} already ${existing.status}; skipping`);
          continue;
        }
        const next = firstIncompleteStep(existing);
        if (next && next.number > 3) {
          // Steps 4-6 belong to the Gatekeeper stage.
          continue;
        }
      }
      const isNewThisNight = !handledThisNight.has(issueKey);
      if (isNewThisNight && maxFixes > 0 && fixesThisNight >= maxFixes) {
        logger.log(
          "Fixer",
          `${issueKey}: skipped, MAX_FIXES_PER_NIGHT=${maxFixes} already reached this night`,
        );
        continue;
      }
      if (isNewThisNight) {
        handledThisNight.add(issueKey);
        fixesThisNight += 1;
      }
      try {
        const result = await runJob(
          {
            store,
            logger,
            handlers: fixerHandlers,
            maxAttempts: config.maxAttemptsPerIssue,
            stopAfterStep: 3,
            now,
          },
          issueKey,
          branchNameForIssue(issueKey),
          issue,
        );
        rememberJobKey(issueKey);
        await maybeRecordVerdict(result.job);
        if (!result.skipped) processed += 1;
      } catch (error) {
        if (error instanceof SimulatedCrash) throw error;
        if (error instanceof JobStoppedError) {
          await maybeRecordVerdict(store.readJob(issueKey));
          continue;
        }
        const message = error instanceof Error ? error.message : String(error);
        logger.log("Fixer", `${issueKey}: fixer failed: ${message}`);
        await maybeRecordVerdict(store.readJob(issueKey));
      }
    }
    const after = loadState();
    touch(after, "gatekeeper");
    return { processed };
  };

  const gatekeeperStage = async (): Promise<{ processed: number }> => {
    const state = loadState();
    const gatekeeperHandlers = createGatekeeperHandlers({
      config,
      logger,
      git,
      sonar,
      ...(deps.github ? { github: deps.github } : {}),
      ...(deps.confirmPush ? { confirmPush: deps.confirmPush } : {}),
      cloneDir,
      dryRun,
    });
    let processed = 0;
    for (const issueKey of state.safeIssueKeys) {
      const job = store.readJob(issueKey);
      if (!job) continue;
      if (isTerminal(job)) {
        logger.log("Crew", `job ${issueKey} already ${job.status}; skipping`);
        continue;
      }
      const next = firstIncompleteStep(job);
      if (!next || next.number <= 3) {
        // Fixer has not finished steps 1-3 yet; the next cycle's Fixer stage
        // owns this job.
        continue;
      }
      try {
        const result = await runJob(
          {
            store,
            logger,
            handlers: gatekeeperHandlers,
            maxAttempts: config.maxAttemptsPerIssue,
            now,
          },
          issueKey,
          job.branch,
          job.issue,
        );
        await maybeRecordVerdict(result.job);
        if (!result.skipped) processed += 1;
      } catch (error) {
        if (error instanceof SimulatedCrash) throw error;
        if (error instanceof JobStoppedError) {
          await maybeRecordVerdict(store.readJob(issueKey));
          continue;
        }
        const message = error instanceof Error ? error.message : String(error);
        logger.log("Gatekeeper", `${issueKey}: gatekeeper failed: ${message}`);
        await maybeRecordVerdict(store.readJob(issueKey));
      }
    }
    const after = loadState();
    touch(after, "reporter");
    return { processed };
  };

  const reporterStage = async (): Promise<{ reportPath: string }> => {
    const state = loadState();
    const jobs = store.listJobs();
    const reportPath = join(config.runsDir, "morning-report.md");
    const markdown = buildMorningReport({
      state,
      jobs,
      logPath: logger.path,
      now: now(),
      secrets: deps.secrets ?? [],
    });
    writeTextAtomic(reportPath, markdown);
    logger.log("Reporter", `wrote morning report to ${reportPath}`);
    // Next cycle starts at Scout; runCrew marks the run `done` when it ends.
    touch(state, "scout");
    return { reportPath };
  };

  const makeTool = (
    name: string,
    description: string,
    run: () => Promise<JsonObject>,
  ) =>
    tool({
      name,
      description,
      inputSchema: { type: "object", properties: {} },
      execute: async () => run(),
    });

  const tools = [
    makeTool("scout", "Scout: fetch open SonarQube issues into the queue", async () => {
      const out = await scoutStage();
      return { stage: "scout", ...out };
    }),
    makeTool("triage", "Triage: score issues into safe and needs-you lists", async () => {
      const out = await triageStage();
      return { stage: "triage", ...out };
    }),
    makeTool("fixer", "Fixer: branch and fix each safe issue in the local clone", async () => {
      const out = await fixerStage();
      return { stage: "fixer", ...out };
    }),
    makeTool("gatekeeper", "Gatekeeper: test, publish, wait for SonarQube gate and open PRs", async () => {
      const out = await gatekeeperStage();
      return { stage: "gatekeeper", ...out };
    }),
    makeTool("reporter", "Reporter: write the morning report", async () => {
      const out = await reporterStage();
      return { stage: "reporter", ...out };
    }),
  ];

  const registry = new ToolRegistry({ validateInput: true });
  for (const stageTool of tools) registry.register(stageTool);

  const definition = defineWorkflow({
    name: "night-crew-cycle",
    steps: [
      toolStep("scout", tools[0]!, { arguments: {} }),
      toolStep("triage", tools[1]!, { arguments: {} }),
      toolStep("fixer", tools[2]!, { arguments: {} }),
      toolStep("gatekeeper", tools[3]!, { arguments: {} }),
      toolStep("reporter", tools[4]!, { arguments: {} }),
    ],
  });

  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools: registry }),
    journal: false,
    onCheckpoint: (checkpoint) => {
      store.writeCheckpoint({
        savedAt: now().toISOString(),
        checkpoint,
      });
    },
  });

  const runInput = { input: { night: loadState().night } };
  const saved = store.readCheckpoint();
  let output: AgentWorkflowRunOutput;
  let resumedFromCheckpoint = false;
  if (saved && saved.checkpoint) {
    resumedFromCheckpoint = true;
    logger.log(
      "Crew",
      `resuming workflow from checkpoint saved at ${saved.savedAt}`,
    );
    output = await runner.resume(definition.workflow, runInput, {
      checkpoint: saved.checkpoint as AgentWorkflowCheckpoint,
    });
  } else {
    output = await runner.run(definition.workflow, runInput);
  }

  if (output.status !== "succeeded") {
    const failed = output.steps
      .filter((step) => step.status === "failed")
      .map((step) => `${step.nodeId}: ${step.error ?? "failed"}`);
    const reason =
      output.statusReason ??
      (failed.length > 0 ? failed.join("; ") : `workflow ${output.status}`);
    throw new CycleFailedError(`cycle workflow ${output.status}: ${reason}`);
  }
  store.clearCheckpoint();

  const finalState = loadState();
  const reportPath = join(config.runsDir, "morning-report.md");
  return {
    status: "succeeded",
    resumedFromCheckpoint,
    reportPath,
    queued: finalState.queue.length,
    safe: finalState.safeIssueKeys.length,
    needsYou: finalState.needsYou.length,
  };
}

export type { StepHandler };
