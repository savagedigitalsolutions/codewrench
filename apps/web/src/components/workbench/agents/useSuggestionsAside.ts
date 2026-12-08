import { inboxKeys } from "@t3tools/shared/inboxState";
import { useCallback, useMemo } from "react";

import { inboxPut, inboxRemove, useInboxState } from "../inboxStateStore";

/**
 * Suggestions put aside with Not now, the same on every device. Each entry is a `suggestionKey`,
 * so a suggestion the Director changes comes back by itself.
 */
export function useSuggestionsAside(environmentId: string | null) {
  const list = useInboxState(environmentId).suggestionsAside;
  const aside = useMemo(() => inboxKeys(list), [list]);
  const putAside = useCallback(
    (key: string) => {
      if (environmentId) inboxPut(environmentId, "suggestionsAside", key);
    },
    [environmentId],
  );
  const bringBack = useCallback(
    (key: string) => {
      if (environmentId) inboxRemove(environmentId, "suggestionsAside", key);
    },
    [environmentId],
  );
  return { aside, putAside, bringBack };
}
