import type { Logger } from "../logger.js";
import type { ScoutResult, SonarIssue } from "../state/types.js";

export interface ScoutSonar {
  fetchOpenIssues(): Promise<SonarIssue[]>;
}

export interface ScoutOptions {
  projectKey: string;
  now?: () => Date;
}

/**
 * Scout: fetch every open SonarQube Cloud issue for the target project and
 * hand a de-duplicated queue to Triage.
 */
export async function runScout(
  sonar: ScoutSonar,
  logger: Logger,
  options: ScoutOptions,
): Promise<ScoutResult> {
  logger.log(
    "Scout",
    `fetching open issues for ${options.projectKey} from SonarQube Cloud`,
  );
  let fetched: SonarIssue[];
  try {
    fetched = await sonar.fetchOpenIssues();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.log("Scout", `fetch failed: ${message}`);
    throw error;
  }

  const seen = new Set<string>();
  const unique: SonarIssue[] = [];
  for (const issue of fetched) {
    if (seen.has(issue.key)) continue;
    seen.add(issue.key);
    unique.push(issue);
  }
  const duplicatesRemoved = fetched.length - unique.length;
  logger.log(
    "Scout",
    `fetched ${fetched.length} open issue(s): ${unique.length} queued, ${duplicatesRemoved} duplicate(s) dropped`,
  );
  return {
    fetchedAt: (options.now?.() ?? new Date()).toISOString(),
    projectKey: options.projectKey,
    issues: unique,
    totalFetched: fetched.length,
    duplicatesRemoved,
  };
}
