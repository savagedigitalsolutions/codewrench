import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { DEVICE_CANNOT_LISTEN } from "./callSpeech";
import type { DirectorOrbPhase } from "./DirectorVoiceOrb";
import type { VoiceConnectionState } from "./liveConnection";

/** What stopped the sound or the microphone, in words anybody can act on. */
export interface CallProblem {
  readonly title: string;
  readonly text: string;
}

/** Where the light behind the call comes from. */
export type CallLight = "top" | "bottom" | "rest" | "off";

export interface CallView {
  readonly label: string;
  readonly hint: string;
  readonly orb: DirectorOrbPhase;
  readonly light: CallLight;
  /** Something is wrong and the hint says what to do about it. */
  readonly wrong: boolean;
}

/**
 * Connections report faults in the words of the part that failed. The screen says what the person
 * lost and what to do next instead.
 */
export function explainCallProblem(message: string, microphoneBlocked = false): CallProblem {
  if (microphoneBlocked || /permission denied|not ?allowed/i.test(message))
    return {
      title: "Microphone Blocked",
      text: "Allow the microphone for this app or site, then call again. You can still type.",
    };
  if (message === DEVICE_CANNOT_LISTEN)
    return {
      title: "This Mac Can’t Listen",
      text: "Dictate a message once to allow speech recognition, then call again. You can still type.",
    };
  if (/transcri|\bstt\b|whisper|hear/i.test(message))
    return {
      title: "Hearing Failed",
      text: "Your words could not be understood. Keep typing, or call again.",
    };
  if (/playback|speech service|voice service|\btts\b/i.test(message))
    return { title: "Sound Failed", text: "The voice stopped. Keep typing, or call again." };
  if (/microphone|\bmic\b/i.test(message))
    return {
      title: "Microphone Not Working",
      text: "Check that a microphone is connected and allowed. Keep typing, or call again.",
    };
  if (/too many spoken updates/i.test(message))
    return { title: "Call Stopped", text: "Too much happened at once. Call again to go on." };
  return {
    title: "Call Interrupted",
    text: message.trim() || "The call was cut off. Call again to go on.",
  };
}

function serverView(server: EnvironmentConnectionPhase): CallView | null {
  switch (server) {
    case "connected":
      return null;
    case "connecting":
    case "reconnecting":
      return {
        label: "Reconnecting",
        hint: "Waiting for the server to answer.",
        orb: "connecting",
        light: "off",
        wrong: true,
      };
    case "offline":
      return {
        label: "You Are Offline",
        hint: "Check your internet connection.",
        orb: "error",
        light: "off",
        wrong: true,
      };
    case "available":
    case "error":
    case "unsupported":
      return {
        label: "Server Not Reachable",
        hint: "Check that the server is running.",
        orb: "error",
        light: "off",
        wrong: true,
      };
  }
}

const quiet = (label: string, hint: string, orb: DirectorOrbPhase = "idle"): CallView => ({
  label,
  hint,
  orb,
  light: "rest",
  wrong: false,
});

/** The one state the call screen, the top bar and the floating window all show. */
export function callView(input: {
  state: VoiceConnectionState;
  /** Null while the connection is not known, which is never shown as a fault. */
  server: EnvironmentConnectionPhase | null;
  textOnly: boolean;
  thinking: boolean;
  awaitingYes: boolean;
  /** The connection can be told to stop speaking from the screen. */
  canInterrupt: boolean;
  /** What was just said can still be called off from the screen. */
  canCancel: boolean;
  problem: CallProblem | null;
  /** Why a call cannot start here, when the server says which part is missing. */
  notReady?: { readonly label: string; readonly hint: string } | null;
}): CallView {
  const { state, problem } = input;
  // Nothing said now would arrive, so no other state may be shown over this one.
  const unreachable =
    (input.server && serverView(input.server)) ??
    (state.phase === "connected" && state.reconnecting ? serverView("reconnecting") : null);
  if (unreachable) {
    const live = state.phase === "connected" && !input.textOnly && !state.muted;
    return live
      ? { ...unreachable, hint: `${unreachable.hint} Your microphone is still on.` }
      : unreachable;
  }

  const failed: CallView | null = problem && {
    label: problem.title,
    hint: problem.text,
    orb: "error",
    light: "off",
    wrong: true,
  };
  switch (state.phase) {
    case "connecting":
      return quiet("Connecting", "", "connecting");
    case "closing":
      return quiet("Hanging Up", "");
    case "error":
    case "ended":
      if (failed) return failed;
      if (input.notReady) return quiet(input.notReady.label, input.notReady.hint);
      return input.textOnly
        ? quiet("Text Only", "Voice is not set up on this server")
        : quiet("Ready to Talk", "");
    case "connected":
      break;
  }
  if (!input.textOnly && state.speaking)
    return {
      label: "Speaking",
      hint: state.muted ? "You are muted" : input.canInterrupt ? "Tap the orb to interrupt" : "",
      orb: "speaking",
      light: "top",
      wrong: false,
    };
  if (input.thinking || (!input.textOnly && state.transcribing))
    return quiet(
      "Thinking",
      state.muted ? "You are muted" : input.canCancel ? "Tap the orb to cancel" : "",
      "thinking",
    );
  if (input.awaitingYes)
    return {
      label: "Waiting for Your Yes",
      hint: "Read the question below",
      orb: state.muted || input.textOnly ? "muted" : "listening",
      light: state.muted || input.textOnly ? "off" : "bottom",
      wrong: false,
    };
  if (failed) return failed;
  if (input.textOnly) return quiet("Text Only", "Type below");
  if (state.muted)
    return {
      label: "Muted",
      hint: "Unmute to talk",
      orb: "muted",
      light: "off",
      wrong: false,
    };
  return {
    label: state.userSpeaking ? "Hearing You" : "Listening",
    hint: "Pause to send",
    orb: "listening",
    light: "bottom",
    wrong: false,
  };
}
