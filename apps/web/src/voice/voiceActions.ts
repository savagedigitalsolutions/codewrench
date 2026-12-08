import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
/** A call to one agent's thread, or to the Director over the whole board. */
export type VoiceTarget =
  | { kind?: "thread"; environmentId: EnvironmentId; threadId: ThreadId; name: string }
  | { kind: "director"; environmentId: EnvironmentId; threadId?: undefined; name: string };
export const OPEN_VOICE_CONVERSATION = "workbench:open-voice-conversation";
export function openVoiceConversation(target: VoiceTarget) {
  window.dispatchEvent(new CustomEvent(OPEN_VOICE_CONVERSATION, { detail: target }));
}
export function callDirector(environmentId: EnvironmentId) {
  openVoiceConversation({ kind: "director", environmentId, name: "Director" });
}
export const sameVoiceTarget = (a: VoiceTarget | null, b: VoiceTarget | null) =>
  a?.environmentId === b?.environmentId &&
  (a?.kind ?? "thread") === (b?.kind ?? "thread") &&
  a?.threadId === b?.threadId;
