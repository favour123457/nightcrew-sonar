import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CrewConfig } from "../src/config.js";
import {
  GitHubApiError,
  GitHubClient,
  GitHubRepoError,
  parseGitHubRepo,
} from "../src/integrations/github.js";
import { Git, GitError, runCommand } from "../src/integrations/git.js";
import {
  buildPullRequestBody,
  buildPullRequestTitle,
  createGatekeeperHandlers,
  formatFailedConditions,
  type GatekeeperGitHub,
  type GatekeeperSonar,
  type PushConfirmer,
} from "../src/crew/gatekeeper.js";
import { createFixerHandlers, createTirionRunner } from "../src/crew/fixer.js";
import { JobStoppedError, runJob } from "../src/state/steps.js";
import { CrewStore } from "../src/state/store.js";
import type { JobState, SafeIssue } from "../src/state/types.js";
import type { QualityGateResult } from "../src/integrations/sonar.js";
import type { PullRequest } from "../src/integrations/github.js";
import { memoryLogger } from "./helpers/memory-logger.js";
import { createFakeRemoteGit } from "./helpers/fake-remote.js";

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "night-crew-gate-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.test",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.test",
  GIT_TERMINAL_PROMPT: "0",
};

async function git(args: string[], cwd: string): Promise<string> {
  const result = await runCommand("git", args, { cwd, env: GIT_ENV });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

async function makeOrigin(dir: string): Promise<string> {
  const origin = join(dir, "origin");
  mkdirSync(join(origin, "src"), { recursive: true });
  await git(["init", "-b", "main"], origin);
  writeFileSync(
    join(origin, "src", "app.js"),
    "export function f(x) {\n  return x == null ? 0 : x;\n}\n",
  );
  writeFileSync(join(origin, "src", "app.test.js"), "export const ok = true;\n");
  await git(["add", "."], origin);
  await git(["commit", "-m", "initial"], origin);
  return origin;
}

function makeConfig(
  dir: string,
  origin: string,
  tirionBin: string,
  overrides: Partial<CrewConfig> = {},
): CrewConfig {
  return {
    targetRepoUrl: origin,
    targetBaseBranch: "main",
    targetTestCommand: "true",
    sonarHostUrl: "https://sonarcloud.io",
    sonarOrg: "org",
    sonarProjectKey: "proj",
    sonarToken: "sonar-token-value",
    githubToken: "github-token-value",
    githubApiUrl: "https://api.github.com",
    gateMode: "pr",
    discordWebhookUrl: "",
    runHours: 6.5,
    pollMinutes: 15,
    maxAttemptsPerIssue: 3,
    maxFixesPerNight: 0,
    tirionBin,
    tirionAccess: "workspace",
    tirionPermissionMode: "auto-approve-ask",
    tirionTimeoutMs: 20_000,
    sonarAnalysisTimeoutMs: 1_000,
    sonarPollIntervalMs: 100,
    targetTestTimeoutMs: 5_000,
    cloneDir: join(dir, "clone"),
    runsDir: join(dir, "runs"),
    ...overrides,
  };
}

function makeIssue(): SafeIssue {
  return {
    key: "AX-1",
    rule: "S2259",
    type: "BUG",
    severity: "MAJOR",
    project: "proj",
    file: "src/app.js",
    line: 2,
    message: "Fix this null check",
    flows: [],
    estimatedFiles: ["src/app.js"],
  };
}

function writeFakeTirion(dir: string): string {
  const scriptPath = join(dir, "fake-tirion.mjs");
  const script = `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
let dir = process.cwd();
let out = null;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "-C") dir = args[i + 1];
  else if (args[i] === "--output-last-message") out = args[i + 1];
}
const app = join(dir, "src/app.js");
writeFileSync(app, readFileSync(app, "utf8").replace("x == null", "x === null"));
const test = join(dir, "src/app.test.js");
writeFileSync(test, readFileSync(test, "utf8") + "// tirion edit\\n");
if (out) writeFileSync(out, "fake tirion ok\\n");
process.exit(0);
`;
  writeFileSync(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}

interface FakeGitHubCall {
  method: string;
  args: unknown[];
}

function fakeGitHub(existing?: PullRequest): {
  github: GatekeeperGitHub;
  calls: FakeGitHubCall[];
} {
  const calls: FakeGitHubCall[] = [];
  const created: PullRequest = {
    number: 7,
    nodeId: "PR_node_7",
    htmlUrl: "https://github.test/o/r/pull/7",
    draft: true,
    state: "open",
    head: "night-crew/ax-1",
    base: "main",
  };
  const github: GatekeeperGitHub = {
    async findOpenPullRequest(head) {
      calls.push({ method: "findOpenPullRequest", args: [head] });
      return existing;
    },
    async createDraftPullRequest(input) {
      calls.push({ method: "createDraftPullRequest", args: [input] });
      return { ...created, head: input.head, base: input.base, draft: input.draft };
    },
    async markReadyForReview(pr) {
      calls.push({ method: "markReadyForReview", args: [pr.number] });
      return { ...pr, draft: false };
    },
    async closePullRequest(prNumber) {
      calls.push({ method: "closePullRequest", args: [prNumber] });
      return { ...created, number: prNumber, state: "closed" };
    },
  };
  return { github, calls };
}

const GATE_OK: QualityGateResult = {
  status: "OK",
  conditions: [{ metricKey: "new_bugs", status: "OK", actualValue: "0" }],
};

const GATE_ERROR: QualityGateResult = {
  status: "ERROR",
  conditions: [
    { metricKey: "new_bugs", status: "OK", actualValue: "0" },
    {
      metricKey: "new_coverage",
      status: "ERROR",
      actualValue: "42.0",
      comparator: "LT",
      errorThreshold: "80",
    },
  ],
};

function fakeSonar(result: QualityGateResult | Error): {
  sonar: GatekeeperSonar;
  calls: Array<{ ref: unknown; options: unknown }>;
} {
  const calls: Array<{ ref: unknown; options: unknown }> = [];
  const sonar: GatekeeperSonar = {
    async waitForAnalysis(ref, options) {
      calls.push({ ref, options });
      if (result instanceof Error) throw result;
      return result;
    },
  };
  return { sonar, calls };
}

interface PipelineFixture {
  dir: string;
  origin: string;
  config: CrewConfig;
  git: Git;
  remote: { branches: Set<string>; pushed: string[] };
  logger: ReturnType<typeof memoryLogger>;
}

async function fixture(
  overrides: Partial<CrewConfig> = {},
  existingPr?: PullRequest,
): Promise<PipelineFixture & ReturnType<typeof fakeGitHub>> {
  const dir = tempDir();
  const origin = await makeOrigin(dir);
  const config = makeConfig(dir, origin, writeFakeTirion(dir), overrides);
  const { git, remote } = createFakeRemoteGit(GIT_ENV);
  const logger = memoryLogger();
  const gh = fakeGitHub(existingPr);
  return { dir, origin, config, git, remote, logger, ...gh };
}

async function runPipeline(
  fx: PipelineFixture,
  gh: GatekeeperGitHub,
  sonar: GatekeeperSonar,
  options: { dryRun?: boolean; confirmPush?: PushConfirmer } = {},
): Promise<{ job: JobState; store: CrewStore }> {
  const store = new CrewStore(fx.dir);
  const tirion = createTirionRunner({ config: fx.config });
  const fixer = createFixerHandlers({
    config: fx.config,
    logger: fx.logger,
    git: fx.git,
    tirion,
  });
  const gatekeeper = createGatekeeperHandlers({
    config: fx.config,
    logger: fx.logger,
    git: fx.git,
    sonar,
    github: gh,
    dryRun: options.dryRun === true,
    confirmPush: options.confirmPush ?? (async () => true),
  });
  const result = await runJob(
    {
      store,
      logger: fx.logger,
      handlers: {
        claim: fixer.claim,
        branch: fixer.branch,
        fix: fixer.fix,
        test: gatekeeper.test,
        publish: gatekeeper.publish,
        "pull-request": gatekeeper["pull-request"],
      },
    },
    "AX-1",
    "night-crew/ax-1",
    makeIssue(),
  );
  return { job: result.job, store };
}

describe("parseGitHubRepo", () => {
  it("parses https, ssh, scp-like and credential URLs", () => {
    expect(parseGitHubRepo("https://github.com/acme/widgets.git")).toEqual({
      owner: "acme",
      repo: "widgets",
    });
    expect(parseGitHubRepo("https://github.com/acme/widgets")).toEqual({
      owner: "acme",
      repo: "widgets",
    });
    expect(parseGitHubRepo("https://x-access-token@github.com/acme/widgets.git")).toEqual({
      owner: "acme",
      repo: "widgets",
    });
    expect(parseGitHubRepo("git@github.com:acme/widgets.git")).toEqual({
      owner: "acme",
      repo: "widgets",
    });
    expect(parseGitHubRepo("ssh://git@github.com/acme/widgets.git")).toEqual({
      owner: "acme",
      repo: "widgets",
    });
  });

  it("rejects non-repo URLs without echoing credentials", () => {
    expect(() => parseGitHubRepo("https://github.com/acme")).toThrow(
      GitHubRepoError,
    );
    expect(() => parseGitHubRepo("not a url")).toThrow(GitHubRepoError);
    try {
      parseGitHubRepo("https://user:secret-pass@github.com/acme");
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toContain("secret-pass");
    }
  });
});

describe("GitHubClient", () => {
  function captureFetch(
    handler: (url: string, init: RequestInit) => { status?: number; body: unknown },
  ): { fetchImpl: (url: string, init?: RequestInit) => Promise<Response>; requests: Array<{ url: string; init: RequestInit }> } {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    return {
      requests,
      fetchImpl: async (url, init = {}) => {
        requests.push({ url, init });
        const reply = handler(url, init);
        return new Response(JSON.stringify(reply.body), {
          status: reply.status ?? 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    };
  }

  it("creates a draft PR with auth headers and no token in the URL", async () => {
    const { fetchImpl, requests } = captureFetch(() => ({
      status: 201,
      body: {
        number: 12,
        node_id: "PR_node_12",
        html_url: "https://github.test/o/r/pull/12",
        draft: true,
        state: "open",
        head: { ref: "night-crew/ax-1" },
        base: { ref: "main" },
      },
    }));
    const client = new GitHubClient({
      apiUrl: "https://api.github.com",
      token: "github-token-value",
      owner: "o",
      repo: "r",
      fetchImpl,
    });
    const pr = await client.createDraftPullRequest({
      title: "Fix AX-1: S2259",
      body: "body",
      head: "night-crew/ax-1",
      base: "main",
      draft: true,
    });
    expect(pr).toEqual({
      number: 12,
      nodeId: "PR_node_12",
      htmlUrl: "https://github.test/o/r/pull/12",
      draft: true,
      state: "open",
      head: "night-crew/ax-1",
      base: "main",
    });
    expect(requests[0]!.url).toBe("https://api.github.com/repos/o/r/pulls");
    expect(requests[0]!.init.method).toBe("POST");
    const headers = requests[0]!.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer github-token-value");
    expect(requests[0]!.url).not.toContain("github-token-value");
    expect(JSON.parse(String(requests[0]!.init.body))).toEqual({
      title: "Fix AX-1: S2259",
      body: "body",
      head: "night-crew/ax-1",
      base: "main",
      draft: true,
    });
  });

  it("finds an open PR for the branch and ignores other heads", async () => {
    const { fetchImpl, requests } = captureFetch(() => ({
      body: [
        { number: 3, node_id: "PR_node_3", state: "open", head: { ref: "other" } },
        {
          number: 4,
          node_id: "PR_node_4",
          html_url: "https://github.test/o/r/pull/4",
          draft: true,
          state: "open",
          head: { ref: "night-crew/ax-1" },
          base: { ref: "main" },
        },
      ],
    }));
    const client = new GitHubClient({
      apiUrl: "https://api.github.com",
      token: "t",
      owner: "o",
      repo: "r",
      fetchImpl,
    });
    const pr = await client.findOpenPullRequest("night-crew/ax-1");
    expect(pr?.number).toBe(4);
    expect(requests[0]!.url).toContain("state=open");
    expect(requests[0]!.url).toContain("head=o%3Anight-crew%2Fax-1");
  });

  it("marks a draft ready through the GraphQL mutation using the node id", async () => {
    const { fetchImpl, requests } = captureFetch(() => ({
      body: {
        data: {
          markPullRequestReadyForReview: {
            pullRequest: { number: 7, isDraft: false, url: "https://github.test/o/r/pull/7" },
          },
        },
      },
    }));
    const client = new GitHubClient({
      apiUrl: "https://api.github.com",
      token: "t",
      owner: "o",
      repo: "r",
      fetchImpl,
    });
    const pr: PullRequest = {
      number: 7,
      nodeId: "PR_node_7",
      htmlUrl: "https://github.test/o/r/pull/7",
      draft: true,
      state: "open",
      head: "night-crew/ax-1",
      base: "main",
    };
    const updated = await client.markReadyForReview(pr);
    expect(updated.draft).toBe(false);
    expect(requests[0]!.url).toBe("https://api.github.com/graphql");
    const body = JSON.parse(String(requests[0]!.init.body)) as {
      query: string;
      variables: { pullRequestId: string };
    };
    expect(body.query).toContain("markPullRequestReadyForReview");
    expect(body.variables.pullRequestId).toBe("PR_node_7");
  });

  it("maps enterprise GraphQL URL and reports GraphQL errors", async () => {
    const { fetchImpl, requests } = captureFetch(() => ({
      body: { errors: [{ message: "Resource not accessible by integration" }] },
    }));
    const client = new GitHubClient({
      apiUrl: "https://github.enterprise.test/api/v3",
      token: "t",
      owner: "o",
      repo: "r",
      fetchImpl,
    });
    await expect(
      client.markReadyForReview({
        number: 1,
        nodeId: "N1",
        htmlUrl: "",
        draft: true,
        state: "open",
        head: "h",
        base: "b",
      }),
    ).rejects.toThrow(/Resource not accessible/);
    expect(requests[0]!.url).toBe("https://github.enterprise.test/api/graphql");
  });

  it("refuses to mark ready without a node id or when still draft", async () => {
    const { fetchImpl } = captureFetch(() => ({
      body: {
        data: { markPullRequestReadyForReview: { pullRequest: { number: 1, isDraft: true } } },
      },
    }));
    const client = new GitHubClient({
      apiUrl: "https://api.github.com",
      token: "t",
      owner: "o",
      repo: "r",
      fetchImpl,
    });
    await expect(
      client.markReadyForReview({
        number: 1,
        nodeId: "",
        htmlUrl: "",
        draft: true,
        state: "open",
        head: "h",
        base: "b",
      }),
    ).rejects.toThrow(/no node id/);
    await expect(
      client.markReadyForReview({
        number: 1,
        nodeId: "N1",
        htmlUrl: "",
        draft: true,
        state: "open",
        head: "h",
        base: "b",
      }),
    ).rejects.toThrow(/did not confirm/);
  });

  it("closes a PR with PATCH state=closed and surfaces API errors without secrets", async () => {
    const { fetchImpl, requests } = captureFetch((_url, init) => {
      if (init.method === "PATCH") {
        return {
          body: {
            number: 7,
            node_id: "PR_node_7",
            html_url: "https://github.test/o/r/pull/7",
            draft: true,
            state: "closed",
            head: { ref: "night-crew/ax-1" },
            base: { ref: "main" },
          },
        };
      }
      return { status: 401, body: { message: "Bad credentials" } };
    });
    const client = new GitHubClient({
      apiUrl: "https://api.github.com",
      token: "super-secret-token",
      owner: "o",
      repo: "r",
      fetchImpl,
    });
    const closed = await client.closePullRequest(7);
    expect(closed.state).toBe("closed");
    expect(requests[0]!.init.method).toBe("PATCH");
    expect(JSON.parse(String(requests[0]!.init.body))).toEqual({ state: "closed" });
    await expect(client.findOpenPullRequest("h")).rejects.toThrow(
      /HTTP 401: Bad credentials/,
    );
    await expect(client.findOpenPullRequest("h")).rejects.not.toThrow(
      /super-secret-token/,
    );
    expect(Object.getOwnPropertyNames(GitHubClient.prototype).some((name) =>
      /merge/i.test(name),
    )).toBe(false);
  });
});

describe("gatekeeper helpers", () => {
  it("formats failed gate conditions and PR text", () => {
    expect(formatFailedConditions(GATE_ERROR)).toBe(
      "new_coverage 42.0LT80 (ERROR)",
    );
    expect(formatFailedConditions(GATE_OK)).toBe("");
    expect(buildPullRequestTitle(makeIssue(), "AX-1")).toBe("Fix AX-1: S2259");
    const config = makeConfig("/tmp/x", "/tmp/origin", "tirion");
    const body = buildPullRequestBody(makeIssue(), "AX-1", config);
    expect(body).toContain("AX-1");
    expect(body).toContain("src/app.js:2");
    expect(body).toContain("never merged automatically");
  });
});

describe("Gatekeeper pipeline (GATE_MODE=pr)", () => {
  it("opens a draft PR, waits for the PR gate and marks ready when tests and gate pass", async () => {
    const fx = await fixture();
    const { sonar, calls: sonarCalls } = fakeSonar(GATE_OK);
    const { job } = await runPipeline(fx, fx.github, sonar);

    expect(job.status).toBe("done");
    expect(fx.remote.pushed).toEqual(["night-crew/ax-1"]);
    expect(fx.remote.branches.has("night-crew/ax-1")).toBe(true);
    const createCall = fx.calls.find((c) => c.method === "createDraftPullRequest");
    expect(createCall).toBeDefined();
    const input = createCall!.args[0] as { draft: boolean; head: string; base: string; title: string };
    expect(input.draft).toBe(true);
    expect(input.head).toBe("night-crew/ax-1");
    expect(input.base).toBe("main");
    expect(input.title).toBe("Fix AX-1: S2259");
    expect(sonarCalls).toEqual([
      {
        ref: { pullRequest: "7" },
        options: { timeoutMs: 1_000, pollIntervalMs: 100 },
      },
    ]);
    expect(fx.calls.map((c) => c.method)).toContain("markReadyForReview");
    expect(fx.calls.map((c) => c.method)).not.toContain("closePullRequest");
    const prStep = job.steps[5]!;
    expect(prStep.data?.ready).toBe(true);
    expect(prStep.data?.prNumber).toBe(7);
    expect(prStep.data?.gateStatus).toBe("OK");
    expect(
      fx.logger.lines.some((line) =>
        line.includes("marked PR #7 ready for review"),
      ),
    ).toBe(true);
    expect(fx.logger.lines.some((line) => line.startsWith("[Gatekeeper] AX-1: target tests passed"))).toBe(true);
  });

  it("closes the draft PR and deletes the branch when the quality gate fails", async () => {
    const fx = await fixture();
    const { sonar } = fakeSonar(GATE_ERROR);
    const { job, store } = await runPipeline(fx, fx.github, sonar);

    expect(job.status).toBe("discarded");
    expect(job.reason).toContain("quality gate ERROR on PR #7");
    expect(job.reason).toContain("new_coverage");
    expect(job.reason).toContain("closed PR #7");
    expect(job.reason).toContain("deleted remote branch night-crew/ax-1");
    expect(fx.remote.branches.has("night-crew/ax-1")).toBe(false);
    expect(fx.calls.map((c) => c.method)).toEqual([
      "findOpenPullRequest",
      "createDraftPullRequest",
      "closePullRequest",
    ]);
    expect(fx.calls.map((c) => c.method)).not.toContain("markReadyForReview");
    expect(job.steps[5]!.data?.gateStatus).toBe("ERROR");
    expect(job.steps[5]!.data?.deletedBranch).toBe(true);
    expect(store.readJob("AX-1")?.reason).toContain("quality gate ERROR");
    expect(
      fx.logger.lines.some((line) => line.includes("closed PR #7")),
    ).toBe(true);
    expect(
      fx.logger.lines.some((line) =>
        line.includes("deleted remote branch night-crew/ax-1"),
      ),
    ).toBe(true);
  });

  it("closes the PR and deletes the branch when Sonar analysis never finishes", async () => {
    const fx = await fixture();
    const { sonar } = fakeSonar(new Error("SonarQube analysis for PR 7 did not finish within 1000 ms"));
    const { job } = await runPipeline(fx, fx.github, sonar);

    expect(job.status).toBe("discarded");
    expect(job.reason).toContain("SonarQube analysis of PR #7 did not complete");
    expect(fx.calls.map((c) => c.method)).toContain("closePullRequest");
    expect(fx.remote.branches.has("night-crew/ax-1")).toBe(false);
  });

  it("reuses an existing open PR instead of opening a second one", async () => {
    const fx = await fixture({}, {
      number: 9,
      nodeId: "PR_node_9",
      htmlUrl: "https://github.test/o/r/pull/9",
      draft: true,
      state: "open",
      head: "night-crew/ax-1",
      base: "main",
    });
    const { sonar, calls: sonarCalls } = fakeSonar(GATE_OK);
    const { job } = await runPipeline(fx, fx.github, sonar);

    expect(job.status).toBe("done");
    expect(fx.calls.map((c) => c.method)).not.toContain("createDraftPullRequest");
    expect(fx.calls.map((c) => c.method)).toContain("markReadyForReview");
    expect(sonarCalls[0]!.ref).toEqual({ pullRequest: "9" });
    expect(job.steps[5]!.data?.prNumber).toBe(9);
  });

  it("fails the test step and pushes nothing when target tests fail", async () => {
    const fx = await fixture({ targetTestCommand: "exit 3" });
    const { sonar, calls: sonarCalls } = fakeSonar(GATE_OK);
    await expect(runPipeline(fx, fx.github, sonar)).rejects.toThrow(
      /target tests failed \(exit 3\)/,
    );
    const job = new CrewStore(fx.dir).readJob("AX-1")!;

    expect(job.status).toBe("failed");
    expect(job.reason).toContain("target tests failed (exit 3)");
    expect(job.steps[3]!.status).toBe("failed");
    expect(job.steps[4]!.status).toBe("pending");
    expect(fx.remote.pushed).toEqual([]);
    expect(fx.calls).toEqual([]);
    expect(sonarCalls).toEqual([]);
  });

  it("fails the test step when TARGET_TEST_COMMAND is not configured", async () => {
    const fx = await fixture({ targetTestCommand: "   " });
    const { sonar } = fakeSonar(GATE_OK);
    await expect(runPipeline(fx, fx.github, sonar)).rejects.toThrow(
      /TARGET_TEST_COMMAND is not configured/,
    );
    const job = new CrewStore(fx.dir).readJob("AX-1")!;
    expect(job.status).toBe("failed");
    expect(job.reason).toContain("TARGET_TEST_COMMAND is not configured");
    expect(fx.remote.pushed).toEqual([]);
  });

  it("runs target tests without crew secrets in the environment", async () => {
    const previous = process.env.SONAR_TOKEN;
    process.env.SONAR_TOKEN = "secret-sonar-value";
    try {
      const fx = await fixture({
        targetTestCommand: 'test -z "$SONAR_TOKEN" && test -z "$GITHUB_TOKEN"',
      });
      const { sonar } = fakeSonar(GATE_OK);
      const { job } = await runPipeline(fx, fx.github, sonar);
      expect(job.status).toBe("done");
    } finally {
      if (previous === undefined) delete process.env.SONAR_TOKEN;
      else process.env.SONAR_TOKEN = previous;
    }
  });

  it("dry-run pushes nothing, opens no PR and waits for no Sonar analysis", async () => {
    const fx = await fixture();
    const { sonar, calls: sonarCalls } = fakeSonar(GATE_OK);
    const { job } = await runPipeline(fx, fx.github, sonar, { dryRun: true });

    expect(job.status).toBe("done");
    expect(fx.remote.pushed).toEqual([]);
    expect(fx.remote.branches.size).toBe(0);
    expect(fx.calls).toEqual([]);
    expect(sonarCalls).toEqual([]);
    expect(job.steps[4]!.data?.pushed).toBe(false);
    expect(job.steps[5]!.data?.dryRun).toBe(true);
    expect(
      fx.logger.lines.some((line) =>
        line.includes("dry-run: would push branch night-crew/ax-1"),
      ),
    ).toBe(true);
    expect(
      fx.logger.lines.some((line) =>
        line.includes("dry-run: would open a draft PR"),
      ),
    ).toBe(true);
  });

  it("refuses to open a PR when the test step is not recorded as passed", async () => {
    const fx = await fixture();
    const { sonar } = fakeSonar(GATE_OK);
    const gatekeeper = createGatekeeperHandlers({
      config: fx.config,
      logger: fx.logger,
      git: fx.git,
      sonar,
      github: fx.github,
      confirmPush: async () => true,
    });
    const job: JobState = {
      version: 1,
      issueKey: "AX-1",
      issue: makeIssue(),
      branch: "night-crew/ax-1",
      status: "in_progress",
      currentStep: 6,
      attempts: 0,
      steps: [
        { name: "claim", status: "done", attempts: 1 },
        { name: "branch", status: "done", attempts: 1 },
        { name: "fix", status: "done", attempts: 1 },
        { name: "test", status: "done", attempts: 1, data: { passed: false } },
        { name: "publish", status: "done", attempts: 1 },
        { name: "pull-request", status: "in_progress", attempts: 1 },
      ],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const error = await Promise.resolve(
      gatekeeper["pull-request"]({
        job,
        step: job.steps[5]!,
        stepNumber: 6,
        totalSteps: 6,
        logger: fx.logger,
        save: () => {},
      }),
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(JobStoppedError);
    expect((error as JobStoppedError).status).toBe("discarded");
    expect((error as JobStoppedError).reason).toContain("target tests did not pass");
    expect(fx.calls).toEqual([]);
  });

  it("never touches the base branch: main still points at the original commit", async () => {
    const fx = await fixture();
    const before = await git(["rev-parse", "main"], fx.origin);
    const { sonar } = fakeSonar(GATE_OK);
    await runPipeline(fx, fx.github, sonar);
    const after = await git(["rev-parse", "main"], fx.origin);
    expect(after).toBe(before);
    expect(fx.remote.pushed).toEqual(["night-crew/ax-1"]);
    expect(fx.remote.pushed).not.toContain("main");
    await expect(
      fx.git.pushBranch(fx.config.cloneDir, "main", "main"),
    ).rejects.toThrow(/base branch/);
  });
});

describe("Gatekeeper pipeline (GATE_MODE=branch)", () => {
  it("waits for the branch gate and opens no PR when it passes", async () => {
    const fx = await fixture({ gateMode: "branch" });
    const { sonar, calls: sonarCalls } = fakeSonar(GATE_OK);
    const { job } = await runPipeline(fx, fx.github, sonar);

    expect(job.status).toBe("done");
    expect(fx.remote.pushed).toEqual(["night-crew/ax-1"]);
    expect(fx.calls).toEqual([]);
    expect(sonarCalls[0]!.ref).toEqual({ branch: "night-crew/ax-1" });
    expect(job.steps[5]!.data?.gateMode).toBe("branch");
    expect(
      fx.logger.lines.some((line) =>
        line.includes("GATE_MODE=branch, no PR opened"),
      ),
    ).toBe(true);
  });

  it("deletes the remote branch when the branch gate fails", async () => {
    const fx = await fixture({ gateMode: "branch" });
    const { sonar } = fakeSonar(GATE_ERROR);
    const { job } = await runPipeline(fx, fx.github, sonar);

    expect(job.status).toBe("discarded");
    expect(job.reason).toContain("quality gate ERROR on branch night-crew/ax-1");
    expect(fx.remote.branches.has("night-crew/ax-1")).toBe(false);
    expect(fx.calls).toEqual([]);
  });
});

describe("Gatekeeper failure cleanup resilience", () => {
  it("records the reason even when closing the PR and deleting the branch fail", async () => {
    const fx = await fixture();
    const failingGitHub: GatekeeperGitHub = {
      findOpenPullRequest: async () => undefined,
      createDraftPullRequest: async () => ({
        number: 7,
        nodeId: "PR_node_7",
        htmlUrl: "https://github.test/o/r/pull/7",
        draft: true,
        state: "open",
        head: "night-crew/ax-1",
        base: "main",
      }),
      markReadyForReview: async () => {
        throw new Error("should not be called");
      },
      closePullRequest: async () => {
        throw new Error("close exploded");
      },
    };
    const originalDelete = fx.git.deleteRemoteBranch.bind(fx.git);
    fx.git.deleteRemoteBranch = async () => {
      throw new Error("delete exploded");
    };
    const { sonar } = fakeSonar(GATE_ERROR);
    const { job } = await runPipeline(fx, failingGitHub, sonar);

    expect(job.status).toBe("discarded");
    expect(job.reason).toContain("quality gate ERROR on PR #7");
    expect(job.reason).toContain("failed to close PR #7");
    expect(job.reason).toContain("failed to delete remote branch night-crew/ax-1");
    expect(
      fx.logger.lines.some((line) => line.includes("close exploded")),
    ).toBe(true);
    expect(
      fx.logger.lines.some((line) => line.includes("delete exploded")),
    ).toBe(true);
    expect(originalDelete).toBeTypeOf("function");
  });

  it("fails publish when there is no commit ahead of the base branch", async () => {
    const fx = await fixture();
    const gatekeeper = createGatekeeperHandlers({
      config: fx.config,
      logger: fx.logger,
      git: fx.git,
      sonar: fakeSonar(GATE_OK).sonar,
      github: fx.github,
      confirmPush: async () => true,
    });
    await fx.git.ensureClone(fx.config.targetRepoUrl, fx.config.cloneDir, "main");
    const job: JobState = {
      version: 1,
      issueKey: "AX-1",
      branch: "night-crew/ax-1",
      status: "in_progress",
      currentStep: 5,
      attempts: 0,
      steps: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    await expect(
      Promise.resolve(
        gatekeeper.publish({
          job,
          step: { name: "publish", status: "in_progress", attempts: 1 },
          stepNumber: 5,
          totalSteps: 6,
          logger: fx.logger,
          save: () => {},
        }),
      ),
    ).rejects.toThrow(/nothing to publish/);
    await expect(
      Promise.resolve(
        gatekeeper.publish({
          job: { ...job, branch: "main" },
          step: { name: "publish", status: "in_progress", attempts: 1 },
          stepNumber: 5,
          totalSteps: 6,
          logger: fx.logger,
          save: () => {},
        }),
      ),
    ).rejects.toThrow(/base branch/);
  });

  it("prints the repo and branch and pushes nothing when the confirmation is declined", async () => {
    const fx = await fixture();
    const { sonar } = fakeSonar(GATE_OK);
    const seen: Parameters<PushConfirmer>[0][] = [];
    const confirmPush: PushConfirmer = async (request) => {
      seen.push(request);
      return false;
    };
    await expect(
      runPipeline(fx, fx.github, sonar, { confirmPush }),
    ).rejects.toThrow(/declined; nothing was pushed/);
    expect(seen).toEqual([
      {
        issueKey: "AX-1",
        repoUrl: fx.config.targetRepoUrl,
        branch: "night-crew/ax-1",
        baseBranch: "main",
      },
    ]);
    expect(fx.remote.pushed).toEqual([]);
    expect(fx.calls).toEqual([]);
    const job = new CrewStore(fx.dir).readJob("AX-1")!;
    expect(job.status).toBe("failed");
    expect(job.steps[4]!.status).toBe("failed");
    expect(
      fx.logger.lines.some((line) =>
        line.includes(
          `about to push branch night-crew/ax-1 to repo ${fx.config.targetRepoUrl}`,
        ),
      ),
    ).toBe(true);
  });
});
