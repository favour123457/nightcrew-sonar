export type DiscordFetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
  },
) => Promise<{ ok: boolean; status: number }>;

export interface DiscordPostResult {
  posted: boolean;
  skipped?: boolean;
  status?: number;
  error?: string;
}

/** Discord rejects messages longer than 2000 characters; keep a safety margin. */
export const DISCORD_CONTENT_LIMIT = 1900;

export function truncateDiscordContent(
  content: string,
  limit: number = DISCORD_CONTENT_LIMIT,
): string {
  if (content.length <= limit) return content;
  const suffix = "\n… (truncated)";
  return `${content.slice(0, Math.max(0, limit - suffix.length))}${suffix}`;
}

/**
 * Post a plain-text message to a Discord webhook. A missing URL is a no-op.
 * Failures are returned, never thrown, and the URL is never included in an
 * error message because it contains the webhook secret.
 */
export async function postDiscordWebhook(
  webhookUrl: string,
  content: string,
  fetchImpl: DiscordFetchLike = (url, init) => fetch(url, init),
): Promise<DiscordPostResult> {
  const url = webhookUrl.trim();
  if (url.length === 0) return { posted: false, skipped: true };
  const trimmed = content.trim();
  if (trimmed.length === 0) {
    return { posted: false, error: "refusing to post an empty Discord message" };
  }
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: truncateDiscordContent(trimmed),
        // Never ping @everyone/@here or roles from an automated report.
        allowed_mentions: { parse: [] },
      }),
    });
    if (!response.ok) {
      return {
        posted: false,
        status: response.status,
        error: `Discord webhook failed with HTTP ${response.status}`,
      };
    }
    return { posted: true, status: response.status };
  } catch (error) {
    return {
      posted: false,
      error: `Discord webhook request failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
