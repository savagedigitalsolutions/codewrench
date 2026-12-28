import type { EnvironmentId } from "@t3tools/contracts";
import { Mic, Phone } from "lucide-react";
import { useServerConfigs } from "../state/entities";
import { useDirectorCallLive } from "./directorCallLive";
import { DirectorMiniEqualizer } from "./DirectorVoiceOrb";
import { callDirector } from "./voiceActions";

/**
 * Talk to the Director from the Agents header or the microphone in the Today composer.
 * The panel offers typed interaction when local speech is unavailable.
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
  const live = useDirectorCallLive(environmentId);
  if (!enabled || !environmentId) return null;
  return (
    <span data-wb-call-director-wrap="">
      <button
        type="button"
        data-wb-call-director={size}
        data-wb-call-director-live={live ? "true" : undefined}
        aria-label={live ? "Director call active — open call panel" : "Call Director"}
        onClick={() => callDirector(environmentId)}
      >
        {size === "composer" ? (
          live ? (
            <DirectorMiniEqualizer active phase="speaking" />
          ) : (
            <Mic size={16} aria-hidden />
          )
        ) : live ? (
          <>
            <DirectorMiniEqualizer active phase="speaking" />
            On Call
          </>
        ) : (
          <>
            <Phone size={16} aria-hidden />
            <span>
              Call<span data-wb-call-director-name=""> Director</span>
            </span>
          </>
        )}
      </button>
    </span>
  );
}
