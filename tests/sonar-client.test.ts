import { describe, expect, it } from "vitest";
import {
  SonarAnalysisTimeoutError,
  SonarApiError,
  SonarClient,
  sonarAuthHeader,
  type FetchLike,
  type SonarClientOptions,
} from "../src/integrations/sonar.js";

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

interface Call {
  url: string;
  init?: RequestInit;
}

function makeClient(
  fetchImpl: FetchLike,
  extra: Partial<SonarClientOptions> = {},
) {
  const sleeps: number[] = [];
  const retries: Array<{
    attempt: number;
    delayMs: number;
    status: number;
    path: string;
  }> = [];
  const client = new SonarClient({
    hostUrl: "https://sonar.example.test/",
    token: "sonar-secret-value",
    organization: "example-org",
    projectKey: "example-key",
    fetchImpl,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    retryBaseMs: 100,
    onRetry: (info) => retries.push(info),
    ...extra,
  });
  return { client, sleeps, retries };
}

describe("sonarAuthHeader", () => {
  it("encodes the token as Basic auth with an empty password", () => {
    expect(sonarAuthHeader("sample-token")).toBe(
      `Basic ${Buffer.from("sample-token:", "utf8").toString("base64")}`,
    );
  });
});

describe("SonarClient.fetchOpenIssues", () => {
  it("paginates, sends auth and filters, and normalizes issues and flows", async () => {
    const calls: Call[] = [];
    const pages: Record<string, unknown> = {
      "1": {
        total: 3,
        p: 1,
        ps: 500,
        issues: [
          {
            key: "AX-1",
            rule: "typescript:S1234",
            type: "code_smell",
            severity: "major",
            component: "example-key:src/a.ts",
            project: "example-key",
            line: 12,
            message: "Remove this duplicated block.",
            flows: [
              {
                locations: [
                  {
                    component: "example-key:src/b.ts",
                    textRange: { startLine: 4, endLine: 6 },
                  },
                  { component: "example-key:src/a.ts" },
                ],
              },
            ],
          },
          {
            key: "AX-2",
            rule: "typescript:S4321",
            type: "BUG",
            severity: "MINOR",
            component: "example-key:src/c.ts",
            message: "Fix this condition.",
          },
        ],
      },
      "2": {
        total: 3,
        p: 2,
        ps: 500,
        issues: [
          {
            key: "AX-3",
            rule: "typescript:S9999",
            type: "VULNERABILITY",
            severity: "CRITICAL",
            component: "example-key:src/d.ts",
            line: 1,
            message: "Fix this vulnerability.",
          },
        ],
      },
    };
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({ url, init });
      const page = new URL(url).searchParams.get("p") ?? "1";
      return jsonResponse(pages[page]);
    };

    const { client, sleeps } = makeClient(fetchImpl);
    const issues = await client.fetchOpenIssues();

    expect(sleeps).toEqual([]);
    expect(calls).toHaveLength(2);
    const firstUrl = new URL(calls[0]!.url);
    expect(firstUrl.pathname).toBe("/api/issues/search");
    expect(firstUrl.searchParams.get("organization")).toBe("example-org");
    expect(firstUrl.searchParams.get("componentKeys")).toBe("example-key");
    expect(firstUrl.searchParams.get("resolved")).toBe("false");
    expect(firstUrl.searchParams.get("types")).toBe(
      "BUG,CODE_SMELL,VULNERABILITY",
    );
    expect(firstUrl.searchParams.get("ps")).toBe("500");
    expect(firstUrl.searchParams.get("p")).toBe("1");
    expect(new URL(calls[1]!.url).searchParams.get("p")).toBe("2");
    expect(calls[0]!.url).not.toContain("sonar-secret-value");

    const headers = calls[0]!.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(sonarAuthHeader("sonar-secret-value"));

    expect(issues).toHaveLength(3);
    expect(issues[0]).toEqual({
      key: "AX-1",
      rule: "typescript:S1234",
      type: "CODE_SMELL",
      severity: "MAJOR",
      project: "example-key",
      file: "src/a.ts",
      line: 12,
      message: "Remove this duplicated block.",
      flows: [
        [
          { file: "src/b.ts", line: 4 },
          { file: "src/a.ts" },
        ],
      ],
    });
    expect(issues[1]?.file).toBe("src/c.ts");
    expect(issues[1]?.flows).toEqual([]);
    expect(issues[2]?.key).toBe("AX-3");
  });

  it("stops on an empty page even when total is larger", async () => {
    const calls: Call[] = [];
    const fetchImpl: FetchLike = async (url) => {
      calls.push({ url });
      return jsonResponse({ total: 5, p: 1, ps: 500, issues: [] });
    };
    const { client } = makeClient(fetchImpl);
    await expect(client.fetchOpenIssues()).resolves.toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("does not retry a 401 and never puts the token in the error", async () => {
    const calls: Call[] = [];
    const fetchImpl: FetchLike = async (url) => {
      calls.push({ url });
      return jsonResponse({ errors: [{ msg: "Unauthorized" }] }, 401);
    };
    const { client, sleeps } = makeClient(fetchImpl);
    await expect(client.fetchOpenIssues()).rejects.toMatchObject({
      name: "SonarApiError",
      status: 401,
    });
    expect(calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
    try {
      await client.fetchOpenIssues();
    } catch (error) {
      expect((error as Error).message).not.toContain("sonar-secret-value");
    }
  });

  it("backs off on HTTP 429 using Retry-After", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({}, 429, { "retry-after": "2" });
      }
      return jsonResponse({ total: 0, issues: [] });
    };
    const { client, sleeps, retries } = makeClient(fetchImpl);
    await expect(client.fetchOpenIssues()).resolves.toEqual([]);
    expect(calls).toBe(2);
    expect(sleeps).toEqual([2000]);
    expect(retries).toEqual([
      { attempt: 1, delayMs: 2000, status: 429, path: "/api/issues/search" },
    ]);
  });

  it("retries transient network failures before giving up", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      if (calls === 1) throw new TypeError("fetch failed");
      return jsonResponse({ total: 0, issues: [] });
    };
    const { client, sleeps, retries } = makeClient(fetchImpl);
    await expect(client.fetchOpenIssues()).resolves.toEqual([]);
    expect(calls).toBe(2);
    expect(sleeps).toEqual([100]);
    expect(retries).toEqual([
      { attempt: 1, delayMs: 100, status: 0, path: "/api/issues/search" },
    ]);
  });

  it("retries 5xx with exponential backoff and then gives up", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      if (calls <= 2) return jsonResponse({}, 503);
      return jsonResponse({ total: 0, issues: [] });
    };
    const recovered = makeClient(fetchImpl);
    await expect(recovered.client.fetchOpenIssues()).resolves.toEqual([]);
    expect(recovered.sleeps).toEqual([100, 200]);
    expect(recovered.retries.map((r) => r.status)).toEqual([503, 503]);

    const failing: FetchLike = async () => jsonResponse({}, 503);
    const failed = makeClient(failing);
    await expect(failed.client.fetchOpenIssues()).rejects.toBeInstanceOf(
      SonarApiError,
    );
    expect(failed.sleeps).toEqual([100, 200, 400]);
    expect(failed.retries).toHaveLength(3);
  });
});

