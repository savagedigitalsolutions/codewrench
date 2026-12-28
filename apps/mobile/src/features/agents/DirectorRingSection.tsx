import { requestRecordingPermissionsAsync } from "expo-audio";
import { useCallback, useEffect, useState } from "react";

import { AppText as Text } from "../../components/AppText";
import { SettingsActionRow } from "../settings/components/SettingsActionRow";
import { SettingsSection } from "../settings/components/SettingsSection";
import type { SettingsTarget } from "../settings/settings-environment-filter";
import { canRing, lastRing, lastRingText, testAnswerText, testRing } from "../voice/directorRing";

const CHECK_MS = 5_000;
/** An older ring says nothing about the test the owner is doing now. */
const RECENT_MS = 60 * 60_000;

/** A way to try a ring. Absent on phones and builds that cannot ring. */
export function DirectorRingSection(props: { readonly target: SettingsTarget }) {
  return canRing() ? <RingSettings target={props.target} /> : null;
}

function RingSettings({ target }: { readonly target: SettingsTarget }) {
  const { environmentId, serverConfig } = target;
  const director2 = serverConfig.settings.director2;
  const connected = target.connection.phase === "connected";
  const on = director2?.voiceDirectorRing === true;
  const [asking, setAsking] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  // The phone may be locked or the app closed in between, so this looks again until it knows.
  const [waiting, setWaiting] = useState(true);

  const check = useCallback(async () => {
    const ring = await lastRing(environmentId);
    const now = Date.now();
    const text = ring ? lastRingText(ring, now) : null;
    if (ring === undefined || (ring && text === null)) return;
    setWaiting(false);
    if (ring && now - Date.parse(ring.requestedAt) < RECENT_MS) setStatus(text);
  }, [environmentId]);
  useEffect(() => {
    if (!on || !connected || !waiting) return;
    // oxlint-disable-next-line react/set-state-in-effect -- State updates happen after the server answers.
    void check();
    const timer = setInterval(() => void check(), CHECK_MS);
    return () => clearInterval(timer);
  }, [check, connected, on, waiting]);

  const test = async () => {
    setAsking(true);
    try {
      // Nobody can give permission on a locked phone.
      const { granted } = await requestRecordingPermissionsAsync();
      if (!granted) {
        setStatus("Allow the microphone for this app in iPhone Settings first.");
        return;
      }
      const answer = await testRing(environmentId);
      setStatus(testAnswerText(answer));
      setWaiting(answer?.result === "ringing");
    } catch {
      setStatus("Could not ask for a test ring. Try again.");
    } finally {
      setAsking(false);
    }
  };

  return (
    <SettingsSection title="Calls From the Director">
      <SettingsActionRow
        icon="bell"
        label="Test Ring"
        disabled={asking || !connected}
        loading={asking}
        onPress={() => void test()}
      />
      {status ? (
        <Text accessibilityRole="alert" className="px-4 pb-4 text-sm text-foreground-muted">
          {status}
        </Text>
      ) : null}
    </SettingsSection>
  );
}
