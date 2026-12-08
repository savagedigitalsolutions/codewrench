import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/unstable/reactivity";
import { useEffect } from "react";

import { settledThreadsRequestedAtom } from "../../state/settled-threads";

/**
 * Asks for settled threads once the list needs them (shelf open or a search),
 * and reports whether they are still not loaded, so the shelf can offer to open.
 */
export function useSettledThreadsOnDemand(needed: boolean): { readonly settledNotLoaded: boolean } {
  const requested = useAtomValue(settledThreadsRequestedAtom);
  const setRequested = useAtomSet(settledThreadsRequestedAtom);
  const isRequested = AsyncResult.isSuccess(requested) && requested.value;
  useEffect(() => {
    if (needed && AsyncResult.isSuccess(requested) && !requested.value) setRequested(true);
  }, [needed, requested, setRequested]);
  return { settledNotLoaded: AsyncResult.isSuccess(requested) && !isRequested };
}
