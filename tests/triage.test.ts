import { describe, expect, it } from "vitest";
import {
  collectTouchedFiles,
  isDependencyOrConfigFile,
  scoreIssue,
  triageIssues,
} from "../src/crew/triage.js";
import type { SonarIssue } from "../src/state/types.js";
import { memoryLogger } from "./helpers/memory-logger.js";

function issue(overrides: Partial<SonarIssue> = {}): SonarIssue {
  return {
    key: "AX-1",
    rule: "typescript:S1234",
    type: "BUG",
    severity: "MINOR",
    project: "example-key",
    file: "src/a.ts",
    message: "Fix this condition.",
    flows: [],
    ...overrides,
  };
}

describe("isDependencyOrConfigFile", () => {
  it.each([
    "package.json",
    "package-lock.json",
    "nested/package.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "tsconfig.json",
    "tsconfig.build.json",
    "vite.config.ts",
    "eslint.config.mjs",
    "jest.config.js",
    ".eslintrc",
    ".prettierrc.json",
    ".github/workflows/ci.yml",
    ".gitlab-ci.yml",
    "Dockerfile",
    "docker-compose.yml",
    ".env",
    ".env.production",
    "sonar-project.properties",
    "requirements-dev.txt",
    "pyproject.toml",
    "go.mod",
    "go.sum",
    "Cargo.toml",
    "Cargo.lock",
    "pom.xml",
    "build.gradle",
    "build.gradle.kts",
    "Makefile",
    "config/app.yaml",
    "settings.ini",
  ])("flags %s", (file) => {
    expect(isDependencyOrConfigFile(file)).toBe(true);
  });

  it.each([
    "src/a.ts",
    "src/config-loader.ts",
    "src/settings.json",
    "src/components/Button.tsx",
    "src/utils/yaml.ts",
  ])("allows source file %s", (file) => {
    expect(isDependencyOrConfigFile(file)).toBe(false);
  });
});

describe("collectTouchedFiles", () => {
  it("merges the component and every flow location without duplicates", () => {
    const files = collectTouchedFiles(
      issue({
        file: "./src/a.ts",
        flows: [
          [
            { file: "src/a.ts", line: 3 },
            { file: "src\\b.ts", line: 9 },
          ],
          [{ file: "src/b.ts" }],
        ],
      }),
    );
    expect(files).toEqual(["src/a.ts", "src/b.ts"]);
  });
});

describe("scoreIssue", () => {
  it("accepts a single-file bug with low severity", () => {
    expect(scoreIssue(issue())).toEqual({
      safe: true,
      estimatedFiles: ["src/a.ts"],
    });
  });

  it("accepts a code smell with medium severity touching two files", () => {
    expect(
      scoreIssue(
        issue({
          type: "CODE_SMELL",
          severity: "MAJOR",
          file: "src/a.ts",
          flows: [[{ file: "src/b.ts", line: 4 }]],
        }),
      ),
    ).toEqual({ safe: true, estimatedFiles: ["src/a.ts", "src/b.ts"] });
  });

  it("rejects a vulnerability", () => {
    expect(scoreIssue(issue({ type: "VULNERABILITY", severity: "MINOR" }))).toEqual({
      safe: false,
      reason: "issue type VULNERABILITY is not a bug or code smell",
    });
  });

  it.each(["BLOCKER", "CRITICAL", "INFO"])(
    "rejects severity %s as not low/medium",
    (severity) => {
      expect(scoreIssue(issue({ severity }))).toEqual({
        safe: false,
        reason: `severity ${severity} is not low/medium (allowed: MINOR, MAJOR)`,
      });
    },
  );

  it("rejects a fix that would touch more than two files", () => {
    expect(
      scoreIssue(
        issue({
          file: "src/a.ts",
          flows: [[{ file: "src/b.ts" }, { file: "src/c.ts" }]],
        }),
      ),
    ).toEqual({
      safe: false,
      reason: "fix would touch 3 files (limit 2)",
    });
  });

  it("rejects a dependency or config file even when it is the only file", () => {
    expect(scoreIssue(issue({ file: "package.json" }))).toEqual({
      safe: false,
      reason: "touches dependency/config file package.json",
    });
    expect(
      scoreIssue(
        issue({ file: "src/a.ts", flows: [[{ file: "vite.config.ts" }]] }),
      ),
    ).toEqual({
      safe: false,
      reason: "touches dependency/config file vite.config.ts",
    });
  });

  it("rejects an empty or unknown type", () => {
    expect(scoreIssue(issue({ type: "" }))).toEqual({
      safe: false,
      reason: "issue type UNKNOWN is not a bug or code smell",
    });
  });
});

describe("triageIssues", () => {
  it("partitions safe and needs-you issues and logs by role", () => {
    const logger = memoryLogger();
    const result = triageIssues(
      [
        issue({ key: "AX-1" }),
        issue({ key: "AX-2", severity: "BLOCKER" }),
        issue({ key: "AX-3", type: "CODE_SMELL", severity: "MAJOR", file: "src/b.ts" }),
      ],
      logger,
    );
    expect(result.safe.map((i) => i.key)).toEqual(["AX-1", "AX-3"]);
    expect(result.safe[0]?.estimatedFiles).toEqual(["src/a.ts"]);
    expect(result.needsYou).toEqual([
      {
        issueKey: "AX-2",
        rule: "typescript:S1234",
        file: "src/a.ts",
        message: "Fix this condition.",
        reason: "severity BLOCKER is not low/medium (allowed: MINOR, MAJOR)",
      },
    ]);
    expect(logger.lines).toEqual([
      "[Triage] AX-1 safe: BUG MINOR in src/a.ts (1 file(s))",
      "[Triage] AX-2 needs you: severity BLOCKER is not low/medium (allowed: MINOR, MAJOR)",
      "[Triage] AX-3 safe: CODE_SMELL MAJOR in src/b.ts (1 file(s))",
      "[Triage] scored 3 issue(s): 2 safe, 1 need a human",
    ]);
  });

  it("works without a logger", () => {
    const result = triageIssues([issue()]);
    expect(result.safe).toHaveLength(1);
    expect(result.needsYou).toEqual([]);
  });
});
