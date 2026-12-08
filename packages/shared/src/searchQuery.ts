export const DEFAULT_MAX_SEARCH_TOKENS = 6;

export const TEXT_SEARCH_MATCH_SCORE = {
  primaryPhrase: 4,
  primaryTokens: 3,
  secondaryPhrase: 2,
  combinedTokens: 1,
} as const;

export interface SearchHighlightSegment {
  readonly text: string;
  readonly highlighted: boolean;
  readonly start: number;
}

/**
 * Normalizes a search query into collapsed-whitespace lowercase form for
 * contiguous phrase checks.
 */
export function normalizeSearchPhrase(query: string): string {
  return query.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * Splits a search query on whitespace into lowercase, deduplicated tokens in
 * first-seen order, capped at `maxTokens` so long pasted strings cannot cause
 * unbounded SQL or client-side token loops.
 */
export function tokenizeSearchQuery(
  query: string,
  maxTokens = DEFAULT_MAX_SEARCH_TOKENS,
): ReadonlyArray<string> {
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) {
    return [];
  }
  const limit = Math.floor(maxTokens);
  if (limit <= 0) {
    return [];
  }

  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const match of query.matchAll(/\S+/g)) {
    const token = match[0].toLowerCase();
    if (seen.has(token)) {
      continue;
    }
    seen.add(token);
    tokens.push(token);
    if (tokens.length >= limit) {
      break;
    }
  }
  return tokens;
}

function normalizeField(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim().replace(/\s+/g, " ").toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

function normalizeFields(fields: ReadonlyArray<string | null | undefined>): ReadonlyArray<string> {
  const result: string[] = [];
  for (const field of fields) {
    const normalized = normalizeField(field);
    if (normalized !== null) {
      result.push(normalized);
    }
  }
  return result;
}

function resolveTokens(queryOrTokens: string | ReadonlyArray<string>): ReadonlyArray<string> {
  if (typeof queryOrTokens === "string") {
    return tokenizeSearchQuery(queryOrTokens);
  }
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const raw of queryOrTokens) {
    for (const token of tokenizeSearchQuery(raw, DEFAULT_MAX_SEARCH_TOKENS - tokens.length)) {
      if (!seen.has(token)) {
        seen.add(token);
        tokens.push(token);
      }
    }
    if (tokens.length >= DEFAULT_MAX_SEARCH_TOKENS) {
      break;
    }
  }
  return tokens;
}

/**
 * Returns `true` when `queryOrTokens` yields at least one token and every
 * token appears somewhere across `fields`. Tokens never falsely bridge across
 * adjacent fields.
 */
export function matchesAllSearchTokens(
  fields: ReadonlyArray<string | null | undefined>,
  queryOrTokens: string | ReadonlyArray<string>,
): boolean {
  const tokens = resolveTokens(queryOrTokens);
  if (tokens.length === 0) {
    return false;
  }
  const normalizedFields = normalizeFields(fields);
  if (normalizedFields.length === 0) {
    return false;
  }
  return tokens.every((token) => normalizedFields.some((field) => field.includes(token)));
}

/**
 * Scores how well `primaryFields` (e.g. thread title, branch, PR refs) and
 * optional `secondaryFields` (e.g. project name, preview text) match `query`:
 *
 * 1. Contiguous phrase in a primary field (`4`)
 * 2. All tokens present across primary fields (`3`)
 * 3. Contiguous phrase in a secondary field or across primary + secondary (`2`)
 * 4. All tokens present across primary + secondary fields (`1`)
 * 5. `null` when the query is empty or not every token matches.
 */
