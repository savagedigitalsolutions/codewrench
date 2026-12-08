import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useRef, useState } from "react";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { InlineButton } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";

/**
 * Undoes an automatic split from the card it left in the original thread: the threads it opened
 * are archived and the first message runs here. Offered only while this thread has not run
 * anything; the server refuses it once a split thread finished work, and says why.
 */
export function KeepTogetherButton(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const keepTogether = useAtomCommand(threadEnvironment.keepTogether, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const onClick = async () => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    try {
      const result = await keepTogether({
        environmentId: props.environmentId,
        input: { threadId: props.threadId },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not keep the message together",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      }
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };
  return (
    <InlineButton
      aria-label="Keep together: archive the split threads and run the whole message in this thread"
      disabled={busy}
      onClick={(event) => {
        event.stopPropagation();
        void onClick();
      }}
    >
      Keep together
    </InlineButton>
  );
}
