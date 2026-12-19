import { join } from "node:path";
import { collectSecrets, loadConfig, loadDotEnv } from "./config.js";
import { createLogger } from "./logger.js";
import { Git, buildGitEnv, ensureAskPass } from "./integrations/git.js";
import { SonarClient } from "./integrations/sonar.js";
import { createTirionRunner } from "./crew/fixer.js";
import { runCrew } from "./crew/run.js";
import { createFileVerdictMemory } from "./memory.js";
import { CrewStore } from "./state/store.js";

export interface CliArgs {
  dryRun: boolean;
  night: boolean;
}

export function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = { dryRun: false, night: false };
  for (const arg of argv) {
    if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--night") args.night = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return args;
}

async function main(): Promise<void> {
  loadDotEnv();
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  const secrets = collectSecrets(process.env, config);
  const logger = createLogger({
    path: join(config.runsDir, "night-shift.log"),
    secrets,
    mirror: (line) => process.stdout.write(line),
  });

  const controller = new AbortController();
  let signalCount = 0;
  const stop = (signal: NodeJS.Signals): void => {
    signalCount += 1;
    logger.stop("Crew", signal);
    if (signalCount > 1) {
      // Second signal: exit immediately; state is crash-safe and resumable.
      process.exit(130);
    }
    controller.abort();
    process.exitCode = 130;
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));

  const askPassPath = ensureAskPass(config.runsDir);
  const git = new Git({
    env: buildGitEnv(process.env, {
      token: config.githubToken,
      askPassPath,
    }),
  });
  const sonar = new SonarClient({
    hostUrl: config.sonarHostUrl,
    token: config.sonarToken,
    organization: config.sonarOrg,
    projectKey: config.sonarProjectKey,
    onRetry: (retry) => {
      logger.log(
        "Crew",
        `SonarQube request retry #${retry.attempt} after HTTP ${retry.status} (${retry.path}) in ${retry.delayMs} ms`,
      );
    },
  });
  const tirion = createTirionRunner({ config });
  const memory = createFileVerdictMemory(join(config.runsDir, "memory.json"));
  const store = new CrewStore(config.runsDir);

  logger.log(
    "Crew",
    `night-crew starting (dryRun=${args.dryRun}, night=${args.night})`,
  );
  const result = await runCrew({
    config,
    logger,
    store,
    sonar,
    git,
    tirion,
    memory,
    dryRun: args.dryRun,
    night: args.night,
    secrets,
    signal: controller.signal,
  });
  logger.log("Crew", `morning report: ${result.reportPath}`);
}

if (process.argv[1]?.endsWith("cli.ts")) {
  main().catch((error: unknown) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
