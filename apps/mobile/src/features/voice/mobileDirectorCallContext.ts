import type {
  EnvironmentId,
  VoiceDirectorAgendaItem,
  VoiceDirectorReply,
  VoiceDirectorScreenAction,
} from "@t3tools/contracts";
import { createContext, useContext } from "react";

export type MobileDirectorCallPhase =
  | "idle"
  | "connecting"
  | "speaking"
  | "listening"
  | "transcribing"
  | "thinking";

export interface MobileDirectorTranscriptLine {
  readonly id: string;
  readonly who: "You" | "Director";
  readonly text: string;
}

export interface MobileDirectorCallContextValue {
  readonly active: boolean;
  readonly minimized: boolean;
  readonly phase: MobileDirectorCallPhase;
  readonly environmentId: EnvironmentId | null;
  readonly environmentLabel: string | null;
  readonly directorName: string;
  readonly usingLocalVoice: boolean;
  readonly handsFree: boolean;
  readonly audioLevel: number;
  readonly error: string | null;
  readonly pending: boolean;
  readonly screen: VoiceDirectorReply["screen"] | null;
  readonly lines: ReadonlyArray<MobileDirectorTranscriptLine>;
  readonly agenda: ReadonlyArray<VoiceDirectorAgendaItem>;
  readonly actions: ReadonlyArray<VoiceDirectorScreenAction>;
  readonly startCall: (target: {
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }) => Promise<void>;
  readonly retryCall: () => Promise<void>;
  readonly hangUp: () => Promise<void>;
  readonly setMinimized: (minimized: boolean) => void;
  readonly setHandsFree: (handsFree: boolean) => void;
  readonly toggleListening: () => Promise<void>;
  readonly interruptAndListen: () => Promise<void>;
  readonly sendText: (text: string) => Promise<void>;
  readonly confirmPending: () => Promise<void>;
  readonly cancelPending: () => Promise<void>;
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
  environmentId: null,
  environmentLabel: null,
  directorName: "Director",
  usingLocalVoice: true,
  handsFree: true,
  audioLevel: 0,
  error: null,
  pending: false,
  screen: null,
  lines: [],
  agenda: [],
  actions: [],
  startCall: NOOP_ASYNC,
  retryCall: NOOP_ASYNC,
  hangUp: NOOP_ASYNC,
  setMinimized: () => {},
  setHandsFree: () => {},
  toggleListening: NOOP_ASYNC,
  interruptAndListen: NOOP_ASYNC,
  sendText: NOOP_ASYNC,
  confirmPending: NOOP_ASYNC,
  cancelPending: NOOP_ASYNC,
  executeScreenAction: NOOP_ASYNC,
};

export const MobileDirectorCallContext =
  createContext<MobileDirectorCallContextValue>(DEFAULT_CONTEXT);

export function useMobileDirectorCall(): MobileDirectorCallContextValue {
  return useContext(MobileDirectorCallContext);
}
