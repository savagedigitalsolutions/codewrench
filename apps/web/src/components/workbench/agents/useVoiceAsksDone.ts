import type { InboxState } from "@t3tools/contracts";
import { useCallback, useMemo } from "react";

import { inboxPut, useInboxState } from "../inboxStateStore";

export const voiceAsksDoneSet = (list: InboxState["voiceAsksDone"]): ReadonlySet<number> =>
  new Set(list.map((entry) => Number(entry.key)).filter(Number.isFinite));

/**
 * Which "Finish this on screen" cards were marked done, the same on every device. The card only
 * points at work to do on screen; marking it done is how it is put away.
 */
export function useVoiceAsksDone(environmentId: string | null) {
  const list = useInboxState(environmentId).voiceAsksDone;
  const done = useMemo(() => voiceAsksDoneSet(list), [list]);
  const markDone = useCallback(
    (sequence: number) => {
      if (environmentId) inboxPut(environmentId, "voiceAsksDone", String(sequence));
    },
    [environmentId],
  );
  return { done, markDone };
}
