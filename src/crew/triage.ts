import type { Logger } from "../logger.js";
import type {
  NeedsYouItem,
  SafeIssue,
  SonarIssue,
  TriageResult,
} from "../state/types.js";

/**
 * Severity mapping: "low" is MINOR, "medium" is MAJOR. BLOCKER, CRITICAL and
 * INFO are not safe for an unattended fix.
 */
export const SAFE_ISSUE_TYPES: readonly string[] = ["BUG", "CODE_SMELL"];
export const SAFE_SEVERITIES: readonly string[] = ["MINOR", "MAJOR"];
export const MAX_FIX_FILES = 2;

/** Dependency and configuration files the crew must never change on its own. */
export const DEPENDENCY_OR_CONFIG_PATTERNS: readonly RegExp[] = [
  /(^|\/)package(-lock)?\.json$/i,
  /(^|\/)npm-shrinkwrap\.json$/i,
  /(^|\/)(yarn\.lock|pnpm-lock\.yaml|bun\.lockb)$/i,
  /(^|\/)composer\.(json|lock)$/i,
  /(^|\/)Gemfile(\.lock)?$/i,
  /(^|\/)tsconfig[^/]*\.json$/i,
  /(^|\/)[^/]*\.config\.[cm]?[jt]sx?$/i,
  /(^|\/)[^/]*\.config\.json$/i,
  /(^|\/)\.eslintrc(\.[^/]+)?$/i,
  /(^|\/)\.prettierrc(\.[^/]+)?$/i,
  /(^|\/)\.babelrc(\.[^/]+)?$/i,
  /(^|\/)\.github\//i,
  /(^|\/)\.gitlab-ci\.ya?ml$/i,
  /(^|\/)Dockerfile$/i,
  /(^|\/)docker-compose[^/]*\.ya?ml$/i,
  /(^|\/)\.env(\.[^/]*)?$/i,
  /(^|\/)sonar-project\.properties$/i,
  /(^|\/)requirements[^/]*\.txt$/i,
  /(^|\/)pyproject\.toml$/i,
  /(^|\/)go\.(mod|sum)$/i,
  /(^|\/)Cargo\.(toml|lock)$/i,
  /(^|\/)pom\.xml$/i,
  /(^|\/)build\.gradle(\.kts)?$/i,
  /(^|\/)Makefile$/i,
  /(^|\/)[^/]+\.(ya?ml|toml|ini|cfg|properties)$/i,
];

export function normalizeRepoPath(file: string): string {
  return file.replace(/\\/g, "/").replace(/^\.\//, "");
}

export function isDependencyOrConfigFile(file: string): boolean {
  const path = normalizeRepoPath(file);
  return DEPENDENCY_OR_CONFIG_PATTERNS.some((pattern) => pattern.test(path));
}

/** Files the issue itself points at (its component plus every flow location). */
export function collectTouchedFiles(issue: SonarIssue): string[] {
  const files = new Set<string>();
  if (issue.file) files.add(normalizeRepoPath(issue.file));
  for (const flow of issue.flows) {
    for (const location of flow) {
      if (location.file) files.add(normalizeRepoPath(location.file));
    }
  }
  return [...files];
}

export type ScoreDecision =
  | { safe: true; estimatedFiles: string[] }
  | { safe: false; reason: string };

export function scoreIssue(issue: SonarIssue): ScoreDecision {
  const type = issue.type.toUpperCase();
  if (!SAFE_ISSUE_TYPES.includes(type)) {
    return {
      safe: false,
      reason: `issue type ${type || "UNKNOWN"} is not a bug or code smell`,
    };
  }
  const severity = issue.severity.toUpperCase();
  if (!SAFE_SEVERITIES.includes(severity)) {
    return {
      safe: false,
      reason: `severity ${severity || "UNKNOWN"} is not low/medium (allowed: ${SAFE_SEVERITIES.join(", ")})`,
    };
  }
  const estimatedFiles = collectTouchedFiles(issue);
  if (estimatedFiles.length > MAX_FIX_FILES) {
    return {
      safe: false,
      reason: `fix would touch ${estimatedFiles.length} files (limit ${MAX_FIX_FILES})`,
    };
  }
  const configFile = estimatedFiles.find(isDependencyOrConfigFile);
  if (configFile) {
    return {
      safe: false,
      reason: `touches dependency/config file ${configFile}`,
    };
  }
  return { safe: true, estimatedFiles };
}

export function triageIssues(
  issues: readonly SonarIssue[],
  logger?: Logger,
): TriageResult {
  const safe: SafeIssue[] = [];
  const needsYou: NeedsYouItem[] = [];
  for (const issue of issues) {
    const decision = scoreIssue(issue);
    if (decision.safe) {
      safe.push({ ...issue, estimatedFiles: decision.estimatedFiles });
      logger?.log(
        "Triage",
        `${issue.key} safe: ${issue.type} ${issue.severity} in ${issue.file} (${decision.estimatedFiles.length} file(s))`,
      );
    } else {
      needsYou.push({
        issueKey: issue.key,
        rule: issue.rule,
        file: issue.file,
        message: issue.message,
        reason: decision.reason,
      });
      logger?.log("Triage", `${issue.key} needs you: ${decision.reason}`);
    }
  }
  logger?.log(
    "Triage",
    `scored ${issues.length} issue(s): ${safe.length} safe, ${needsYou.length} need a human`,
  );
  return { safe, needsYou };
}
