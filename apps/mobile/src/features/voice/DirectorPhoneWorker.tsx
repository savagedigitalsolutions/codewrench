import { useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Alert, AppState } from "react-native";

import { useEnvironments } from "../../state/environments";
import { hasDirector } from "../director/director.logic";
import {
  directorCallTap,
  setDirectorCallTap,
  subscribeDirectorCallTap,
  TAP_KEPT_MS,
  takeDirectorCallTap,
} from "./directorCallTap";
import {
  answeredRing,
  callTarget,
  joinRing,
  subscribePhone,
  syncRings,
  takeCallRequest,
} from "./directorRing";
import type { Ring } from "./directorStream";
import { useMobileDirectorCall } from "./mobileDirectorCallContext";

/** How long a call waits for the server that Home shows first, and then for any server. */
const PATIENT_MS = 5_000;
const GIVE_UP_MS = 20_000;

/**
 * Turns what happens on the phone itself into Director calls: an answered ring, Siri, the Action
 * button, the app icon and a tapped Director alert. Lives in a null-rendering leaf, so its updates re-render nothing.
 */
export function DirectorPhoneWorker() {
  const { environments } = useEnvironments();
  const { active, setMinimized, startCall } = useMobileDirectorCall();
  const [answered, setAnswered] = useState<Ring | null>(null);
  const [open, setOpen] = useState(AppState.currentState === "active");
  const [asked, setAsked] = useState<"patient" | "any" | "last" | null>(null);
  const joinedRef = useRef<string | null>(null);
  const connectedKey = environments
    .filter((environment) => environment.connection.phase === "connected")
    .map((environment) => environment.environmentId)
    .sort()
    .join("\n");
  const connectedIds = useMemo(
    () => (connectedKey ? connectedKey.split("\n") : []),
    [connectedKey],
  );

  useEffect(() => {
    const pull = () => {
      void answeredRing().then(setAnswered, () => {});
      void syncRings(connectedIds);
      // Asked for just before the app opens. It keeps until then, and lapses if that never happens.
      if (AppState.currentState === "background") return;
      void takeCallRequest().then(
        (taken) => {
          if (taken) setAsked("patient");
        },
        () => {},
      );
    };
    pull();
    // oxlint-disable-next-line react/set-state-in-effect -- It may have opened before this listened.
    setOpen(AppState.currentState === "active");
    const unsubscribe = subscribePhone(pull);
    const appState = AppState.addEventListener("change", (state) => {
      setOpen(state === "active");
      if (state === "active") pull();
    });
    return () => {
      unsubscribe();
      appState.remove();
    };
  }, [connectedIds]);

  // The phone shows an answered ring as connecting, and gives up by itself if this never happens.
  const caller = environments.find(
    (environment) =>
      environment.environmentId === answered?.environmentId &&
      environment.connection.phase === "connected" &&
      environment.serverConfig !== null,
  );
  const join = useEffectEvent((ring: Ring, label: string) => {
    if (joinedRef.current === ring.ringId) return;
    joinedRef.current = ring.ringId;
    void joinRing(ring, label, startCall).catch(() => {});
  });
  const callerLabel = caller?.label;
  useEffect(() => {
    if (answered && callerLabel !== undefined) join(answered, callerLabel);
  }, [answered, callerLabel]);

  useEffect(() => {
    if (asked === null || asked === "last") return;
    const timer = setTimeout(
      () => setAsked(asked === "patient" ? "any" : "last"),
      asked === "patient" ? PATIENT_MS : GIVE_UP_MS - PATIENT_MS,
    );
    return () => clearTimeout(timer);
  }, [asked]);
  const target =
    asked === null
      ? undefined
      : (callTarget(environments, asked === "patient") ??
        (asked === "last"
          ? environments.find(
              ({ serverConfig }) => serverConfig !== null && hasDirector({ serverConfig }),
            )
          : undefined));
  const place = useEffectEvent(() => {
    // Asked for with the app open. Nobody expects a call from an app that was left meanwhile.
    if (AppState.currentState === "background") return;
    if (active) setMinimized(false);
    else if (target)
      void startCall({ environmentId: target.environmentId, label: target.label }).catch(() => {});
    else Alert.alert("Director Not Found", "Turn on the Director on a connected computer first.");
  });
  const ready = asked !== null && (active || target !== undefined || asked === "last");
  useEffect(() => {
    if (!ready) return;
    // oxlint-disable-next-line react/set-state-in-effect -- The request is used up by placing it.
    setAsked(null);
    place();
  }, [ready]);

  const tap = useSyncExternalStore(subscribeDirectorCallTap, directorCallTap, directorCallTap);
  const tapped = environments.find(
    (environment) =>
      environment.environmentId === tap?.environmentId &&
      environment.connection.phase === "connected" &&
      environment.serverConfig !== null,
  );
  // The alert's own screen is already open, so a server that stays away needs no message.
  useEffect(() => {
    if (tap === null) return;
    const timer = setTimeout(() => setDirectorCallTap(null), TAP_KEPT_MS);
    return () => clearTimeout(timer);
  }, [tap]);
  const callAboutTap = useEffectEvent(() => {
    const tap = takeDirectorCallTap();
    if (tap === null) return;
    // Never a second call: a running one comes to the front and goes on.
    if (active) setMinimized(false);
    else if (tapped?.serverConfig && hasDirector({ serverConfig: tapped.serverConfig }))
      void startCall({
        environmentId: tapped.environmentId,
        label: tapped.label,
        topicId: tap.topicId,
      }).catch(() => {});
  });
  // A tap can arrive while the app is still coming to the front. It keeps until then.
  const tapReady = open && tap !== null && (active || tapped !== undefined);
  useEffect(() => {
    if (tapReady) callAboutTap();
  }, [tapReady]);
  return null;
}