describe("SonarClient.getQualityGateStatus", () => {
  it("asks for a branch or a pull request and maps conditions", async () => {
    const urls: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      urls.push(url);
      return jsonResponse({
        projectStatus: {
          status: "ERROR",
          conditions: [
            {
              metricKey: "new_coverage",
              status: "ERROR",
              actualValue: "42.0",
              comparator: "LT",
              errorThreshold: "80",
            },
          ],
        },
      });
    };
    const { client } = makeClient(fetchImpl);

    const branchResult = await client.getQualityGateStatus({
      branch: "night-crew/AX-1",
    });
    expect(branchResult).toEqual({
      status: "ERROR",
      conditions: [
        {
          metricKey: "new_coverage",
          status: "ERROR",
          actualValue: "42.0",
          comparator: "LT",
          errorThreshold: "80",
        },
      ],
    });
    const branchUrl = new URL(urls[0]!);
    expect(branchUrl.pathname).toBe("/api/qualitygates/project_status");
    expect(branchUrl.searchParams.get("projectKey")).toBe("example-key");
    expect(branchUrl.searchParams.get("branch")).toBe("night-crew/AX-1");
    expect(branchUrl.searchParams.has("pullRequest")).toBe(false);

    await client.getQualityGateStatus({ pullRequest: "7" });
    const prUrl = new URL(urls[1]!);
    expect(prUrl.searchParams.get("pullRequest")).toBe("7");
    expect(prUrl.searchParams.has("branch")).toBe(false);
  });

  it("treats a 404 (not analyzed yet) as NONE", async () => {
    const fetchImpl: FetchLike = async () => jsonResponse({}, 404);
    const { client } = makeClient(fetchImpl);
    await expect(
      client.getQualityGateStatus({ branch: "night-crew/AX-1" }),
    ).resolves.toEqual({ status: "NONE", conditions: [] });
  });

  it("maps an unknown status to NONE", async () => {
    const fetchImpl: FetchLike = async () =>
      jsonResponse({ projectStatus: { status: "PENDING" } });
    const { client } = makeClient(fetchImpl);
    await expect(
      client.getQualityGateStatus({ pullRequest: "7" }),
    ).resolves.toEqual({ status: "NONE", conditions: [] });
  });
});

