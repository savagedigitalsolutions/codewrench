import {
  IsoDateTime,
  OrchestrationThreadSearchSource,
  type OrchestrationSearchThreadsInput,
  type OrchestrationSearchThreadsResult,
  type OrchestrationV2ThreadPurpose,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import {
  DEFAULT_MAX_SEARCH_TOKENS,
  normalizeSearchPhrase,
  tokenizeSearchQuery,
} from "@t3tools/shared/searchQuery";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqlSchema from "effect/unstable/sql/SqlSchema";

/** Carries no query text: search input is user content. */
export class ThreadSearchError extends Schema.TaggedError<ThreadSearchError>()(
  "ThreadSearchError",
  {
    operation: Schema.Literals(["query", "decode"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Thread search ${this.operation} failed.`;
  }
}

const SearchToken = Schema.Struct({
  pattern: Schema.String,
  ftsTerm: Schema.NullOr(Schema.String),
});

const SearchRequest = Schema.Struct({
  phrasePattern: Schema.String,
  tokens: Schema.NonEmptyArray(SearchToken),
  ftsAndQuery: Schema.NullOr(Schema.String),
  limit: Schema.Int,
});

function quoteFts5TrigramToken(token: string): string | null {
  // SQLite FTS5 trigram indexes >= 3 character substrings only.
  if (token.length < 3 || token.includes("\0")) {
    return null;
  }
  return `"${token.replaceAll('"', '""')}"`;
}

function buildFts5TrigramPartialAndQuery(tokens: ReadonlyArray<string>): string | null {
  if (tokens.length === 0 || tokens.some((token) => token.includes("\0"))) {
    return null;
  }
  const trigramTerms = tokens
    .map(quoteFts5TrigramToken)
    .filter((term): term is string => term !== null);
  return trigramTerms.length > 0 ? trigramTerms.join(" ") : null;
}

const SearchRow = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  source: OrchestrationThreadSearchSource,
  matchText: Schema.String,
  messageCreatedAt: Schema.NullOr(IsoDateTime),
});

function escapeLikePattern(value: string): string {
  return value.replaceAll("!", "!!").replaceAll("%", "!%").replaceAll("_", "!_");
}

function foldAsciiCase(value: string): string {
  return value.replace(/[A-Z]/g, (character) => character.toLowerCase());
}

const SNIPPET_MAX_LENGTH = 240;
const SNIPPET_BODY_LENGTH = 236;
const SNIPPET_MAX_CANDIDATE_POSITIONS_PER_TOKEN = 20;

function findBestSnippetStart(normalizedText: string, query: string): number {
  const foldedText = foldAsciiCase(normalizedText);
  const foldedPhrase = foldAsciiCase(normalizeSearchPhrase(query));
  if (foldedPhrase.length > 0) {
    const phraseIndex = foldedText.indexOf(foldedPhrase);
    if (phraseIndex !== -1) {
      return Math.min(Math.max(0, phraseIndex - 72), normalizedText.length - SNIPPET_BODY_LENGTH);
    }
  }

  const tokens = tokenizeSearchQuery(query, DEFAULT_MAX_SEARCH_TOKENS).map(foldAsciiCase);
  if (tokens.length === 0) {
    return 0;
  }

  const occurrencesByToken: Array<{ readonly length: number; readonly positions: number[] }> = [];
  const candidatePositions: number[] = [];
  for (const token of tokens) {
    if (token.length === 0) {
      continue;
    }
    const positions: number[] = [];
    let cursor = 0;
    while (
      cursor < foldedText.length &&
      positions.length < SNIPPET_MAX_CANDIDATE_POSITIONS_PER_TOKEN
    ) {
      const index = foldedText.indexOf(token, cursor);
      if (index === -1) {
        break;
      }
      positions.push(index);
      candidatePositions.push(index);
      cursor = index + Math.max(1, token.length);
    }
    if (positions.length > 0) {
      occurrencesByToken.push({ length: token.length, positions });
    }
  }

  if (candidatePositions.length === 0) {
    return 0;
  }

  candidatePositions.sort((left, right) => left - right);
  const maxStart = normalizedText.length - SNIPPET_BODY_LENGTH;
  let bestStart = Math.min(Math.max(0, candidatePositions[0]! - 72), maxStart);
  let bestTokenCoverage = -1;

  for (const position of candidatePositions) {
    const windowStart = Math.min(Math.max(0, position - 48), maxStart);
    const windowEnd = windowStart + SNIPPET_BODY_LENGTH;
    let coveredTokens = 0;
    for (const tokenOccurrences of occurrencesByToken) {
      if (
        tokenOccurrences.positions.some(
          (pos) => pos >= windowStart && pos + tokenOccurrences.length <= windowEnd,
        )
      ) {
        coveredTokens += 1;
      }
    }
    if (coveredTokens > bestTokenCoverage) {
      bestTokenCoverage = coveredTokens;
      bestStart = windowStart;
      if (coveredTokens === occurrencesByToken.length) {
        break;
      }
    }
  }

  return bestStart;
}

/** At most 240 characters, centred near the best phrase or multi-token match. */
function buildSearchSnippet(text: string, query: string): string {
  const normalizedText = text.replace(/\s+/g, " ").trim();
  if (normalizedText.length <= SNIPPET_MAX_LENGTH) {
    return normalizedText;
  }
  const start = findBestSnippetStart(normalizedText, query);
  const end = Math.min(normalizedText.length, start + SNIPPET_BODY_LENGTH);
  return `${start > 0 ? "\u2026" : ""}${normalizedText.slice(start, end)}${
    end < normalizedText.length ? "\u2026" : ""
  }`;
}

/**
 * Searches titles, branches, PR refs, and finished user/assistant messages of
 * eligible V2 threads in active projects (active threads plus archived user
 * threads, excluding subagents, director workers, and agent-owned threads).
 * Legacy V1 transcripts that have not been imported yet are not searched.
 */
export class ThreadSearch extends Context.Service<
  ThreadSearch,
  {
    readonly originalRequest: (
      threadId: ThreadId,
    ) => Effect.Effect<OrchestrationV2ThreadPurpose, ThreadSearchError>;
    readonly search: (
      input: OrchestrationSearchThreadsInput,
    ) => Effect.Effect<OrchestrationSearchThreadsResult, ThreadSearchError>;
  }
>()("t3/orchestration-v2/ThreadSearch") {}

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Read the original request directly: hovering must not materialize a legacy
  // transcript or send all messages to the client. Pending legacy imports only
  // have the latest message in V2, so use their original table until hydration.
  const originalRequestRows = SqlSchema.findAll({
    Request: ThreadId,
    Result: Schema.Struct({ text: Schema.String }),
    execute: (threadId) => sql`
      WITH candidates AS (
        SELECT message_id, thread_id, created_at, json_extract(payload_json, '$.text') AS text
        FROM orchestration_v2_projection_messages
        WHERE thread_id = ${threadId} AND role = 'user' AND streaming = 0
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_legacy_imports
            WHERE thread_id = ${threadId} AND transcript_imported_at IS NULL
          )
        UNION ALL
        SELECT message_id, thread_id, created_at, text
        FROM projection_thread_messages
        WHERE thread_id = ${threadId} AND role = 'user' AND is_streaming = 0
          AND EXISTS (
            SELECT 1 FROM orchestration_v2_legacy_imports
            WHERE thread_id = ${threadId} AND transcript_imported_at IS NULL
          )
      )
      SELECT candidates.text
      FROM candidates
      INNER JOIN orchestration_v2_projection_threads AS threads
        ON threads.thread_id = candidates.thread_id
      INNER JOIN projection_projects AS projects ON projects.project_id = threads.project_id
      WHERE threads.deleted_at IS NULL AND projects.deleted_at IS NULL
        AND trim(candidates.text, char(9) || char(10) || char(13) || ' ') <> ''
        AND substr(ltrim(candidates.text, char(9) || char(10) || char(13) || ' '), 1, 1) <> '/'
      ORDER BY candidates.created_at ASC, candidates.message_id ASC
      LIMIT 1
    `,
  });
  const originalRequest = Effect.fn("orchestrationV2.threadSearch.originalRequest")(function* (
    threadId: ThreadId,
  ) {
    const rows = yield* originalRequestRows(threadId).pipe(
      Effect.mapError(
        (cause) =>
          new ThreadSearchError({
            operation: Schema.isSchemaError(cause) ? "decode" : "query",
            cause,
          }),
      ),
    );
    const plain = rows[0]?.text
      .replace(/<workbench-agent>[\s\S]*?<\/workbench-agent>\s*/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!plain) return { text: null };
    const prefix = plain.slice(0, 419);
    const boundary = prefix.lastIndexOf(" ");
    return {
      text:
        plain.length <= 420
          ? plain
          : `${prefix.slice(0, boundary > 294 ? boundary : undefined)}\u2026`,
    };
  });

  // Drive search from eligible threads (excluding subagent children, director
  // workers, agent-owned threads, and archived non-user threads before LIMIT).
  // One best match per thread: title/branch/PR matches outrank user messages,
  // which outrank assistant messages; contiguous phrase matches outrank
  // scattered multi-token matches; unarchived threads outrank archived user
  // threads. Because active metadata matches strictly outrank all message and
  // archived matches, message scans short-circuit once active higher-rank
  // matches already fill LIMIT, and mixed short+long token queries probe FTS5
  // using every >= 3-char token before verifying exact substring matches.
  const searchRows = SqlSchema.findAll({
    Request: SearchRequest,
    Result: SearchRow,
    execute: ({ phrasePattern, tokens, ftsAndQuery, limit }) => {
      const tokenPatterns = tokens.map((token) => token.pattern);
      const threadMetadataMatchesToken = (tokenPattern: string) =>
        sql`(threads.title LIKE ${tokenPattern} ESCAPE '!' OR coalesce(threads.branch, '') LIKE ${tokenPattern} ESCAPE '!' OR threads.pr_text LIKE ${tokenPattern} ESCAPE '!')`;
      const titleMatchesAllTokens = sql.and(
        tokenPatterns.map((tokenPattern) => sql`threads.title LIKE ${tokenPattern} ESCAPE '!'`),
      );
      const branchMatchesAllTokens = sql.and(
        tokenPatterns.map(
          (tokenPattern) => sql`coalesce(threads.branch, '') LIKE ${tokenPattern} ESCAPE '!'`,
        ),
      );
      const metadataMatchesAllTokens = sql.and(tokenPatterns.map(threadMetadataMatchesToken));
      const metadataMatchesAnyToken = sql.or(tokenPatterns.map(threadMetadataMatchesToken));
      const messageTextMatchesAllTokens = sql.and(
        tokenPatterns.map((tokenPattern) => sql`msg.match_text LIKE ${tokenPattern} ESCAPE '!'`),
      );
      const messageTextMatchesAnyToken = sql.or(
        tokenPatterns.map((tokenPattern) => sql`msg.match_text LIKE ${tokenPattern} ESCAPE '!'`),
      );
      const messageTextOrMetadataMatchesAllTokens = sql.and(
        tokenPatterns.map(
          (tokenPattern) =>
            sql`(msg.match_text LIKE ${tokenPattern} ESCAPE '!' OR msg.title LIKE ${tokenPattern} ESCAPE '!' OR coalesce(msg.branch, '') LIKE ${tokenPattern} ESCAPE '!' OR msg.pr_text LIKE ${tokenPattern} ESCAPE '!')`,
        ),
      );

      const trigramTokens = tokens.filter(
        (token): token is { readonly pattern: string; readonly ftsTerm: string } =>
          token.ftsTerm !== null,
      );
      const hasShortTokens = trigramTokens.length < tokens.length;

      const directFtsCandidatesSql =
        ftsAndQuery !== null
          ? sql`
              SELECT
                msg.thread_id,
                msg.project_id,
                msg.role AS source,
                msg.match_text,
                msg.created_at AS message_created_at,
                msg.message_id,
                CASE
                  WHEN msg.role = 'user'
                    AND msg.match_text LIKE ${phrasePattern} ESCAPE '!'
                  THEN 4
                  WHEN msg.role = 'user'
                  THEN 5
                  WHEN msg.role = 'assistant'
                    AND msg.match_text LIKE ${phrasePattern} ESCAPE '!'
                  THEN 6
                  ELSE 7
                END AS match_rank,
                msg.archived_rank,
                msg.thread_updated_at
              FROM (
                SELECT
                  threads.thread_id,
                  threads.project_id,
                  messages.role,
                  json_extract(messages.payload_json, '$.text') AS match_text,
                  messages.created_at,
                  messages.message_id,
                  threads.archived_rank,
                  threads.thread_updated_at
                FROM active_meta_gate AS gate
                INNER JOIN orchestration_v2_projection_messages_fts
                  ON gate.need_messages = 1
                INNER JOIN orchestration_v2_projection_messages AS messages
                  ON messages.rowid = orchestration_v2_projection_messages_fts.rowid
                INNER JOIN eligible_threads AS threads
                  ON threads.thread_id = messages.thread_id
                WHERE orchestration_v2_projection_messages_fts MATCH ${ftsAndQuery}
                  AND messages.streaming = 0
                  AND messages.role IN ('user', 'assistant')
                  AND NOT EXISTS (
                    SELECT 1
                    FROM metadata_candidates AS matched
                    WHERE matched.thread_id = threads.thread_id
                  )
              ) AS msg
              WHERE (${messageTextMatchesAllTokens})
            `
          : sql`
              SELECT
                msg.thread_id,
                msg.project_id,
                msg.role AS source,
                msg.match_text,
                msg.created_at AS message_created_at,
                msg.message_id,
                CASE
                  WHEN msg.role = 'user'
                    AND msg.match_text LIKE ${phrasePattern} ESCAPE '!'
                  THEN 4
                  WHEN msg.role = 'user' AND (${messageTextMatchesAllTokens})
                  THEN 5
                  WHEN msg.role = 'assistant'
                    AND msg.match_text LIKE ${phrasePattern} ESCAPE '!'
                  THEN 6
                  WHEN msg.role = 'assistant' AND (${messageTextMatchesAllTokens})
                  THEN 7
                  WHEN msg.role = 'user'
                  THEN 8
                  ELSE 9
                END AS match_rank,
                msg.archived_rank,
                msg.thread_updated_at
              FROM (
                SELECT
                  threads.thread_id,
                  threads.project_id,
                  threads.title,
                  threads.branch,
                  threads.pr_text,
                  messages.role,
                  json_extract(messages.payload_json, '$.text') AS match_text,
                  messages.created_at,
                  messages.message_id,
                  threads.archived_rank,
                  threads.thread_updated_at
                FROM active_meta_gate AS gate
                CROSS JOIN eligible_threads AS threads
                  ON gate.need_messages = 1
                CROSS JOIN orchestration_v2_projection_messages AS messages
                WHERE NOT EXISTS (
                    SELECT 1
                    FROM metadata_candidates AS matched
                    WHERE matched.thread_id = threads.thread_id
                  )
                  AND messages.thread_id = threads.thread_id
                  AND messages.streaming = 0
                  AND messages.role IN ('user', 'assistant')
              ) AS msg
              WHERE (${messageTextMatchesAnyToken})
                AND (${messageTextOrMetadataMatchesAllTokens})
            `;

      // Partition partial_metadata_threads by the first >= 3-char token missing
      // from thread metadata so each arm probes FTS5 for that missing token
      // (gated on EXISTS so common tokens with zero threads missing them never
      // scan FTS5). Only threads whose metadata already matched every >= 3-char
      // token (possible only when mixed with < 3-char tokens) scan messages.
      const splitRawArms =
        ftsAndQuery !== null && tokens.length > 1
          ? [
              ...trigramTokens.map((entry, index) => {
                const priorMatched =
                  index === 0
                    ? sql`1 = 1`
                    : sql.and(
                        trigramTokens
                          .slice(0, index)
                          .map((prev) => threadMetadataMatchesToken(prev.pattern)),
                      );
                const missingThis = sql`NOT ${threadMetadataMatchesToken(entry.pattern)}`;
                const threadPredicate = sql`(${priorMatched}) AND (${missingThis})`;
                return sql`
                  SELECT
                    threads.thread_id,
                    threads.project_id,
                    threads.title,
                    threads.branch,
                    threads.pr_text,
                    messages.role,
                    json_extract(messages.payload_json, '$.text') AS match_text,
                    messages.created_at,
                    messages.message_id,
                    threads.archived_rank,
                    threads.thread_updated_at
                  FROM (
                    SELECT 1 AS go
                    WHERE EXISTS (
                      SELECT 1
                      FROM partial_metadata_threads AS threads
                      WHERE ${threadPredicate}
                    )
                  ) AS gate
                  INNER JOIN orchestration_v2_projection_messages_fts
                    ON gate.go = 1
                  INNER JOIN orchestration_v2_projection_messages AS messages
                    ON messages.rowid = orchestration_v2_projection_messages_fts.rowid
                  INNER JOIN partial_metadata_threads AS threads
                    ON threads.thread_id = messages.thread_id
                    AND ${threadPredicate}
                  WHERE orchestration_v2_projection_messages_fts MATCH ${entry.ftsTerm}
                    AND messages.streaming = 0
                    AND messages.role IN ('user', 'assistant')
                `;
              }),
              ...(hasShortTokens
                ? [
                    sql`
                      SELECT
                        threads.thread_id,
                        threads.project_id,
                        threads.title,
                        threads.branch,
                        threads.pr_text,
                        messages.role,
                        json_extract(messages.payload_json, '$.text') AS match_text,
                        messages.created_at,
                        messages.message_id,
                        threads.archived_rank,
                        threads.thread_updated_at
                      FROM partial_metadata_threads AS threads
                      CROSS JOIN orchestration_v2_projection_messages AS messages
                      WHERE (${sql.and(
                        trigramTokens.map((entry) => threadMetadataMatchesToken(entry.pattern)),
                      )})
                        AND messages.thread_id = threads.thread_id
                        AND messages.streaming = 0
                        AND messages.role IN ('user', 'assistant')
                    `,
                  ]
                : []),
            ]
          : [];

      const splitUnionSql =
        splitRawArms.length > 0
          ? sql`
              UNION ALL
              SELECT
                msg.thread_id,
                msg.project_id,
                msg.role AS source,
                msg.match_text,
                msg.created_at AS message_created_at,
                msg.message_id,
                CASE WHEN msg.role = 'user' THEN 8 ELSE 9 END AS match_rank,
                msg.archived_rank,
                msg.thread_updated_at
              FROM (
                ${splitRawArms.reduce((acc, arm) => sql`${acc} UNION ALL ${arm}`)}
              ) AS msg
              WHERE (${messageTextMatchesAnyToken})
                AND (${messageTextOrMetadataMatchesAllTokens})
                AND NOT (${messageTextMatchesAllTokens})
            `
          : sql``;

      return sql`
        WITH agent_owned_threads AS MATERIALIZED (
          SELECT json_extract(wa.document, '$.primaryThreadId') AS thread_id
          FROM workbench_agents AS wa
          WHERE json_valid(wa.document)
            AND json_type(wa.document, '$.primaryThreadId') = 'text'
          UNION
          SELECT jt.value AS thread_id
          FROM workbench_agents AS wa,
               json_each(
                 CASE
                   WHEN json_valid(wa.document)
                     AND json_type(wa.document, '$.threadIds') = 'array'
                   THEN json_extract(wa.document, '$.threadIds')
                   ELSE '[]'
                 END
               ) AS jt
          WHERE jt.type = 'text'
        ),
        eligible_thread_candidates AS (
          SELECT
            threads.thread_id,
            threads.project_id,
            threads.title,
            threads.payload_json,
            threads.updated_at,
            0 AS archived_rank
          FROM orchestration_v2_projection_threads AS threads
          WHERE threads.deleted_at IS NULL
            AND threads.archived_at IS NULL
          UNION ALL
          SELECT
            threads.thread_id,
            threads.project_id,
            threads.title,
            threads.payload_json,
            threads.updated_at,
            1 AS archived_rank
          FROM orchestration_v2_projection_threads AS threads
          WHERE threads.deleted_at IS NULL
            AND threads.archived_at IS NOT NULL
            AND CASE WHEN json_valid(threads.payload_json)
              THEN coalesce(json_extract(threads.payload_json, '$.createdBy'), 'user') = 'user'
              ELSE 0 END
        ),
        eligible_threads AS MATERIALIZED (
          SELECT
            threads.thread_id,
            threads.project_id,
            threads.title,
            CASE WHEN json_valid(threads.payload_json)
              THEN json_extract(threads.payload_json, '$.branch')
            END AS branch,
            CASE
              WHEN json_valid(threads.payload_json)
                AND json_type(threads.payload_json, '$.pullRequests') = 'array'
                AND json_array_length(threads.payload_json, '$.pullRequests') > 0
              THEN coalesce((
                SELECT group_concat(
                  '#' || coalesce(json_extract(pr.value, '$.number'), '') || ' ' ||
                  coalesce(json_extract(pr.value, '$.repository'), '') || '#' || coalesce(json_extract(pr.value, '$.number'), '') || ' ' ||
                  coalesce(json_extract(pr.value, '$.url'), '') || ' ' ||
                  coalesce(json_extract(pr.value, '$.snapshot.title'), ''),
                  ' '
                )
                FROM json_each(json_extract(threads.payload_json, '$.pullRequests')) AS pr
                WHERE coalesce(json_extract(pr.value, '$.source'), '') <> 'stack-dismissed'
              ), '')
              WHEN json_valid(threads.payload_json)
                AND json_type(threads.payload_json, '$.linkedPullRequest') = 'object'
              THEN '#' || coalesce(json_extract(threads.payload_json, '$.linkedPullRequest.number'), '') || ' ' ||
                coalesce(json_extract(threads.payload_json, '$.linkedPullRequest.repository'), '') || '#' || coalesce(json_extract(threads.payload_json, '$.linkedPullRequest.number'), '') || ' ' ||
                coalesce(json_extract(threads.payload_json, '$.linkedPullRequest.url'), '')
              ELSE ''
            END AS pr_text,
            threads.updated_at AS thread_updated_at,
            threads.archived_rank
          FROM eligible_thread_candidates AS threads
          CROSS JOIN projection_projects AS projects
            ON projects.project_id = threads.project_id
          WHERE projects.deleted_at IS NULL
            AND CASE WHEN json_valid(threads.payload_json)
              THEN coalesce(json_extract(threads.payload_json, '$.lineage.relationshipToParent'), '')
              ELSE '' END <> 'subagent'
            AND threads.thread_id NOT LIKE 'director-worker:%'
            AND threads.thread_id NOT IN (
              SELECT thread_id
              FROM agent_owned_threads
              WHERE thread_id IS NOT NULL
            )
        ),
        metadata_candidates AS MATERIALIZED (
          SELECT
            threads.thread_id,
            threads.project_id,
            'user' AS source,
            CASE
              WHEN threads.title LIKE ${phrasePattern} ESCAPE '!' THEN threads.title
              WHEN coalesce(threads.branch, '') LIKE ${phrasePattern} ESCAPE '!' THEN threads.branch
              WHEN (${titleMatchesAllTokens}) THEN threads.title
              WHEN (${branchMatchesAllTokens}) THEN threads.branch
              ELSE coalesce(nullif(threads.title, ''), threads.branch, '')
            END AS match_text,
            NULL AS message_created_at,
            '' AS message_id,
            CASE
              WHEN threads.title LIKE ${phrasePattern} ESCAPE '!' THEN 0
              WHEN coalesce(threads.branch, '') LIKE ${phrasePattern} ESCAPE '!'
                OR threads.pr_text LIKE ${phrasePattern} ESCAPE '!' THEN 1
              WHEN (${titleMatchesAllTokens}) THEN 2
              ELSE 3
            END AS match_rank,
            threads.archived_rank,
            threads.thread_updated_at
          FROM eligible_threads AS threads
          WHERE (${metadataMatchesAllTokens})
        ),
        active_meta_gate AS MATERIALIZED (
          SELECT
            CASE WHEN COUNT(*) < ${limit} THEN 1 ELSE 0 END AS need_messages,
            COUNT(*) AS active_meta_count
          FROM metadata_candidates
          WHERE archived_rank = 0
        ),
        direct_message_candidates AS MATERIALIZED (
          ${directFtsCandidatesSql}
        ),
        active_split_gate AS MATERIALIZED (
          SELECT
            CASE
              WHEN (SELECT active_meta_count FROM active_meta_gate) +
                   (SELECT COUNT(DISTINCT thread_id) FROM direct_message_candidates WHERE archived_rank = 0) < ${limit}
              THEN 1
              ELSE 0
            END AS need_split
        ),
        partial_metadata_threads AS MATERIALIZED (
          SELECT *
          FROM eligible_threads AS threads
          WHERE ${splitRawArms.length > 0 ? sql`(SELECT need_split FROM active_split_gate) = 1` : sql`0`}
            AND (${metadataMatchesAnyToken})
            AND NOT EXISTS (
              SELECT 1
              FROM metadata_candidates AS matched
              WHERE matched.thread_id = threads.thread_id
            )
        ),
        candidate AS (
          SELECT * FROM metadata_candidates
          UNION ALL
          SELECT * FROM direct_message_candidates
          ${splitUnionSql}
        ),
        ranked AS (
          SELECT
            thread_id,
            project_id,
            source,
            match_text,
            message_created_at,
            match_rank,
            archived_rank,
            thread_updated_at,
            ROW_NUMBER() OVER (
              PARTITION BY thread_id
              ORDER BY
                match_rank ASC,
                message_created_at DESC,
                message_id ASC
            ) AS thread_match_rank
          FROM candidate
        )
        SELECT
          thread_id AS "threadId",
          project_id AS "projectId",
          source,
          match_text AS "matchText",
          message_created_at AS "messageCreatedAt"
        FROM ranked
        WHERE thread_match_rank = 1
        ORDER BY archived_rank ASC, match_rank ASC, thread_updated_at DESC, thread_id ASC
        LIMIT ${limit}
      `;
    },
  });

  const search: ThreadSearch["Service"]["search"] = Effect.fn("ThreadSearch.search")(
    function* (input) {
      const tokens = tokenizeSearchQuery(input.query, DEFAULT_MAX_SEARCH_TOKENS);
      if (tokens.length === 0) {
        return { matches: [] };
      }
      const phrase = normalizeSearchPhrase(input.query);
      const hasNul = tokens.some((token) => token.includes("\0"));
      const [firstToken, ...restTokens] = tokens;
      const toSearchToken = (token: string) => ({
        pattern: `%${escapeLikePattern(token)}%`,
        ftsTerm: hasNul ? null : quoteFts5TrigramToken(token),
      });
      const rows = yield* searchRows({
        phrasePattern: `%${escapeLikePattern(phrase)}%`,
        tokens: [toSearchToken(firstToken!), ...restTokens.map(toSearchToken)],
        ftsAndQuery: buildFts5TrigramPartialAndQuery(tokens),
        limit: input.limit ?? 50,
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ThreadSearchError({
              operation: Schema.isSchemaError(cause) ? "decode" : "query",
              cause,
            }),
        ),
      );
      return {
        matches: rows.map((row) => ({
          threadId: row.threadId,
          projectId: row.projectId,
          source: row.source,
          snippet: buildSearchSnippet(row.matchText, input.query),
          messageCreatedAt: row.messageCreatedAt,
        })),
      };
    },
  );

  return ThreadSearch.of({ search, originalRequest });
});

export const layer = Layer.effect(ThreadSearch, make);
