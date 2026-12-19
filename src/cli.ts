import { join } from "node:path";
import { collectSecrets, loadConfig, loadDotEnv } from "./config.js";
import { createLogger } from "./logger.js";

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

function main(): void {
  loadDotEnv();
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  const logger = createLogger({
    path: join(config.runsDir, "night-shift.log"),
    secrets: collectSecrets(process.env, config),
    mirror: (line) => process.stdout.write(line),
  });
  const stop = (signal: NodeJS.Signals): void => {
    logger.stop("Crew", signal);
    process.exitCode = 130;
  };
  process.once("SIGINT", () => stop("SIGINT"));
  process.once("SIGTERM", () => stop("SIGTERM"));
  logger.log(
    "Crew",
    `night-crew starting (dryRun=${args.dryRun}, night=${args.night})`,
  );
  logger.log("Crew", "crew pipeline stages are not wired yet (built in later steps)");
}

if (process.argv[1]?.endsWith("cli.ts")) {
  try {
    main();
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