export function scoreTextSearchMatch(input: {
  readonly primaryFields: ReadonlyArray<string | null | undefined>;
  readonly secondaryFields?: ReadonlyArray<string | null | undefined>;
  readonly query: string;
}): number | null {
  const tokens = tokenizeSearchQuery(input.query);
  if (tokens.length === 0) {
    return null;
  }

  const primary = normalizeFields(input.primaryFields);
  const secondary = input.secondaryFields ? normalizeFields(input.secondaryFields) : [];
  const allFields = secondary.length > 0 ? [...primary, ...secondary] : primary;
  if (allFields.length === 0) {
    return null;
  }

  const matchesEveryTokenInAll = tokens.every((token) =>
    allFields.some((field) => field.includes(token)),
  );
  if (!matchesEveryTokenInAll) {
    return null;
  }

  const phrase = normalizeSearchPhrase(input.query);
  if (phrase.length > 0 && primary.some((field) => field.includes(phrase))) {
    return TEXT_SEARCH_MATCH_SCORE.primaryPhrase;
  }

  if (
    primary.length > 0 &&
    tokens.every((token) => primary.some((field) => field.includes(token)))
  ) {
    return TEXT_SEARCH_MATCH_SCORE.primaryTokens;
  }

  if (
    phrase.length > 0 &&
    (secondary.some((field) => field.includes(phrase)) ||
      [...primary, ...secondary].join(" ").includes(phrase) ||
      [...secondary, ...primary].join(" ").includes(phrase))
  ) {
    return TEXT_SEARCH_MATCH_SCORE.secondaryPhrase;
  }

  return TEXT_SEARCH_MATCH_SCORE.combinedTokens;
}

function foldCasePreservingCodeUnits(value: string): string {
  return value.replace(/\p{Lu}/gu, (character) => {
    const lower = character.toLowerCase();
    return lower.length === character.length ? lower : character;
  });
}

/**
 * Splits `text` into highlighted and non-highlighted segments for a single- or
 * multi-word search `query`, highlighting both contiguous phrase matches and
 * individual query tokens while preserving exact UTF-16 slice offsets.
 */
export function splitSearchHighlightSegments(
  text: string,
  query: string,
): ReadonlyArray<SearchHighlightSegment> {
  const tokens = tokenizeSearchQuery(query);
  if (text.length === 0 || tokens.length === 0) {
    return [{ text, highlighted: false, start: 0 }];
  }

  const foldedText = foldCasePreservingCodeUnits(text);
  const foldedPhrase = foldCasePreservingCodeUnits(query.trim().replace(/\s+/g, " "));
  const needles =
    tokens.length > 1 && foldedPhrase.length > 0
      ? [foldedPhrase, ...tokens.map(foldCasePreservingCodeUnits)]
      : tokens.map(foldCasePreservingCodeUnits);

  const intervals: Array<{ start: number; end: number }> = [];
  for (const needle of needles) {
    if (needle.length === 0) {
      continue;
    }
    let cursor = 0;
    while (cursor < foldedText.length) {
      const matchIndex = foldedText.indexOf(needle, cursor);
      if (matchIndex === -1) {
        break;
      }
      intervals.push({ start: matchIndex, end: matchIndex + needle.length });
      cursor = matchIndex + Math.max(1, needle.length);
    }
  }

  if (intervals.length === 0) {
    return [{ text, highlighted: false, start: 0 }];
  }

  intervals.sort((left, right) => left.start - right.start || right.end - left.end);
  const merged: Array<{ start: number; end: number }> = [];
  for (const interval of intervals) {
    const previous = merged[merged.length - 1];
    if (previous && interval.start <= previous.end) {
      if (interval.end > previous.end) {
        previous.end = interval.end;
      }
    } else {
      merged.push({ ...interval });
    }
  }

  const segments: SearchHighlightSegment[] = [];
  let cursor = 0;
  for (const range of merged) {
    if (range.start > cursor) {
      segments.push({
        text: text.slice(cursor, range.start),
        highlighted: false,
        start: cursor,
      });
    }
    segments.push({
      text: text.slice(range.start, range.end),
      highlighted: true,
      start: range.start,
    });
    cursor = range.end;
  }
  if (cursor < text.length) {
    segments.push({
      text: text.slice(cursor),
      highlighted: false,
      start: cursor,
    });
  }
  return segments;
}
