import type { EnvironmentId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { Mic, Phone } from "lucide-react";
import { useServerConfigs } from "../state/entities";
import { callDirector } from "./voiceActions";
import { NO_VOICE_KEY_MESSAGE, useVoiceKeyStatus } from "./voiceKeyStatus";

/**
 * Talk to the Director from the Agents header or the microphone in the Today composer.
 * Hidden while its switch is off; disabled, with a link to Settings, while no voice provider is ready.
 */
export function CallDirectorButton({
  environmentId,
  size = "default",
}: {
  environmentId: EnvironmentId | null;
  size?: "default" | "composer";
}) {
  const config = useServerConfigs().get(environmentId as EnvironmentId);
  const enabled = Boolean(environmentId && config?.settings.director2?.voiceDirectorCall);
  const keys = useVoiceKeyStatus(enabled ? environmentId : null);
  const navigate = useNavigate();
  if (!enabled || !environmentId) return null;
  const noKey = keys !== null && !keys.local && !keys.openai && !keys.elevenlabs && !keys.gemini;
  return (
    <span data-wb-call-director-wrap="">
      <button
        type="button"
        data-wb-call-director={size}
        aria-label="Call Director"
        disabled={noKey}
        aria-describedby={noKey ? `call-director-no-key-${size}` : undefined}
        onClick={() => callDirector(environmentId)}
      >
        {size === "composer" ? (
          <Mic size={16} aria-hidden />
        ) : (
          <>
            <Phone size={16} aria-hidden />
            Call Director
          </>
        )}
      </button>
      {noKey && (
        <button
          type="button"
          id={`call-director-no-key-${size}`}
          data-wb-call-director-hint=""
          onClick={() => void navigate({ to: "/settings/general", hash: "voice-calls" })}
        >
          {NO_VOICE_KEY_MESSAGE}
        </button>
      )}
    </span>
  );
}
