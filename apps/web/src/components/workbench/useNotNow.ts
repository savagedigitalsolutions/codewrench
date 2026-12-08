import { inboxKeys } from "@t3tools/shared/inboxState";
import { useCallback, useMemo } from "react";

import { inboxPut, inboxRemove, useInboxState } from "./inboxStateStore";

/**
 * Task cards put off with Not now, the same on every device (Bring back undoes it). Each entry is
 * a `notNowKey`, so a new question on the same task shows again.
 */
export function useNotNow(environmentId: string | null) {
  const list = useInboxState(environmentId).notNow;
  const keys = useMemo(() => inboxKeys(list), [list]);
  const putOff = useCallback(
    (key: string) => {
      if (environmentId) inboxPut(environmentId, "notNow", key);
    },
    [environmentId],
  );
  const bringBack = useCallback(
    (key: string) => {
      if (environmentId) inboxRemove(environmentId, "notNow", key);
    },
    [environmentId],
  );
  return { keys, putOff, bringBack };
}
