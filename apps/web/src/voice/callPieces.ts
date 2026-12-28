import type {
  DirectorCallModel,
  VoiceConversationStatus,
  VoiceLockStatus,
} from "@t3tools/contracts";
import { hasDeviceVoice } from "./deviceSpeech";

/** What does one half of the talking: a service on the server, this device, or nothing. */
export type SpeechPart = "server" | "device" | "none";

export interface CallPieces {
  readonly speaking: SpeechPart;
  readonly listening: SpeechPart;
  /** The owner's voice check is on, and only the server can do it. This device may not listen. */
  readonly voiceChecked: boolean;
  /** Absent from servers that do not report what answers calls. */
  readonly model: DirectorCallModel | null;
}

const deviceCanListen = async () => {
  const bridge = window.desktopBridge;
  if (!bridge?.startNativeCallSpeech) return false;
  const status = await bridge.getDictationStatus?.().catch(() => null);
  return status?.appleAvailable === true;
};

/** Works out what a Director call would run on. The server's own services always come first. */
export async function readCallPieces(
  status: typeof VoiceConversationStatus.Type,
  readVoiceLock: () => Promise<Pick<VoiceLockStatus, "enrolled" | "on"> | null>,
): Promise<CallPieces> {
  const model = status.directorModel ?? null;
  const { localSpeaking, localListening } = status;
  if (localSpeaking === undefined || localListening === undefined) {
    const both = status.localConfigured ? "server" : "none";
    return { speaking: both, listening: both, voiceChecked: false, model };
  }
  const [voice, ears] = await Promise.all([
    localSpeaking ? false : hasDeviceVoice(),
    localListening ? false : deviceCanListen(),
  ]);
  // Not knowing whether the check is on counts as on.
  const lock = ears ? await readVoiceLock() : null;
  const voiceChecked = ears && (!lock || (lock.enrolled && lock.on));
  return {
    speaking: localSpeaking ? "server" : voice ? "device" : "none",
    listening: localListening ? "server" : ears && !voiceChecked ? "device" : "none",
    voiceChecked,
    model,
  };
}

/** Nothing answers calls until somebody picks a provider. Never so while a local model is set up. */
export const needsProvider = ({ model }: CallPieces) =>
  model !== null && !model.local && !model.ready;

export const canCall = (pieces: CallPieces) =>
  pieces.speaking !== "none" && pieces.listening !== "none" && !needsProvider(pieces);

/** "listen", "speak" or "listen or speak": what this call would have to do without. */
export const missingSpeech = ({ speaking, listening }: CallPieces) =>
  [listening === "none" && "listen", speaking === "none" && "speak"].filter(Boolean).join(" or ");

/** What the call screen says before a call that cannot start, in plain words. */
export function whyNoCall(pieces: CallPieces): { label: string; hint: string } | null {
  if (canCall(pieces)) return null;
  if (needsProvider(pieces))
    return pieces.model?.choices.length
      ? { label: "Almost Ready", hint: "Choose what answers your calls" }
      : { label: "Not Set Up Yet", hint: "Calls need something to answer them" };
  return {
    label: "Text Only",
    hint: pieces.voiceChecked
      ? "This server can’t listen right now, and only it can check your voice"
      : `This server can’t ${missingSpeech(pieces)} right now`,
  };
}
