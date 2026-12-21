export type GitHubFetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export class GitHubApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "GitHubApiError";
    this.status = status;
  }
}

export class GitHubRepoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitHubRepoError";
  }
}

export interface GitHubRepo {
  owner: string;
  repo: string;
}

/**
 * Parse owner/repo from an https, ssh or scp-like git URL. Credentials in the
 * URL are ignored and never included in errors.
 */
export function parseGitHubRepo(repoUrl: string): GitHubRepo {
  let pathPart = "";
  const scpLike = /^[^@\s]+@[^:\s]+:(.+)$/.exec(repoUrl);
  if (scpLike) {
    pathPart = scpLike[1] ?? "";
  } else {
    try {
      const url = new URL(repoUrl);
      pathPart = url.pathname.replace(/^\/+/, "");
    } catch {
      throw new GitHubRepoError(
        `TARGET_REPO_URL is not a git URL that names a GitHub repository (got "${sanitizeRepoUrl(repoUrl)}")`,
      );
    }
  }
  let pathEnd = pathPart.length;
  while (pathEnd > 0 && pathPart[pathEnd - 1] === "/") {
    pathEnd -= 1;
  }
  const segments = pathPart
    .slice(0, pathEnd)
    .replace(/\.git$/i, "")
    .split("/")
    .filter((segment) => segment.length > 0);
  if (segments.length !== 2) {
    throw new GitHubRepoError(
      `TARGET_REPO_URL must point at a repository root like https://github.com/owner/repo (got "${sanitizeRepoUrl(repoUrl)}")`,
    );
  }
  return { owner: segments[0]!, repo: segments[1]! };
}

function sanitizeRepoUrl(repoUrl: string): string {
  return repoUrl.replace(/\/\/[^/\s@]+@/, "//[REDACTED]@");
}

export interface PullRequest {
  number: number;
  nodeId: string;
  htmlUrl: string;
  draft: boolean;
  state: string;
  head: string;
  base: string;
}

export interface CreatePullRequestInput {
  title: string;
  body: string;
  head: string;
  base: string;
  draft: boolean;
}

interface RawPullRequest {
  number?: number;
  node_id?: string;
  html_url?: string;
  draft?: boolean;
  state?: string;
  head?: { ref?: string };
  base?: { ref?: string };
}

interface RawErrorBody {
  message?: string;
}

function mapPullRequest(raw: RawPullRequest): PullRequest {
  if (typeof raw.number !== "number") {
    throw new GitHubApiError("GitHub pull request response had no number", 0);
  }
  return {
    number: raw.number,
    nodeId: raw.node_id ?? "",
    htmlUrl: raw.html_url ?? "",
    draft: raw.draft === true,
    state: raw.state ?? "open",
    head: raw.head?.ref ?? "",
    base: raw.base?.ref ?? "",
  };
}

export interface GitHubClientOptions {
  apiUrl: string;
  token: string;
  owner: string;
  repo: string;
  fetchImpl?: GitHubFetchLike;
}

const READY_MUTATION = [
  "mutation MarkReadyForReview($pullRequestId: ID!) {",
  "  markPullRequestReadyForReview(input: { pullRequestId: $pullRequestId }) {",
  "    pullRequest { number isDraft url }",
  "  }",
  "}",
].join("\n");

/** Minimal GitHub API client: draft PR lifecycle only. It has no merge call. */
export class GitHubClient {
  private readonly apiUrl: string;
  private readonly graphqlUrl: string;
  private readonly token: string;
  private readonly owner: string;
  private readonly repo: string;
  private readonly fetchImpl: GitHubFetchLike;

  constructor(options: GitHubClientOptions) {
    let apiUrl = options.apiUrl;
    while (apiUrl.endsWith("/")) {
      apiUrl = apiUrl.slice(0, -1);
    }
    this.apiUrl = apiUrl;
    this.graphqlUrl = this.apiUrl.endsWith("/api/v3")
      ? this.apiUrl.replace(/\/api\/v3$/, "/api/graphql")
      : `${this.apiUrl}/graphql`;
    this.token = options.token;
    this.owner = options.owner;
    this.repo = options.repo;
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  }

  private async request<T>(
    method: string,
    path: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const response = await this.fetchImpl(`${this.apiUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "night-crew",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) {
      let detail = "";
      try {
        const parsed = (await response.json()) as RawErrorBody;
        if (typeof parsed.message === "string") detail = parsed.message.slice(0, 200);
      } catch {
        detail = "";
      }
      throw new GitHubApiError(
        `GitHub ${method} ${path.split("?")[0]} failed with HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
        response.status,
      );
    }
    return (await response.json()) as T;
  }

  private repoPath(suffix: string): string {
    return `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}${suffix}`;
  }

  async findOpenPullRequest(head: string): Promise<PullRequest | undefined> {
    const query = `?state=open&head=${encodeURIComponent(`${this.owner}:${head}`)}&per_page=10`;
    const list = await this.request<RawPullRequest[]>(
      "GET",
      this.repoPath(`/pulls${query}`),
    );
    const match = (Array.isArray(list) ? list : []).find(
      (raw) =>
        raw.head?.ref === head && raw.state !== "closed" && typeof raw.number === "number",
    );
    return match ? mapPullRequest(match) : undefined;
  }

  async createDraftPullRequest(
    input: CreatePullRequestInput,
  ): Promise<PullRequest> {
    const raw = await this.request<RawPullRequest>(
      "POST",
      this.repoPath("/pulls"),
      {
        title: input.title,
        body: input.body,
        head: input.head,
        base: input.base,
        draft: input.draft,
      },
    );
    return mapPullRequest(raw);
  }

  /**
   * Mark a draft PR ready for review. GitHub's REST update endpoint ignores
   * `draft: false`, so this uses the GraphQL mutation and requires the PR's
   * node id.
   */
  async markReadyForReview(pr: PullRequest): Promise<PullRequest> {
    if (!pr.nodeId) {
      throw new GitHubApiError(
        `PR #${pr.number} has no node id; cannot mark it ready for review`,
        0,
      );
    }
    const response = await this.fetchImpl(this.graphqlUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
        "User-Agent": "night-crew",
      },
      body: JSON.stringify({
        query: READY_MUTATION,
        variables: { pullRequestId: pr.nodeId },
      }),
    });
    if (!response.ok) {
      throw new GitHubApiError(
        `GitHub GraphQL markReadyForReview failed with HTTP ${response.status}`,
        response.status,
      );
    }
    const parsed = (await response.json()) as {
      data?: {
        markPullRequestReadyForReview?: {
          pullRequest?: { number?: number; isDraft?: boolean; url?: string };
        };
      };
      errors?: Array<{ message?: string }>;
    };
    const firstError = parsed.errors?.[0]?.message;
    if (firstError) {
      throw new GitHubApiError(
        `GitHub markReadyForReview failed: ${firstError.slice(0, 200)}`,
        0,
      );
    }
    const updated =
      parsed.data?.markPullRequestReadyForReview?.pullRequest;
    if (!updated || updated.isDraft !== false) {
      throw new GitHubApiError(
        `GitHub did not confirm PR #${pr.number} is ready for review`,
        0,
      );
    }
    return {
      ...pr,
      draft: false,
      state: "open",
      htmlUrl: updated.url ?? pr.htmlUrl,
    };
  }

  async closePullRequest(prNumber: number): Promise<PullRequest> {
    const raw = await this.request<RawPullRequest>(
      "PATCH",
      this.repoPath(`/pulls/${prNumber}`),
      { state: "closed" },
    );
    return mapPullRequest(raw);
  }
}
