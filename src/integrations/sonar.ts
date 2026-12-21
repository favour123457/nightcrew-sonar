import type { IssueLocation, SonarIssue } from "../state/types.js";

export type QualityGateStatus = "OK" | "ERROR" | "WARN" | "NONE";

export interface QualityGateCondition {
  metricKey: string;
  status?: string;
  actualValue?: string;
  comparator?: string;
  errorThreshold?: string;
}

export interface QualityGateResult {
  status: QualityGateStatus;
  conditions: QualityGateCondition[];
}

export type SonarRef = { branch: string } | { pullRequest: string };

export class SonarApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "SonarApiError";
    this.status = status;
  }
}

export class SonarAnalysisTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SonarAnalysisTimeoutError";
  }
}

export class SonarNetworkError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SonarNetworkError";
  }
}

export type FetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export interface SonarClientOptions {
  hostUrl: string;
  token: string;
  organization: string;
  projectKey: string;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  maxRetries?: number;
  retryBaseMs?: number;
  onRetry?: (info: {
    attempt: number;
    delayMs: number;
    status: number;
    path: string;
  }) => void;
  now?: () => number;
}

interface RawLocation {
  component?: string;
  textRange?: { startLine?: number; endLine?: number };
}

interface RawFlow {
  locations?: RawLocation[];
}

interface RawIssue {
  key?: string;
  rule?: string;
  type?: string;
  severity?: string;
  component?: string;
  project?: string;
  line?: number;
  message?: string;
  flows?: RawFlow[];
}

interface IssuesSearchResponse {
  total?: number;
  p?: number;
  ps?: number;
  issues?: RawIssue[];
}

interface ProjectStatusResponse {
  projectStatus?: {
    status?: string;
    conditions?: Array<Record<string, unknown>>;
  };
}

const PAGE_SIZE = 500;
const MAX_PAGES = 1000;

export function sonarAuthHeader(token: string): string {
  return `Basic ${Buffer.from(`${token}:`, "utf8").toString("base64")}`;
}

export function normalizeComponent(
  component: string | undefined,
  projectKey: string,
): string {
  if (!component) return "";
  const prefix = `${projectKey}:`;
  const path = component.startsWith(prefix)
    ? component.slice(prefix.length)
    : component;
  return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

function normalizeIssue(raw: RawIssue, projectKey: string): SonarIssue {
  const project = raw.project ?? projectKey;
  const flows: IssueLocation[][] = [];
  for (const flow of raw.flows ?? []) {
    const locations: IssueLocation[] = [];
    for (const location of flow.locations ?? []) {
      const file = normalizeComponent(location.component, projectKey);
      if (!file) continue;
      const line = location.textRange?.startLine;
      locations.push(line === undefined ? { file } : { file, line });
    }
    if (locations.length > 0) flows.push(locations);
  }
  const issue: SonarIssue = {
    key: raw.key ?? "",
    rule: raw.rule ?? "",
    type: (raw.type ?? "").toUpperCase(),
    severity: (raw.severity ?? "").toUpperCase(),
    project,
    file: normalizeComponent(raw.component, projectKey),
    message: raw.message ?? "",
    flows,
  };
  if (raw.line !== undefined) issue.line = raw.line;
  return issue;
}

function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(header);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return undefined;
}

function isTransientSonarError(error: unknown): boolean {
  if (error instanceof SonarNetworkError) return true;
  return (
    error instanceof SonarApiError &&
    (error.status === 429 || error.status >= 500)
  );
}

function normalizeGateStatus(status: string | undefined): QualityGateStatus {
  const upper = (status ?? "").toUpperCase();
  if (upper === "OK" || upper === "ERROR" || upper === "WARN") return upper;
  return "NONE";
}

function normalizeConditions(
  raw: Array<Record<string, unknown>> | undefined,
): QualityGateCondition[] {
  return (raw ?? []).map((condition) => {
    const result: QualityGateCondition = {
      metricKey: String(condition.metricKey ?? ""),
    };
    for (const key of [
      "status",
      "actualValue",
      "comparator",
      "errorThreshold",
    ] as const) {
      const value = condition[key];
      if (value !== undefined && value !== null) result[key] = String(value);
    }
    return result;
  });
}

export function describeRef(ref: SonarRef): string {
  return "pullRequest" in ref
    ? `PR ${ref.pullRequest}`
    : `branch ${ref.branch}`;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") {
    end -= 1;
  }
  return value.slice(0, end);
}

export class SonarClient {
  private readonly hostUrl: string;
  private readonly token: string;
  private readonly organization: string;
  readonly projectKey: string;
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxRetries: number;
  private readonly retryBaseMs: number;
  private readonly onRetry: SonarClientOptions["onRetry"];
  private readonly now: () => number;

  constructor(options: SonarClientOptions) {
    this.hostUrl = stripTrailingSlashes(options.hostUrl);
    this.token = options.token;
    this.organization = options.organization;
    this.projectKey = options.projectKey;
    this.fetchImpl =
      options.fetchImpl ?? ((url, init) => fetch(url, init));
    this.sleep = options.sleep ?? defaultSleep;
    this.maxRetries = options.maxRetries ?? 3;
    this.retryBaseMs = options.retryBaseMs ?? 1000;
    this.onRetry = options.onRetry;
    this.now = options.now ?? (() => Date.now());
  }

