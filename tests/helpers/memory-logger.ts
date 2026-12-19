import type { Logger, Role } from "../../src/logger.js";

export type MemoryLogger = Logger & { readonly lines: string[] };

/** In-memory logger for unit tests; records `[Role] message` lines. */
export function memoryLogger(): MemoryLogger {
  const lines: string[] = [];
  return {
    path: "(memory)",
    lines,
    log(role: Role, message: string) {
      lines.push(`[${role}] ${message}`);
    },
    stop(role: Role, reason: string) {
      lines.push(`[${role}] process stopped (${reason})`);
    },
    resumed(role: Role, detail: { step: number; total: number; key: string }) {
      lines.push(
        `[${role}] picked up again from step ${detail.step} of ${detail.total} for ${detail.key}`,
      );
    },
  };
}
