import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export const ROLES = [
  "Crew",
  "Scout",
  "Triage",
  "Fixer",
  "Gatekeeper",
  "Reporter",
] as const;

export type Role = (typeof ROLES)[number];

/** HH:MM:SS in UTC, e.g. "03:12:07". */
export function formatTimestamp(date: Date): string {
  return date.toISOString().slice(11, 19);
}

const PATTERNS: Array<[RegExp, string]> = [
  [/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]"],
  [/\bBasic\s+[A-Za-z0-9+/=]{8,}/g, "Basic [REDACTED]"],
  [
    /([?&](?:token|access_token|api_key|key|secret|password)=)[^&\s]+/gi,
    "$1[REDACTED]",
  ],
  [/https?:\/\/[^/\s:@]+:[^/\s@]+@/g, "https://[REDACTED]@"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "[REDACTED]"],
];

/** Remove known secret values and common secret shapes from a string. */
export function redact(input: string, secrets: readonly string[] = []): string {
  let out = input;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  for (const [pattern, replacement] of PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export interface Logger {
  readonly path: string;
  log(role: Role, message: string): void;
  stop(role: Role, reason: string): void;
  resumed(role: Role, detail: { step: number; total: number; key: string }): void;
}

export interface LoggerOptions {
  path: string;
  secrets?: readonly string[];
  now?: () => Date;
  /** Optional mirror (e.g. process.stdout.write) for interactive runs. */
  mirror?: (line: string) => void;
}

export function createLogger(options: LoggerOptions): Logger {
  const { path, secrets = [], now = () => new Date(), mirror } = options;
  mkdirSync(dirname(path), { recursive: true });

  const write = (role: Role, message: string): void => {
    const line = `${formatTimestamp(now())} [${role}] ${redact(message, secrets)}\n`;
    appendFileSync(path, line);
    mirror?.(line);
  };

  return {
    path,
    log(role, message) {
      write(role, message);
    },
    stop(role, reason) {
      write(role, `process stopped (${reason})`);
    },
    resumed(role, detail) {
      write(
        role,
        `picked up again from step ${detail.step} of ${detail.total} for ${detail.key}`,
      );
    },
  };
}
