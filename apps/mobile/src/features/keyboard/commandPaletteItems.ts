import {
  normalizeSearchPhrase,
  scoreTextSearchMatch,
  TEXT_SEARCH_MATCH_SCORE,
  tokenizeSearchQuery,
} from "@t3tools/shared/searchQuery";

export interface CommandPaletteItem {
  readonly key: string;
  readonly kind: "action" | "project" | "thread";
  readonly title: string;
  readonly detail?: string;
  readonly searchTerms: ReadonlyArray<string>;
  readonly run: () => void;
}

/** `>` narrows to actions, matching the desktop palette. Stable ties retain recent-thread order. */
export function filterCommandPaletteItems(
  items: ReadonlyArray<CommandPaletteItem>,
  query: string,
  matchedThreadKeys: ReadonlySet<string>,
) {
  const actionsOnly = query.startsWith(">");
  const effectiveQuery = actionsOnly ? query.slice(1) : query;
  const tokens = tokenizeSearchQuery(effectiveQuery);
  const normalizedPhrase = normalizeSearchPhrase(effectiveQuery);

  return items
    .flatMap((item, index) => {
      if (actionsOnly && item.kind !== "action") return [];
      if (tokens.length === 0) return item.kind === "project" ? [] : [{ item, rank: 0, index }];
      const title = item.title.toLocaleLowerCase();
      const score = scoreTextSearchMatch({
        primaryFields: [item.title],
        secondaryFields: item.searchTerms,
        query: effectiveQuery,
      });
      if (score !== null) {
        const rank =
          title === normalizedPhrase
            ? 6
            : title.startsWith(normalizedPhrase)
              ? 5
              : score === TEXT_SEARCH_MATCH_SCORE.primaryPhrase
                ? 4
                : score === TEXT_SEARCH_MATCH_SCORE.primaryTokens
                  ? 3
                  : score === TEXT_SEARCH_MATCH_SCORE.secondaryPhrase
                    ? 2
                    : 1;
        return [{ item, rank, index }];
      }
      if (item.kind === "thread" && matchedThreadKeys.has(item.key)) {
        return [{ item, rank: 0, index }];
      }
      return [];
    })
    .sort((left, right) => right.rank - left.rank || left.index - right.index)
    .map(({ item }) => item);
}

export function nextPaletteIndex(index: number, direction: -1 | 1, count: number) {
  return count === 0 ? 0 : (index + direction + count) % count;
}