describe("SonarClient.waitForAnalysis", () => {
  it("polls until the gate reports OK", async () => {
    let clock = 0;
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      if (calls < 3) return jsonResponse({ projectStatus: { status: "NONE" } });
      return jsonResponse({ projectStatus: { status: "OK", conditions: [] } });
    };
    const sleeps: number[] = [];
    const { client } = makeClient(fetchImpl, {
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });
    const result = await client.waitForAnalysis(
      { pullRequest: "7" },
      { timeoutMs: 10_000, pollIntervalMs: 1000 },
    );
    expect(result.status).toBe("OK");
    expect(calls).toBe(3);
    expect(sleeps).toEqual([1000, 1000]);
  });

  it("keeps polling after a transient network failure", async () => {
    let clock = 0;
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      if (calls === 1) throw new TypeError("fetch failed");
      return jsonResponse({ projectStatus: { status: "OK", conditions: [] } });
    };
    const sleeps: number[] = [];
    const { client } = makeClient(fetchImpl, {
      maxRetries: 0,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });
    const result = await client.waitForAnalysis(
      { pullRequest: "7" },
      { timeoutMs: 10_000, pollIntervalMs: 1000 },
    );
    expect(result.status).toBe("OK");
    expect(calls).toBe(2);
    expect(sleeps).toEqual([1000]);
  });

  it("throws SonarAnalysisTimeoutError when the analysis never finishes", async () => {
    let clock = 0;
    const fetchImpl: FetchLike = async () =>
      jsonResponse({ projectStatus: { status: "NONE" } });
    const sleeps: number[] = [];
    const { client } = makeClient(fetchImpl, {
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });
    await expect(
      client.waitForAnalysis(
        { branch: "night-crew/AX-1" },
        { timeoutMs: 2500, pollIntervalMs: 1000 },
      ),
    ).rejects.toBeInstanceOf(SonarAnalysisTimeoutError);
    expect(sleeps).toEqual([1000, 1000, 500]);
  });

  it("does not swallow a real API error while polling", async () => {
    const fetchImpl: FetchLike = async () => jsonResponse({}, 401);
    const { client } = makeClient(fetchImpl);
    await expect(
      client.waitForAnalysis(
        { branch: "night-crew/AX-1" },
        { timeoutMs: 1000, pollIntervalMs: 10 },
      ),
    ).rejects.toMatchObject({ name: "SonarApiError", status: 401 });
  });
});
