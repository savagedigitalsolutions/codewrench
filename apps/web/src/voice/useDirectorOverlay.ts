import type { DesktopDirectorOverlayState, DirectorCallAction } from "@t3tools/contracts";
import { useEffect, useEffectEvent } from "react";
import type { VoiceConnectionState } from "./liveConnection";

function callPhase(
  state: VoiceConnectionState,
  thinking: boolean,
): DesktopDirectorOverlayState["phase"] {
  if (state.userSpeaking && !state.muted) return "hearing";
  if (state.transcribing) return "transcribing";
  if (thinking) return "working";
  if (state.speaking) return "speaking";
  return "listening";
}

export function useDirectorOverlay({
  directorCallId,
  state,
  open,
  thinking,
  awaitingConfirmation,
  textOnly,
  problem,
  onAction,
  minimize,
}: {
  directorCallId: string | null;
  state: VoiceConnectionState;
  open: boolean;
  thinking: boolean;
  awaitingConfirmation: boolean;
  textOnly: boolean;
  /** Shown in the floating window, which stays open so the fault is seen. */
  problem: { readonly title: string; readonly text: string } | null;
  onAction: (id: string, action: DirectorCallAction) => void;
  minimize: () => void;
}) {
  const bridge = window.desktopBridge;
  const supported = Boolean(bridge?.setDirectorOverlay && bridge.onDirectorOverlayAction);
  const live = supported && state.phase === "connected" ? directorCallId : null;
  const callId = open ? null : live;
  // A desktop app from before problems were sent shows these states instead, and never "Listening".
  const phase = problem && !textOnly ? "working" : callPhase(state, thinking);
  const muted = state.muted || textOnly;
  const title = problem?.title;
  const text = problem?.text;
  const onBlur = useEffectEvent(minimize);
  const receive = useEffectEvent((id: string, action: DirectorCallAction) => {
    if (callId === id) onAction(id, action);
  });

  useEffect(() => {
    if (!live || !open) return;
    const float = () => onBlur();
    if (!document.hasFocus()) float();
    window.addEventListener("blur", float);
    return () => window.removeEventListener("blur", float);
  }, [live, open]);

  // Keep the same native panel and its private draft across meter and status changes.
  useEffect(() => {
    if (!callId || !bridge) return;
    let active = true;
    const unsubscribe = bridge.onDirectorOverlayAction?.((id, action) => {
      if (!active || id !== callId) return;
      if (action._tag === "end") active = false;
      receive(id, action);
    });
    return () => {
      active = false;
      unsubscribe?.();
      void bridge.setDirectorOverlay?.(null).catch(() => undefined);
    };
  }, [callId, bridge]);

  useEffect(() => {
    if (!callId) return;
    void bridge
      ?.setDirectorOverlay?.({
        callId,
        phase,
        muted,
        awaitingConfirmation,
        ...(textOnly ? { textOnly } : {}),
        ...(title === undefined ? {} : { problem: { title, text: text ?? "" } }),
      })
      .catch(() => undefined);
  }, [bridge, callId, phase, muted, awaitingConfirmation, textOnly, title, text]);
  return Boolean(live);
}
