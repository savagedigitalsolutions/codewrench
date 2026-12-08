import { useSyncExternalStore } from "react";

/**
 * Which environment has a connected Director voice call on this device, so avatars can show the
 * Director speaking. Written by `VoiceConversationControl`, which owns the call.
 */
let liveEnvironmentId: string | null = null;
const listeners = new Set<() => void>();

export function setDirectorCallLive(environmentId: string | null) {
  if (liveEnvironmentId === environmentId) return;
  liveEnvironmentId = environmentId;
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const read = () => liveEnvironmentId;

export function useDirectorCallLive(environmentId: string | null): boolean {
  const live = useSyncExternalStore(subscribe, read, read);
  return environmentId !== null && live === environmentId;
}
