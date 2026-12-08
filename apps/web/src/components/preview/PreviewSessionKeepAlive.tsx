import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";

import { useActivePreviewSessions } from "~/previewStateStore";

import { usePreviewSession } from "./usePreviewSession";

function ThreadPreviewSessionKeepAlive({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  // The sync atom is a family keyed by thread, so this shares one subscription
  // with PreviewView's own call instead of opening a second one.
  usePreviewSession(threadRef);
  return null;
}

/**
 * Keeps the preview session list/event sync running for every thread that has
 * preview tabs, even after the user navigates away from that thread. Without
 * it the per-thread sync idles out one second after PreviewView unmounts, and
 * the automation host's `liveTabs` report goes stale.
 */
export function PreviewSessionKeepAlive() {
  const sessions = useActivePreviewSessions();
  return (
    <>
      {Object.keys(sessions).flatMap((threadKey) => {
        const threadRef = parseScopedThreadKey(threadKey);
        return threadRef === null
          ? []
          : [<ThreadPreviewSessionKeepAlive key={threadKey} threadRef={threadRef} />];
      })}
    </>
  );
}
