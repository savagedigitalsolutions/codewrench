import type { VoiceMeter } from "@t3tools/client-runtime/voice-conversation/meter";
import { useEffect, useRef } from "react";
import type { CallLight } from "./callState";

/**
 * The light behind a call. It breathes from the top while the Director speaks and from the bottom
 * while it listens, and swells with the voice. The orb itself never changes size.
 */
export function DirectorCallGlow({ light, meter }: { light: CallLight; meter: VoiceMeter }) {
  const host = useRef<HTMLDivElement | null>(null);
  // Written straight to the element: a voice changes many times a second and only the light moves.
  useEffect(() => {
    const show = () => {
      const { audioLevel, silenceProgress } = meter.getSnapshot();
      host.current?.style.setProperty("--call-level", audioLevel.toFixed(2));
      host.current?.style.setProperty("--call-silence", silenceProgress.toFixed(2));
    };
    show();
    return meter.subscribe(show);
  }, [meter]);
  return (
    <div ref={host} data-voice-glow={light} aria-hidden="true">
      <div data-voice-glow-side="top">
        <span />
        <span />
        <span />
      </div>
      <div data-voice-glow-side="bottom">
        <span />
        <span />
        <span />
      </div>
    </div>
  );
}
