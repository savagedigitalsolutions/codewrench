import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

export interface InlineThreadContext {
  readonly threadTitle: string | null;
  readonly latestAssistantPreview: string | null;
}

const THREAD_TITLE_PREVIEW_MAX_CHARS = 240;
const ASSISTANT_PREVIEW_MAX_CHARS = 200;

/** Bound how much raw message text SQLite extracts per thread before plain-text clamping. */
const RAW_MESSAGE_SQL_SLICE_CHARS = 4_096;
const encodeThreadIdsJson = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

function clampPlainText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return "…";
  const cut = text.slice(0, maxChars - 1);
  const lastSpace = cut.lastIndexOf(" ");
  const boundary =
    lastSpace >= Math.floor((maxChars - 1) * 0.6) && lastSpace >= maxChars - 36
      ? cut.slice(0, lastSpace)
      : cut;
  const cleaned = boundary.replace(/[\s,;:-]+$/u, "").trimEnd();
  return `${cleaned || cut.trimEnd()}…`;
}

function cleanMarkdownFragment(input: string): string {
  return input
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gm, " ")
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]*>[ \t]?/gm, "")
    .replace(/^[ \t]*(?:[-*+]|\d+\.)[ \t]+/gm, "")
    .replace(/(\*\*|__|~~)([^\n]+?)\1/g, "$2")
    .replace(
      /(^|[^\p{L}\p{N}_])(\*|_)([^\s*_\n](?:[^\n]*?[^\s*_\n])?)\2(?=$|[^\p{L}\p{N}_])/gu,
      "$1$3",
    )
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Strips common Markdown syntax from an assistant reply and clamps it to a compact single-line
 * plain-text preview suitable for inline approval/decision cards.
 */
export function summarizeAssistantPreview(
  raw: string | null | undefined,
  maxChars = ASSISTANT_PREVIEW_MAX_CHARS,
): string | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return null;

  // Prefer prose outside fenced code blocks; fall back to unwrapping fences if the reply is code-only.
  const withoutFences = normalized.replace(
    /(^|\n)[ \t]*(```|~~~)[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)/g,
    "\n",
  );
  let plain = cleanMarkdownFragment(withoutFences);
  if (!plain) {
    const unwrappedFences = normalized.replace(/^[ \t]*(?:```|~~~)[^\n]*$/gm, "");
    plain = cleanMarkdownFragment(unwrappedFences);
  }
  if (!plain) return null;
  return clampPlainText(plain, maxChars);
}

export function normalizeThreadTitle(
  raw: string | null | undefined,
  maxChars = THREAD_TITLE_PREVIEW_MAX_CHARS,
): string | null {
  if (typeof raw !== "string") return null;
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  return clampPlainText(collapsed, maxChars);
}

export function pickThreadContext(context: InlineThreadContext | undefined): {
  readonly threadTitle?: string;
  readonly latestAssistantPreview?: string;
} {
  return {
    ...(context?.threadTitle ? { threadTitle: context.threadTitle } : {}),
    ...(context?.latestAssistantPreview
      ? { latestAssistantPreview: context.latestAssistantPreview }
      : {}),
  };
}

/**
 * Batch-loads thread titles and latest non-empty assistant message previews for a set of thread
 * IDs in a single indexed SQLite query. Deleted threads are omitted.
 */
export const loadThreadContextMap = Effect.fn("threadContextEnrichment.loadThreadContextMap")(
  function* (sql: SqlClient.SqlClient, threadIds: Iterable<string | null | undefined>) {
    const uniqueIds: string[] = [];
    const seen = new Set<string>();
    for (const raw of threadIds) {
      if (typeof raw !== "string") continue;
      const trimmed = raw.trim();
      if (trimmed.length === 0 || seen.has(trimmed)) continue;
      seen.add(trimmed);
      uniqueIds.push(trimmed);
    }
    const result = new Map<string, InlineThreadContext>();
    if (uniqueIds.length === 0) return result;

    const rows = yield* sql<{
      readonly thread_id: string;
      readonly thread_title: string | null;
      readonly latest_assistant_text: string | null;
    }>`
      SELECT
        t.thread_id AS thread_id,
        t.title AS thread_title,
        (
          SELECT substr(json_extract(m.payload_json, '$.text'), 1, ${RAW_MESSAGE_SQL_SLICE_CHARS})
          FROM orchestration_v2_projection_messages AS m
          WHERE m.thread_id = t.thread_id
            AND m.role = 'assistant'
            AND TRIM(COALESCE(json_extract(m.payload_json, '$.text'), '')) <> ''
            AND COALESCE(json_extract(m.payload_json, '$.createdBy'), '') <> 'system'
          ORDER BY m.created_at DESC, m.message_id DESC
          LIMIT 1
        ) AS latest_assistant_text
      FROM orchestration_v2_projection_threads AS t
      WHERE t.thread_id IN (SELECT value FROM json_each(${encodeThreadIdsJson(uniqueIds)}))
        AND t.deleted_at IS NULL
    `;

    for (const row of rows) {
      const threadTitle = normalizeThreadTitle(row.thread_title);
      const latestAssistantPreview = summarizeAssistantPreview(row.latest_assistant_text);
      if (threadTitle !== null || latestAssistantPreview !== null) {
        result.set(row.thread_id, { threadTitle, latestAssistantPreview });
      }
    }
    return result;
  },
);

/**
 * Non-fatal variant for list/board endpoints: logs and returns an empty map on SQL errors so
 * inline context enrichment never blocks approvals or Director board reads.
 */
export const loadThreadContextMapBestEffort = (
  sql: SqlClient.SqlClient,
  threadIds: Iterable<string | null | undefined>,
) =>
  loadThreadContextMap(sql, threadIds).pipe(
    Effect.catchTag("SqlError", (error) =>
      Effect.logWarning("Failed to enrich approval/decision thread context", {
        error: String(error),
      }).pipe(Effect.as(new Map<string, InlineThreadContext>())),
    ),
  );
