import { FileMemoryStore } from "@future-agi/omega-memory";

export type VerdictStatus = "fixed" | "discarded" | "needs_you" | "failed";

/** What a previous night decided about one issue. */
export interface PriorVerdict {
  issueKey: string;
  status: VerdictStatus;
  night: string;
  reason?: string;
  prUrl?: string;
  recordedAt?: string;
}

/**
 * Durable memory of prior verdicts across nights, backed by Omega's
 * FileMemoryStore. Used so rejected, failed or already-fixed issues are not
 * reworked blindly on a later night.
 */
export interface VerdictMemory {
  record(verdict: PriorVerdict): Promise<void>;
  get(issueKey: string): Promise<PriorVerdict | undefined>;
  list(): Promise<PriorVerdict[]>;
}

const MEMORY_TAG = "night-crew";

function issueTag(issueKey: string): string {
  return `issue:${issueKey}`;
}

function recordToVerdict(record: {
  metadata?: Record<string, unknown>;
  content: string;
  updatedAt: string;
}): PriorVerdict | undefined {
  const meta = record.metadata ?? {};
  const issueKey = typeof meta.issueKey === "string" ? meta.issueKey : undefined;
  const status = meta.status as VerdictStatus | undefined;
  if (!issueKey || !status) return undefined;
  return {
    issueKey,
    status,
    night: typeof meta.night === "string" ? meta.night : "unknown",
    ...(typeof meta.reason === "string" ? { reason: meta.reason } : {}),
    ...(typeof meta.prUrl === "string" ? { prUrl: meta.prUrl } : {}),
    recordedAt: record.updatedAt,
  };
}

/** File-backed verdict memory (`runs/memory.json` by default). */
export function createFileVerdictMemory(filePath: string): VerdictMemory {
  const store = new FileMemoryStore(filePath);

  const readAll = async (): Promise<PriorVerdict[]> => {
    try {
      const records = await store.list("global");
      const verdicts: PriorVerdict[] = [];
      for (const record of records) {
        if (!record.tags.includes(MEMORY_TAG)) continue;
        const verdict = recordToVerdict({
          metadata: record.metadata as Record<string, unknown> | undefined,
          content: record.content,
          updatedAt: record.updatedAt,
        });
        if (verdict) verdicts.push(verdict);
      }
      verdicts.sort((a, b) =>
        (a.recordedAt ?? "").localeCompare(b.recordedAt ?? ""),
      );
      return verdicts;
    } catch {
      // Memory is advisory: an unreadable store must not stop the crew.
      return [];
    }
  };

  return {
    async record(verdict) {
      try {
        await store.put({
          kind: "episodic",
          scope: "global",
          content: `night-crew verdict: ${verdict.issueKey} ${verdict.status} on ${verdict.night}${verdict.reason ? `: ${verdict.reason}` : ""}`,
          tags: [MEMORY_TAG, issueTag(verdict.issueKey), `status:${verdict.status}`],
          importance: 0.5,
          metadata: {
            issueKey: verdict.issueKey,
            status: verdict.status,
            night: verdict.night,
            ...(verdict.reason ? { reason: verdict.reason } : {}),
            ...(verdict.prUrl ? { prUrl: verdict.prUrl } : {}),
          },
        });
      } catch {
        // Advisory only.
      }
    },
    async get(issueKey) {
      const verdicts = (await readAll()).filter(
        (verdict) => verdict.issueKey === issueKey,
      );
      return verdicts.at(-1);
    },
    list: readAll,
  };
}

/** In-memory verdict memory for tests and dry runs. */
export function createInMemoryVerdictMemory(): VerdictMemory {
  const verdicts: PriorVerdict[] = [];
  return {
    async record(verdict) {
      verdicts.push({ ...verdict, recordedAt: new Date().toISOString() });
    },
    async get(issueKey) {
      return verdicts.filter((verdict) => verdict.issueKey === issueKey).at(-1);
    },
    async list() {
      return [...verdicts];
    },
  };
}
