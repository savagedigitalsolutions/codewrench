import { Maximize2, Minimize2, X } from "lucide-react";
import { useEffect } from "react";

import { Button } from "../../ui/button";
import { useWorkbenchStore } from "../workbenchStore";

/** Keys typed into the chat or a dialog are theirs; Escape closes the panel from anywhere else. */
const escapeBelongsElsewhere = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable ||
    target.closest("input, textarea, select, [role='dialog'], [role='menu']") !== null);

/** Above a conversation opened beside Today or Work: make it bigger, or go back to the board. */
export function AgentPeekBar() {
  const peek = useWorkbenchStore((state) => state.agentPeek);
  const setPeek = useWorkbenchStore((state) => state.setAgentPeek);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (escapeBelongsElsewhere(event.target)) return;
      setPeek(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [setPeek]);
  return (
    <div data-wb-peek-bar="">
      <Button
        size="sm"
        variant="ghost"
        data-wb-peek-size=""
        onClick={() => setPeek(peek === "full" ? "side" : "full", true)}
      >
        {peek === "full" ? (
          <Minimize2 size={14} aria-hidden />
        ) : (
          <Maximize2 size={14} aria-hidden />
        )}
        {peek === "full" ? "Side by Side" : "Full Size"}
      </Button>
      <Button size="sm" variant="ghost" onClick={() => setPeek(null)}>
        <X size={14} aria-hidden />
        Close
      </Button>
    </div>
  );
}
