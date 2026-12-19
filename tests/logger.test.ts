import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLogger, formatTimestamp, redact } from "../src/logger.js";

const fixedNow = () => new Date("2026-12-19T03:12:07.000Z");

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "night-crew-logger-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("redact", () => {
  it("removes known secret values", () => {
    expect(redact("token is super-secret-123", ["super-secret-123"])).toBe(
      "token is [REDACTED]",
    );
  });

  it("removes bearer, basic, query-string, URL credentials and GitHub tokens", () => {
    const input = [
      "Authorization: Bearer sample-bearer-token",
      "Authorization: Basic c29uYXI6c2VjcmV0",
      "https://api.test/x?token=abc123&other=1",
      "https://user:pass@github.com/org/repo.git",
      "ghp_ABCDEFGHIJKLMNOPQRSTUVWX1234",
    ].join(" | ");
    const output = redact(input);
    expect(output).not.toContain("sample-bearer-token");
    expect(output).not.toContain("c29uYXI6c2VjcmV0");
    expect(output).not.toContain("abc123");
    expect(output).not.toContain("user:pass");
    expect(output).not.toContain("ghp_ABCDEFGHIJKLMNOPQRSTUVWX1234");
    expect(output).toContain("other=1");
  });

  it("ignores short secret values to avoid mangling text", () => {
    expect(redact("a b c", ["a"])).toBe("a b c");
  });
});

describe("createLogger", () => {
  it("writes timestamped role-tagged lines and redacts secrets", () => {
    const dir = tempDir();
    const path = join(dir, "runs", "night-shift.log");
    const mirrored: string[] = [];
    const logger = createLogger({
      path,
      secrets: ["sonar-secret-value"],
      now: fixedNow,
      mirror: (line) => mirrored.push(line),
    });

    logger.log("Scout", "fetched 3 issues with token sonar-secret-value");
    logger.stop("Crew", "SIGTERM");
    logger.resumed("Fixer", { step: 4, total: 6, key: "AX-1" });

    const lines = readFileSync(path, "utf8").trimEnd().split("\n");
    expect(lines).toEqual([
      "03:12:07 [Scout] fetched 3 issues with token [REDACTED]",
      "03:12:07 [Crew] process stopped (SIGTERM)",
      "03:12:07 [Fixer] picked up again from step 4 of 6 for AX-1",
    ]);
    expect(mirrored).toEqual(lines.map((line) => `${line}\n`));
    expect(readFileSync(path, "utf8")).not.toContain("sonar-secret-value");
  });

  it("formats UTC timestamps as HH:MM:SS", () => {
    expect(formatTimestamp(new Date("2026-01-02T23:59:01.000Z"))).toBe("23:59:01");
  });
});
