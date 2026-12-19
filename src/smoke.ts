import { join } from "node:path";
import { collectSecrets, loadConfig, loadDotEnv } from "./config.js";
import { createLogger } from "./logger.js";
import { Git, buildGitEnv, ensureAskPass } from "./integrations/git.js";
import { createTirionRunner } from "./crew/fixer.js";
import { runSmoke } from "./crew/smoke.js";

/**
 * `npm run smoke`: one real issue through Scout -> Triage -> Fixer against the
 * configured TARGET repo, using the real SonarQube API and real tirion. No
 * push, no PR. The local branch stays so you can inspect the fix.
 */
async function main(): Promise<void> {
  loadDotEnv();
  const config = loadConfig();
  const logger = createLogger({
    path: join(config.runsDir, "smoke.log"),
    secrets: collectSecrets(process.env, config),
    mirror: (line) => process.stdout.write(line),
  });
  const askPassPath = ensureAskPass(config.runsDir);
  const git = new Git({
    env: buildGitEnv(process.env, {
      token: config.githubToken,
      askPassPath,
    }),
  });
  const tirion = createTirionRunner({ config });
  const result = await runSmoke({ logger, config, git, tirion });

  const lines = [
    `smoke result: ${result.outcome}${result.reason ? ` (${result.reason})` : ""}`,
  ];
  if (result.issue) {
    lines.push(
      `issue: ${result.issue.key} ${result.issue.rule} ${result.issue.severity} in ${result.issue.file}`,
    );
  }
  if (result.needsYouCount !== undefined) {
    lines.push(`needs-you issues skipped: ${result.needsYouCount}`);
  }
  if (result.branch) {
    lines.push(`branch: ${result.branch} (local only, not pushed)`);
  }
  if (result.files && result.files.length > 0) {
    lines.push(`files: ${result.files.join(", ")}`);
  }
  if (result.commit) {
    lines.push(`commit: ${result.commit}`);
  }
  lines.push(`log: ${join(config.runsDir, "smoke.log")}`);
  process.stdout.write(`${lines.join("\n")}\n`);
  if (result.outcome === "failed" || result.outcome === "needs-you") {
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
