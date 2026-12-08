import { createVoiceConversationAtoms } from "@t3tools/client-runtime/state/voice-conversation";
import type { EnvironmentId } from "@t3tools/contracts";
import { useEffect, useState } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { useAtomCommand } from "../state/use-atom-command";

export const voiceCommands = createVoiceConversationAtoms(connectionAtomRuntime);

/** Sent after a voice key is saved or removed, so every place that shows key status re-reads it. */
const VOICE_KEY_CHANGED = "workbench:voice-key-changed";
export const announceVoiceKeyChanged = () => window.dispatchEvent(new Event(VOICE_KEY_CHANGED));
export const NO_VOICE_KEY_MESSAGE = "Add a voice key in Settings to call the Director.";

interface VoiceKeyStatus {
  readonly local: boolean;
  readonly openai: boolean;
  readonly elevenlabs: boolean;
  readonly gemini: boolean;
}

/** Which voice providers the environment's server has ready; null while unknown or unreachable. */
export function useVoiceKeyStatus(environmentId: EnvironmentId | null): VoiceKeyStatus | null {
  const status = useAtomCommand(voiceCommands.status, { reportFailure: false });
  const [value, setValue] = useState<{ environmentId: string; status: VoiceKeyStatus } | null>(
    null,
  );
  useEffect(() => {
    if (!environmentId) return;
    let cancelled = false;
    const read = () =>
      void status({ environmentId, input: {} }).then((result) => {
        if (cancelled || result._tag !== "Success") return;
        setValue({
          environmentId,
          status: {
            local: result.value.localConfigured,
            openai: result.value.configured,
            elevenlabs: result.value.elevenLabsConfigured,
            gemini: result.value.geminiConfigured,
          },
        });
      });
    read();
    window.addEventListener(VOICE_KEY_CHANGED, read);
    return () => {
      cancelled = true;
      window.removeEventListener(VOICE_KEY_CHANGED, read);
    };
  }, [environmentId, status]);
  return value && value.environmentId === environmentId ? value.status : null;
}
