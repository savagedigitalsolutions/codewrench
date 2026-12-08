import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { settleAsyncResult } from "@t3tools/client-runtime/state/runtime";
import { AsyncResult } from "effect/unstable/reactivity";
import { useCallback } from "react";

import { runtime } from "../../lib/runtime";
import { sameThread, toggleMutedThread } from "../../persistence/mobile-preferences";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "../../state/preferences";
import { updateAgentAwarenessRegistrationPreferences } from "./remoteRegistration";

type ThreadRef = { readonly environmentId: string; readonly threadId: string };

/** Whether this phone muted the thread; a row re-renders only when its own answer changes. */
export function useThreadMuted(thread: ThreadRef): boolean {
  return useAtomValue(mobilePreferencesAtom, (preferences) =>
    AsyncResult.isSuccess(preferences)
      ? (preferences.value.mutedThreads ?? []).some((entry) => sameThread(entry, thread))
      : false,
  );
}

/**
 * Mutes or unmutes one thread's notifications on this phone. The direct path re-registers on its
 * own; CodeWrench Connect is told here, since the relay decides what to push.
 */
export function useToggleThreadMute() {
  const savePreferences = useAtomSet(updateMobilePreferencesAtom);
  return useCallback(
    (thread: ThreadRef) => {
      const stored = appAtomRegistry.get(mobilePreferencesAtom);
      if (!AsyncResult.isSuccess(stored)) return;
      const mutedThreads = toggleMutedThread(stored.value.mutedThreads, thread);
      savePreferences({ mutedThreads });
      void settleAsyncResult(() =>
        runtime.runPromiseExit(updateAgentAwarenessRegistrationPreferences({ mutedThreads })),
      );
    },
    [savePreferences],
  );
}