  private async requestJson<T>(url: URL, what: string): Promise<T> {
    let attempt = 0;
    for (;;) {
      let response: Response;
      try {
        response = await this.fetchImpl(url.toString(), {
          headers: {
            Authorization: sonarAuthHeader(this.token),
            Accept: "application/json",
          },
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (attempt >= this.maxRetries) {
          throw new SonarNetworkError(`${what} failed: ${message}`, {
            cause: error,
          });
        }
        const delayMs = this.retryBaseMs * 2 ** attempt;
        attempt += 1;
        this.onRetry?.({
          attempt,
          delayMs,
          status: 0,
          path: url.pathname,
        });
        await this.sleep(delayMs);
        continue;
      }
      if (response.ok) {
        return (await response.json()) as T;
      }
      const status = response.status;
      const retryable = status === 429 || status >= 500;
      if (!retryable || attempt >= this.maxRetries) {
        throw new SonarApiError(`${what} failed with HTTP ${status}`, status);
      }
      const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
      const delayMs = retryAfter ?? this.retryBaseMs * 2 ** attempt;
      attempt += 1;
      this.onRetry?.({
        attempt,
        delayMs,
        status,
        path: url.pathname,
      });
      await this.sleep(delayMs);
    }
  }

  /** Fetch every open bug, code smell and vulnerability in the project. */
  async fetchOpenIssues(): Promise<SonarIssue[]> {
    const issues: SonarIssue[] = [];
    let page = 1;
    let total = Number.POSITIVE_INFINITY;
    while (issues.length < total) {
      if (page > MAX_PAGES) {
        throw new SonarApiError(
          `issue search exceeded ${MAX_PAGES} pages`,
          0,
        );
      }
      const url = new URL("/api/issues/search", this.hostUrl);
      url.searchParams.set("organization", this.organization);
      url.searchParams.set("componentKeys", this.projectKey);
      url.searchParams.set("resolved", "false");
      url.searchParams.set("types", "BUG,CODE_SMELL,VULNERABILITY");
      url.searchParams.set("ps", String(PAGE_SIZE));
      url.searchParams.set("p", String(page));
      const data = await this.requestJson<IssuesSearchResponse>(
        url,
        "SonarQube issue search",
      );
      total = typeof data.total === "number" ? data.total : 0;
      const pageIssues = data.issues ?? [];
      for (const raw of pageIssues) {
        issues.push(normalizeIssue(raw, this.projectKey));
      }
      if (pageIssues.length === 0 || issues.length >= total) break;
      page += 1;
    }
    return issues;
  }

  /** Read the quality gate for a branch or a pull request. */
  async getQualityGateStatus(ref: SonarRef): Promise<QualityGateResult> {
    const url = new URL("/api/qualitygates/project_status", this.hostUrl);
    url.searchParams.set("projectKey", this.projectKey);
    if ("pullRequest" in ref) {
      url.searchParams.set("pullRequest", ref.pullRequest);
    } else {
      url.searchParams.set("branch", ref.branch);
    }
    try {
      const data = await this.requestJson<ProjectStatusResponse>(
        url,
        `SonarQube quality gate for ${describeRef(ref)}`,
      );
      return {
        status: normalizeGateStatus(data.projectStatus?.status),
        conditions: normalizeConditions(data.projectStatus?.conditions),
      };
    } catch (error) {
      // SonarQube Cloud answers 404 for a ref that has not been analyzed yet.
      if (error instanceof SonarApiError && error.status === 404) {
        return { status: "NONE", conditions: [] };
      }
      throw error;
    }
  }

  /**
   * Poll the quality gate until the analysis reports OK/ERROR/WARN, or fail
   * with SonarAnalysisTimeoutError once `timeoutMs` has elapsed.
   */
  async waitForAnalysis(
    ref: SonarRef,
    options: { timeoutMs?: number; pollIntervalMs?: number } = {},
  ): Promise<QualityGateResult> {
    const timeoutMs = options.timeoutMs ?? 600_000;
    const pollIntervalMs = options.pollIntervalMs ?? 15_000;
    const startedAt = this.now();
    for (;;) {
      let result: QualityGateResult;
      try {
        result = await this.getQualityGateStatus(ref);
      } catch (error) {
        // A transient network/5xx blip must not discard an otherwise healthy PR.
        if (!isTransientSonarError(error)) throw error;
        result = { status: "NONE", conditions: [] };
      }
      if (result.status !== "NONE") return result;
      const elapsed = this.now() - startedAt;
      if (elapsed >= timeoutMs) {
        throw new SonarAnalysisTimeoutError(
          `SonarQube analysis for ${describeRef(ref)} did not finish within ${timeoutMs} ms`,
        );
      }
      await this.sleep(Math.min(pollIntervalMs, timeoutMs - elapsed));
    }
  }
}
