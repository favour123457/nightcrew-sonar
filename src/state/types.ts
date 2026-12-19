/** One source location reported by SonarQube (file path relative to the repo root). */
export interface IssueLocation {
  file: string;
  line?: number;
}

/** A normalized open SonarQube Cloud issue. */
export interface SonarIssue {
  key: string;
  rule: string;
  type: string;
  severity: string;
  project: string;
  file: string;
  line?: number;
  message: string;
  /** Secondary locations, grouped by flow, already normalized to repo-relative files. */
  flows: IssueLocation[][];
}

/** What Scout hands to Triage. */
export interface ScoutResult {
  fetchedAt: string;
  projectKey: string;
  issues: SonarIssue[];
  totalFetched: number;
  duplicatesRemoved: number;
}

/** A safe issue plus the files Triage expects the fix to touch. */
export interface SafeIssue extends SonarIssue {
  estimatedFiles: string[];
}

/** An issue a human must look at, with a one-line reason. */
export interface NeedsYouItem {
  issueKey: string;
  rule: string;
  file: string;
  message: string;
  reason: string;
}

export interface TriageResult {
  safe: SafeIssue[];
  needsYou: NeedsYouItem[];
}
