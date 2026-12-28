import {
  createVoiceMeter,
  type VoiceMeter,
} from "@t3tools/client-runtime/voice-conversation/meter";
import type {
  EnvironmentId,
  ThreadId,
  VoiceDirectorAgendaItem,
  VoiceDirectorReply,
  VoiceDirectorScreenAction,
  VoiceDirectorTriageState,
} from "@t3tools/contracts";
import { createContext, useContext } from "react";

import { DEFAULT_DIRECTOR_SPEECH_SPEED, DEFAULT_DIRECTOR_VOICE_ID } from "./speechChunks";

export type MobileDirectorCallPhase =
  | "idle"
  | "connecting"
  | "speaking"
  | "listening"
  | "transcribing"
  | "thinking";

/** What the Director is known to be doing while it thinks. */
export type MobileDirectorCallStep = "lookup" | "confirm" | "send" | "stop";

/** `ambient` is the orb with the latest answer; `hybrid` is the whole conversation. */
export type MobileDirectorDisplayMode = "hybrid" | "ambient";

export interface MobileDirectorTranscriptLine {
  readonly id: string;
  readonly pending?: boolean;
  readonly topic?: string | undefined;
  readonly notice?: boolean;
  readonly navigation?: boolean;
  readonly who: "You" | "Director";
  readonly text: string;
  readonly createdAt: number;
  readonly actions?: ReadonlyArray<VoiceDirectorScreenAction>;
  readonly triage?: VoiceDirectorTriageState | null;
  readonly screen?: VoiceDirectorReply["screen"] | null;
}

export interface MobileDirectorCallRecap {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly endedAt: number;
  readonly durationSec: number;
  readonly turnCount: number;
  readonly lastSummary: string;
  readonly highlights?: readonly string[];
  readonly unconfirmed?: string | undefined;
  readonly followUps?: readonly string[];
  readonly actionsTaken: ReadonlyArray<string>;
}

export interface MobileDirectorStartCallTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly workThreadId?: ThreadId;
  readonly initialPrompt?: string;
  /** Opaque: what the call begins with. The server ignores one it does not know. */
  readonly topicId?: string | undefined;
  /** Joins the ring that was answered on the phone, instead of placing a call. */
  readonly ring?: { readonly id: string; readonly onConnected: () => void };
}

export interface MobileDirectorCallContextValue {
  readonly active: boolean;
  readonly workActivity?: string | null;
  readonly workStatus?: string | null;
  readonly minimized: boolean;
  /** iOS shows this call as a phone call, and it goes on with the screen locked. */
  readonly phoneCall?: boolean;
  /** Muted here, on the lock screen, or by a headset or car. */
  readonly muted?: boolean;
  /** Another call or Siri has the audio; the Director comes back by itself. */
  readonly onHold?: boolean;
  readonly phase: MobileDirectorCallPhase;
  /** Null when the app was not told what the Director is doing. */
  readonly callStep?: MobileDirectorCallStep | null;
  /** The connection dropped, and the last request is being sent again. */
  readonly reconnecting?: boolean;
  /** The person's words as they are recognized, until the final ones are a line. */
  readonly liveWords?: string | null;
  readonly displayMode: MobileDirectorDisplayMode;
  readonly environmentId: EnvironmentId | null;
  readonly environmentLabel: string | null;
  readonly directorName: string;
  readonly usingLocalVoice: boolean;
  /** Shown when a reply is not in the server's voice; "text" means the rest is only on screen. */
  readonly voiceNote?: "device" | "text" | "ignored" | null;
  readonly handsFree: boolean;
  readonly voiceId: string;
  readonly speechSpeed: number;
  readonly meter: VoiceMeter;
  readonly isHoldingToTalk: boolean;
  readonly error: string | null;
  readonly pending: boolean;
  readonly screen: VoiceDirectorReply["screen"] | null;
  readonly lines: ReadonlyArray<MobileDirectorTranscriptLine>;
  readonly agenda: ReadonlyArray<VoiceDirectorAgendaItem>;
  readonly actions: ReadonlyArray<VoiceDirectorScreenAction>;
  readonly suggestions: ReadonlyArray<string>;
  readonly triage: VoiceDirectorTriageState | null;
  readonly executedActionKeys: ReadonlyArray<string>;
  readonly lastRecap: MobileDirectorCallRecap | null;
  readonly startCall: (target: MobileDirectorStartCallTarget) => Promise<void>;
  readonly retryCall: () => Promise<void>;
  readonly clearError: () => void;
  readonly hangUp: () => Promise<void>;
  readonly setMinimized: (minimized: boolean) => void;
  readonly setDisplayMode: (mode: MobileDirectorDisplayMode) => void;
  readonly setHandsFree: (handsFree: boolean) => void;
  readonly setVoiceId: (voiceId: string) => void;
  readonly setSpeechSpeed: (speed: number) => void;
  readonly previewVoice: (voiceId: string, speed?: number) => Promise<void>;
  readonly toggleListening: () => Promise<void>;
  readonly toggleMute?: () => void;
  readonly startHoldToTalk: () => Promise<void>;
  readonly releaseHoldToTalk: () => Promise<void>;
  readonly stopSpeaking?: () => void;
  /** What was just said can be called off while its answer is thought up. */
  readonly canCancel?: boolean;
  /** Also calls off what was just said, where `canCancel` allows it. */
  readonly interruptAndListen: () => Promise<void>;
  readonly sendText: (text: string) => Promise<void>;
  readonly confirmPending: () => Promise<void>;
  readonly cancelPending: () => Promise<void>;
  readonly dismissRecap: () => void;
  readonly executeScreenAction: (
    action: VoiceDirectorScreenAction,
    options?: { readonly minimize?: boolean },
  ) => Promise<void>;
}

const NOOP_ASYNC = async () => {};

const DEFAULT_CONTEXT: MobileDirectorCallContextValue = {
  active: false,
  minimized: false,
  phase: "idle",
  displayMode: "hybrid",
  environmentId: null,
  environmentLabel: null,
  directorName: "Director",
  usingLocalVoice: true,
  handsFree: true,
  voiceId: DEFAULT_DIRECTOR_VOICE_ID,
  speechSpeed: DEFAULT_DIRECTOR_SPEECH_SPEED,
  meter: createVoiceMeter(),
  isHoldingToTalk: false,
  error: null,
  pending: false,
  screen: null,
  lines: [],
  agenda: [],
  actions: [],
  suggestions: [],
  triage: null,
  executedActionKeys: [],
  lastRecap: null,
  startCall: NOOP_ASYNC,
  retryCall: NOOP_ASYNC,
  clearError: () => {},
  hangUp: NOOP_ASYNC,
  setMinimized: () => {},
  setDisplayMode: () => {},
  setHandsFree: () => {},
  setVoiceId: () => {},
  setSpeechSpeed: () => {},
  previewVoice: NOOP_ASYNC,
  toggleListening: NOOP_ASYNC,
  startHoldToTalk: NOOP_ASYNC,
  releaseHoldToTalk: NOOP_ASYNC,
  interruptAndListen: NOOP_ASYNC,
  sendText: NOOP_ASYNC,
  confirmPending: NOOP_ASYNC,
  cancelPending: NOOP_ASYNC,
  dismissRecap: () => {},
  executeScreenAction: NOOP_ASYNC,
};

export const MobileDirectorCallContext =
  createContext<MobileDirectorCallContextValue>(DEFAULT_CONTEXT);

export function useMobileDirectorCall(): MobileDirectorCallContextValue {
  return useContext(MobileDirectorCallContext);
}
