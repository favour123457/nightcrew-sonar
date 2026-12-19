import { describe, expect, it } from "vitest";
import { runScout } from "../src/crew/scout.js";
import type { SonarIssue } from "../src/state/types.js";
import { memoryLogger } from "./helpers/memory-logger.js";

function issue(key: string): SonarIssue {
  return {
    key,
    rule: "typescript:S1234",
    type: "BUG",
    severity: "MINOR",
    project: "example-key",
    file: "src/a.ts",
    message: "Fix this condition.",
    flows: [],
  };
}

describe("runScout", () => {
  it("fetches issues, drops duplicates and logs progress by role", async () => {
    const logger = memoryLogger();
    const result = await runScout(
      {
        fetchOpenIssues: async () => [
          issue("AX-1"),
          issue("AX-2"),
          issue("AX-1"),
        ],
      },
      logger,
      {
        projectKey: "example-key",
        now: () => new Date("2026-12-19T03:00:00.000Z"),
      },
    );
    expect(result).toEqual({
      fetchedAt: "2026-12-19T03:00:00.000Z",
      projectKey: "example-key",
      issues: [issue("AX-1"), issue("AX-2")],
      totalFetched: 3,
      duplicatesRemoved: 1,
    });
    expect(logger.lines).toEqual([
      "[Scout] fetching open issues for example-key from SonarQube Cloud",
      "[Scout] fetched 3 open issue(s): 2 queued, 1 duplicate(s) dropped",
    ]);
  });

  it("logs the failure and rethrows when the Sonar call fails", async () => {
    const logger = memoryLogger();
    await expect(
      runScout(
        {
          fetchOpenIssues: async () => {
            throw new Error("SonarQube issue search failed with HTTP 401");
          },
        },
        logger,
        { projectKey: "example-key" },
      ),
    ).rejects.toThrow("HTTP 401");
    expect(logger.lines).toEqual([
      "[Scout] fetching open issues for example-key from SonarQube Cloud",
      "[Scout] fetch failed: SonarQube issue search failed with HTTP 401",
    ]);
  });
});
