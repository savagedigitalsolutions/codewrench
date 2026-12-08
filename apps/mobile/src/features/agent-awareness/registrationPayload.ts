import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_NOTIFY_MIN_RUN_SECONDS } from "@t3tools/contracts/settings";
import type { RelayDeviceRegistrationRequest } from "@t3tools/contracts/relay";

import type { Preferences } from "../../persistence/mobile-preferences";
import { supportsAgentAwarenessPush } from "./capabilities";

// Development builds are Xcode-signed and receive sandbox APNs tokens;
// preview and production builds are distribution-signed and use production
// APNs. The relay routes each device's pushes accordingly.
export function resolveApsEnvironment(appVariant: unknown): "sandbox" | "production" {
  return appVariant === "development" ? "sandbox" : "production";
}

/** The per-event switches as the server and relay read them; an unset switch is on. */
export function notificationEventPreferences(preferences: Preferences) {
  return {
    notifyOnApproval: preferences.notifyOnApproval !== false,
    notifyOnInput: preferences.notifyOnInput !== false,
    notifyOnCompletion: preferences.notifyOnCompletion !== false,
    notifyOnFailure: preferences.notifyOnFailure !== false,
    notifyOnDirectorAsk: preferences.notifyOnDirectorAsk !== false,
  };
}

/** The time zone this phone is in now; quiet hours are read in it. */
export function currentTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/** Quiet hours as the server and relay read them, with the phone's time zone; nothing when off. */
export function notificationQuietHours(preferences: Preferences, timeZone = currentTimeZone()) {
  const quiet = preferences.notifyQuietHours;
  return quiet ? { quietHours: { start: quiet.start, end: quiet.end, timeZone } } : {};
}

/** Threads muted on this phone, as the server and relay read them; nothing when none are. */
export function notificationMutedThreads(preferences: Preferences) {
  const muted = preferences.mutedThreads ?? [];
  return muted.length === 0
    ? {}
    : {
        mutedThreads: muted.map((entry) => ({
          environmentId: EnvironmentId.make(entry.environmentId),
          threadId: ThreadId.make(entry.threadId),
        })),
      };
}

export function makeRelayDeviceRegistrationRequest(
  input: {
    readonly deviceId: string;
    readonly label: string;
    readonly appVersion?: string;
    readonly bundleId?: string;
    readonly apsEnvironment?: "sandbox" | "production";
    readonly pushToken?: string;
    readonly pushToStartToken?: string;
    readonly notificationsEnabled: boolean;
    readonly preferences: Preferences;
  } & (
    | { readonly platform?: "ios"; readonly iosMajorVersion: number }
    | { readonly platform: "android"; readonly androidApiLevel: number }
  ),
): RelayDeviceRegistrationRequest {
  const pushAvailable = supportsAgentAwarenessPush();
  const liveActivitiesEnabled = pushAvailable && input.preferences.liveActivitiesEnabled !== false;
  return {
    deviceId: input.deviceId,
    label: input.label,
    platform: input.platform ?? "ios",
    ...(input.platform === "android"
      ? { androidApiLevel: input.androidApiLevel }
      : { iosMajorVersion: input.iosMajorVersion }),
    appVersion: input.appVersion,
    ...(input.bundleId ? { bundleId: input.bundleId } : {}),
    ...(input.apsEnvironment ? { apsEnvironment: input.apsEnvironment } : {}),
    ...(input.pushToken ? { pushToken: input.pushToken } : {}),
    ...(input.pushToStartToken ? { pushToStartToken: input.pushToStartToken } : {}),
    preferences: {
      liveActivitiesEnabled,
      notificationsEnabled: pushAvailable && input.notificationsEnabled,
      ...notificationEventPreferences(input.preferences),
      minRunSeconds: input.preferences.notifyMinRunSeconds ?? DEFAULT_NOTIFY_MIN_RUN_SECONDS,
      ...notificationQuietHours(input.preferences),
      ...notificationMutedThreads(input.preferences),
    },
  };
}
