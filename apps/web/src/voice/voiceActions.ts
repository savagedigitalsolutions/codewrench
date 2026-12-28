import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

/** A call to one agent's thread, or to the Director over the whole board. */
export type VoiceTarget =
  | { kind?: "thread" | "work"; environmentId: EnvironmentId; threadId: ThreadId; name: string }
  | {
      kind: "director";
      environmentId: EnvironmentId;
      threadId?: undefined;
      name: string;
      autoStart?: boolean;
      initialPrompt?: string;
      /** Opaque: what the call begins with. The server ignores one it does not know. */
      topicId?: string;
    };

export const OPEN_VOICE_CONVERSATION = "workbench:open-voice-conversation";

export function openVoiceConversation(target: VoiceTarget) {
  window.dispatchEvent(new CustomEvent(OPEN_VOICE_CONVERSATION, { detail: target }));
}

export function callDirector(
  environmentId: EnvironmentId,
  options?: {
    autoStart?: boolean;
    initialPrompt?: string;
    topicId?: string;
  },
) {
  openVoiceConversation({
    kind: "director",
    environmentId,
    name: "Director",
    ...options,
  });
}

export const sameVoiceTarget = (a: VoiceTarget | null, b: VoiceTarget | null) =>
  a?.environmentId === b?.environmentId &&
  (a?.kind ?? "thread") === (b?.kind ?? "thread") &&
  a?.threadId === b?.threadId;
