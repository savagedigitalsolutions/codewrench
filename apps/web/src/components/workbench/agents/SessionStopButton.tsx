import type { ScopedThreadRef } from "@t3tools/contracts";
import { useRef, useState } from "react";

import { threadEnvironment } from "../../../state/threads";
import { useAtomCommand } from "../../../state/use-atom-command";
import { Button } from "../../ui/button";

/** Interrupts the current run through the same command as the conversation's Stop control. */
export function SessionStopButton({
  target,
  onStopped,
}: {
  target: ScopedThreadRef;
  onStopped?: () => void;
}) {
  const interrupt = useAtomCommand(threadEnvironment.interruptTurn, { reportFailure: false });
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  return (
    <div>
      <Button
        size="sm"
        variant="ghost"
        disabled={busy}
        onClick={async () => {
          if (inFlight.current) return;
          inFlight.current = true;
          setBusy(true);
          setFeedback(null);
          try {
            const result = await interrupt({
              environmentId: target.environmentId,
              input: { threadId: target.threadId },
            });
            setFeedback(
              result._tag === "Success"
                ? "Session Stopped"
                : "Could Not Stop This Session. Open the Full Transcript to Try Again.",
            );
            if (result._tag === "Success") onStopped?.();
          } finally {
            inFlight.current = false;
            setBusy(false);
          }
        }}
      >
        {busy ? "Stopping…" : "Stop"}
      </Button>
      {feedback && <p role="status">{feedback}</p>}
    </div>
  );
}
