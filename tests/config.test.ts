import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  collectSecrets,
  ConfigError,
  loadConfig,
  parseDotEnv,
  sanitizedChildEnv,
} from "../src/config.js";

const BASE_ENV: NodeJS.ProcessEnv = {
  TARGET_REPO_URL: "https://github.com/example/target.git",
  SONAR_ORG: "example-org",
  SONAR_PROJECT_KEY: "example-key",
  SONAR_TOKEN: "sonar-secret-value",
  GITHUB_TOKEN: "github-secret-value",
};

describe("parseDotEnv", () => {
  it("parses comments, blanks, quotes and values with =", () => {
    const parsed = parseDotEnv(
      [
        "# comment",
        "",
        "A=plain",
        'B="quoted value"',
        "C='single quoted'",
        "D=https://example.test/?x=1",
        "not-a-pair",
      ].join("\n"),
    );
    expect(parsed).toEqual({
      A: "plain",
      B: "quoted value",
      C: "single quoted",
      D: "https://example.test/?x=1",
    });
  });
});

describe("loadConfig", () => {
  it("applies documented defaults", () => {
    const config = loadConfig(BASE_ENV);
    expect(config.targetBaseBranch).toBe("main");
    expect(config.sonarHostUrl).toBe("https://sonarcloud.io");
    expect(config.gateMode).toBe("pr");
    expect(config.runHours).toBe(6.5);
    expect(config.pollMinutes).toBe(15);
    expect(config.maxAttemptsPerIssue).toBe(3);
    expect(config.maxFixesPerNight).toBe(0);
    expect(config.tirionBin).toBe("tirion");
    expect(config.cloneDir).toBe(resolve("var/clones/target"));
    expect(config.runsDir).toBe(resolve("runs"));
    expect(config.cloneDir.startsWith("/") || /^[A-Za-z]:\\/.test(config.cloneDir)).toBe(
      true,
    );
    expect(config.githubApiUrl).toBe("https://api.github.com");
    expect(config.sonarAnalysisTimeoutMs).toBe(600_000);
    expect(config.sonarPollIntervalMs).toBe(15_000);
    expect(config.targetTestTimeoutMs).toBe(600_000);
  });

  it("reads explicit overrides and strips trailing slashes from Sonar host", () => {
    const config = loadConfig({
      ...BASE_ENV,
      TARGET_BASE_BRANCH: "develop",
      SONAR_HOST_URL: "https://sonar.example.test/",
      GATE_MODE: "branch",
      RUN_HOURS: "2",
      POLL_MINUTES: "5",
      MAX_ATTEMPTS_PER_ISSUE: "4",
      MAX_FIXES_PER_NIGHT: "1",
      TARGET_TEST_COMMAND: "npm run test:ci",
      GITHUB_API_URL: "https://github.example.test/api/",
      SONAR_ANALYSIS_TIMEOUT_MS: "120000",
      SONAR_POLL_INTERVAL_MS: "2500",
      TARGET_TEST_TIMEOUT_MS: "90000",
    });
    expect(config.targetBaseBranch).toBe("develop");
    expect(config.sonarHostUrl).toBe("https://sonar.example.test");
    expect(config.gateMode).toBe("branch");
    expect(config.runHours).toBe(2);
    expect(config.pollMinutes).toBe(5);
    expect(config.maxAttemptsPerIssue).toBe(4);
    expect(config.maxFixesPerNight).toBe(1);
    expect(config.targetTestCommand).toBe("npm run test:ci");
    expect(config.githubApiUrl).toBe("https://github.example.test/api");
    expect(config.sonarAnalysisTimeoutMs).toBe(120_000);
    expect(config.sonarPollIntervalMs).toBe(2500);
    expect(config.targetTestTimeoutMs).toBe(90_000);
  });

  it("resolves relative clone, runs and tirion paths against the project root", () => {
    const root = resolve("/tmp/night-crew-project");
    const config = loadConfig(
      {
        ...BASE_ENV,
        CREW_CLONE_DIR: "var/clones/target",
        RUNS_DIR: "runs",
        TIRION_BIN: "./bin/tirion",
      },
      root,
    );
    expect(config.cloneDir).toBe(resolve(root, "var/clones/target"));
    expect(config.runsDir).toBe(resolve(root, "runs"));
    expect(config.tirionBin).toBe(resolve(root, "bin/tirion"));
  });

  it("keeps an absolute CREW_CLONE_DIR as given and bare tirion on PATH", () => {
    const absolute = resolve("/tmp/night-crew-abs/clone");
    const config = loadConfig(
      { ...BASE_ENV, CREW_CLONE_DIR: absolute, TIRION_BIN: "tirion" },
      resolve("/tmp/other-root"),
    );
    expect(config.cloneDir).toBe(absolute);
    expect(config.tirionBin).toBe("tirion");
  });

  it("lists every missing required variable", () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    try {
      loadConfig({});
    } catch (error) {
      const message = (error as Error).message;
      for (const key of [
        "TARGET_REPO_URL",
        "SONAR_ORG",
        "SONAR_PROJECT_KEY",
        "SONAR_TOKEN",
        "GITHUB_TOKEN",
      ]) {
        expect(message).toContain(key);
      }
    }
  });

  it("rejects an unknown gate mode", () => {
    expect(() => loadConfig({ ...BASE_ENV, GATE_MODE: "merge" })).toThrow(
      /GATE_MODE must be "pr" or "branch"/,
    );
  });

  it("rejects invalid numbers and URLs", () => {
    expect(() => loadConfig({ ...BASE_ENV, RUN_HOURS: "0" })).toThrow(
      /RUN_HOURS must be a number >= 0.01/,
    );
    expect(() => loadConfig({ ...BASE_ENV, POLL_MINUTES: "soon" })).toThrow(
      /POLL_MINUTES must be a number/,
    );
    expect(() =>
      loadConfig({ ...BASE_ENV, TARGET_REPO_URL: "not a url" }),
    ).toThrow(/TARGET_REPO_URL/);
  });
});

describe("collectSecrets", () => {
  it("collects token, secret, webhook and api key values", () => {
    const secrets = collectSecrets({
      SONAR_TOKEN: "sonar-secret-value",
      GITHUB_TOKEN: "github-secret-value",
      DISCORD_WEBHOOK_URL: "https://discord.test/api/webhooks/1/abc",
      MY_API_KEY: "api-key-value",
      PUBLIC_VALUE: "visible",
      EMPTY_TOKEN: "",
    });
    expect(secrets).toContain("sonar-secret-value");
    expect(secrets).toContain("github-secret-value");
    expect(secrets).toContain("https://discord.test/api/webhooks/1/abc");
    expect(secrets).toContain("api-key-value");
    expect(secrets).not.toContain("visible");
    expect(secrets).not.toContain("");
  });
});

describe("sanitizedChildEnv", () => {
  it("strips secret-looking variables but keeps ordinary ones", () => {
    const env = sanitizedChildEnv({
      PATH: "/usr/bin",
      CI: "1",
      SONAR_TOKEN: "sonar-secret-value",
      GITHUB_TOKEN: "github-secret-value",
      DISCORD_WEBHOOK_URL: "https://discord.test/api/webhooks/1/abc",
      MY_API_KEY: "api-key-value",
      UNSET: undefined,
    });
    expect(env).toEqual({ PATH: "/usr/bin", CI: "1" });
  });
});
