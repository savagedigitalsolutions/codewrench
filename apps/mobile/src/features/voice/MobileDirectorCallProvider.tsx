import { createVoiceMeter } from "@t3tools/client-runtime/voice-conversation/meter";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  createDirectorTalk,
  createQuestionCheck,
  createSayAgain,
  personalizeOpening,
  SAY_AGAIN,
  writtenReply,
  deviceTimeZone,
} from "@t3tools/client-runtime/voice-conversation/director-talk";
import { keepTrying } from "@t3tools/client-runtime/voice-conversation/keep-trying";
import { asksToStop } from "@t3tools/client-runtime/voice-conversation/one-voice";
import {
  refusedForGood,
  speechUnreachable,
} from "@t3tools/client-runtime/voice-conversation/speech-failure";
import { createDirectorNoticeObserver } from "@t3tools/client-runtime/voice-conversation/director-notices";
import {
  ThreadId,
  VOICE_TURN_AGAIN_MAX_MS,
  type DirectorBoard,
  type EnvironmentId,
  type VoiceDirectorAgendaItem,
  type VoiceDirectorReply,
  type VoiceDirectorScreenAction,
  type VoiceDirectorTriageState,
} from "@t3tools/contracts";
import { directedConfirmation } from "@t3tools/shared/spokenTurn";
import { useNavigation } from "@react-navigation/native";
import {
  RecordingPresets,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  setIsAudioActiveAsync,
  useAudioRecorder,
} from "expo-audio";
import * as Crypto from "expo-crypto";
import { File, Paths } from "expo-file-system";
import * as Haptics from "expo-haptics";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import { AppState, Platform } from "react-native";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { beginForegroundHandoff } from "../../lib/foreground-handoff";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { getLocalVoiceTranscriber } from "../../native/voiceTranscription";
import * as Option from "effect/Option";
import {
  currentActivity,
  createVoiceWorkObserver,
  planSessionWork,
  workReceipt,
  workStatus,
  type SessionWork,
} from "@t3tools/client-runtime/voice-conversation/work-updates";
import { useServerConfigs, useThreadShell } from "../../state/entities";
import { threadEnvironment, useEnvironmentThread } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { openBrowserTab } from "../browser/browserActions";
import { useAccountSession } from "../cloud/AccountSessionProvider";
import {
  conversationReply,
  decisionBrief,
  decisionTarget,
  directorUtterance,
  greetCaller,
  recapDetails,
  requestedCard,
} from "./directorConversation";
import {
  APPROVAL_SILENCE_MS,
  createDirectorSpeechTurn,
  DirectorTranscriptionTimeout,
  isBlankTranscript,
  playDirectorSpeech,
  transcribeDirectorSpeech,
} from "./directorSpeech";
import {
  directorSpeechBridge,
  inBackground,
  openDirectorStream,
  type DirectorStream,
} from "./directorStream";
import { hasPhoneCalls, openPhoneCall, type PhoneCall } from "./directorPhoneCall";
import { voiceCommands } from "./voiceCommands";
import { createReplyVoice, REST_ON_SCREEN } from "./directorReply";
import { createTurnEnd } from "./directorTurnEnd";
import { measureDirectorTurn, type DirectorTiming } from "./directorTiming";
import { createDirectorDeviceVoice } from "./directorDeviceVoice";
import { playDirectorClip, safeDeleteFile, speakDirectorOnDevice } from "./directorPlayback";
import { useDirectorBoard } from "../director/useDirector";
import { normalizeVoiceInputDecibels } from "../voice-input/voiceInputMetering";
import {
  MobileDirectorCallContext,
  type MobileDirectorCallContextValue,
  type MobileDirectorCallPhase,
  type MobileDirectorCallRecap,
  type MobileDirectorDisplayMode,
  type MobileDirectorCallStep,
  type MobileDirectorStartCallTarget,
  type MobileDirectorTranscriptLine,
} from "./mobileDirectorCallContext";
import {
  DEFAULT_DIRECTOR_SPEECH_SPEED,
  DEFAULT_DIRECTOR_VOICE_ID,
  DIRECTOR_SPEECH_SPEEDS,
  DIRECTOR_VOICE_PRESETS,
  directorActionKey,
  splitSpeechIntoChunks,
} from "./speechChunks";

export {
  MobileDirectorCallContext,
  useMobileDirectorCall,
  type MobileDirectorCallContextValue,
  type MobileDirectorCallPhase,
  type MobileDirectorCallRecap,
  type MobileDirectorDisplayMode,
  type MobileDirectorStartCallTarget,
  type MobileDirectorTranscriptLine,
} from "./mobileDirectorCallContext";

const RECORDING_OPTIONS = {
  ...RecordingPresets.HIGH_QUALITY,
  // Keep the existing AAC container and Android preset. Speech needs one channel.
  ...(Platform.OS === "ios" ? { numberOfChannels: 1, bitRate: 64_000 } : {}),
  isMeteringEnabled: true,
};

const VAD_POLL_INTERVAL_MS = 90;
const VAD_SPEECH_THRESHOLD_DB = -36;
const VAD_STALL_MS = 1500;
const VAD_INITIAL_TIMEOUT_MS = 15000;
const VAD_MAX_TURN_MS = 22000;
const POST_TTS_LISTEN_DELAY_MS = 120;
const EMPTY_TRANSCRIPT_RESUME_DELAY_MS = 150;
const HANDS_FREE_MAX_IDLE_CYCLES = 4;
const HANDS_FREE_MAX_EMPTY_TURNS = 6;
const CONNECT_RETRY_ATTEMPTS = 12;
const CONNECT_RETRY_DELAY_MS = 600;
const RETURN_CHECKIN_MIN_AWAY_MS = 4000;
// A phone call goes on in a pocket, so it ends itself after listening this long for nothing.
const PHONE_QUIET_MS = 10 * 60_000;
/** The same while it is muted, or on hold for another call. */
const PHONE_CLOSED_MS = 30 * 60_000;
const PHONE_CHECK_MS = 30_000;
const PHONE_RELISTEN_MS = 700;
const PHONE_MAX_RELISTENS = 10;
/** Used only to judge how long a WAV clip lasts. The clip itself says its rate. */
const CLIP_SAMPLE_RATE = 24_000;
const QUIET_GOODBYE = "It's been quiet for a while, so I'll hang up. Call me any time.";
const LATER_ON_SCREEN = "Open the app to see that one.";

interface ActiveCallRefState {
  readonly deviceVoice: ReturnType<typeof createDirectorDeviceVoice> | null;
  readonly workThreadId?: ThreadId | undefined;
  readonly callId: string;
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly startedAt: number;
  readonly userId: string | null;
  /** The new conversation style, as set on this server when the call started. */
  readonly conversational: boolean;
  /** The natural voice, likewise: one voice for a whole reply. */
  readonly natural: boolean;
  /** The call is a phone call to iOS and goes on with the screen locked. */
  readonly phone: boolean;
  readonly topicId?: string | undefined;
  readonly ring?: MobileDirectorStartCallTarget["ring"];
}

/** Names what the person said, on a server that carries out a named turn only once. */
interface SentTurn {
  readonly turnId: string;
  readonly firstSentAt: number;
  /** It was given up before, and may have been carried out without anybody being told. */
  readonly again: boolean;
}

/** How long ago a turn was first sent. Left out when this is the first time. */
function againAfter(sent: SentTurn, retriedAfterMs: number | undefined) {
  if (!sent.again) return retriedAfterMs === undefined ? {} : { againAfterMs: retriedAfterMs };
  const ms = Date.now() - sent.firstSentAt;
  // A clock that was set back leaves no telling, so it counts as long ago.
  return { againAfterMs: ms < 0 ? VOICE_TURN_AGAIN_MAX_MS : Math.min(ms, VOICE_TURN_AGAIN_MAX_MS) };
}

const spokenWords = (text: string) => text.match(/[\p{L}\p{N}'’]+/gu)?.length ?? 0;
/** So many more words than the server heard are not just two ways of writing the same ones. */
const MORE_WAS_SAID = 2;

/** What was said after the request to stop that silenced a question. */
function afterStop(text: string) {
  const words = text.split(" ");
  for (let end = words.length - 1; end > 0; end--) {
    // The name belongs to what follows it: "Stop. Director, confirm."
    if (/director\W*$/iu.test(words[end - 1]!)) continue;
    if (asksToStop(words.slice(0, end).join(" "))) return words.slice(end).join(" ");
  }
  return text;
}

/**
 * Outside a phone call the Director waits for the app before it says anything. The audio mode a
 * phone call needs would otherwise let it talk on from the background.
 */
function untilInApp(signal: AbortSignal) {
  if (!inBackground() || signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      subscription.remove();
      signal.removeEventListener("abort", done);
      resolve();
    };
    const subscription = AppState.addEventListener("change", () => {
      if (!inBackground()) done();
    });
    signal.addEventListener("abort", done);
  });
}

/** On iOS, false while the phone is locked or another app is open. */
const inView = () => Platform.OS !== "ios" || AppState.currentState === "active";

/** An answer being played. One that was stopped by something other than the person is played again. */
interface Answer {
  /** What is still to be said. */
  speech: string;
  /** All of it is known. */
  ready: boolean;
  /** More of it may still come. */
  open: boolean;
  /** Another call took the sound away from it. */
  held: boolean;
  /** It is played again once, and never a second time. */
  replayed: boolean;
  /** The microphone opens after it. */
  readonly resume: boolean;
  /** Whole sentences of `speech` that were heard when it was played again. */
  readonly reached?: (text: string) => void;
  /** Tells the Director whether all of it was heard in the end. */
  readonly settle: (all: boolean) => void;
}

/** The confirm button; it has a token only while the whole question it answers is on screen. */
interface ConfirmButton {
  readonly token: string | undefined;
}

interface PersistedVoicePrefs {
  readonly voiceId?: string;
  readonly speechSpeed?: number;
}

const KEEP_AWAKE_TAG = "mobile-director-voice-call";
const VOICE_PREFS_FILE_NAME = "director-voice-prefs.json";

function readPersistedPrefs(): PersistedVoicePrefs {
  try {
    const file = new File(Paths.document, VOICE_PREFS_FILE_NAME);
    if (!file.exists) return {};
    const parsed = JSON.parse(file.textSync()) as PersistedVoicePrefs;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writePersistedPrefs(prefs: PersistedVoicePrefs): void {
  try {
    const file = new File(Paths.document, VOICE_PREFS_FILE_NAME);
    file.write(JSON.stringify(prefs));
  } catch {
    // Best-effort preference persistence.
  }
}

// Expo shares one recorder and audio session across consecutive turns. A late
// prepare/stop from the previous turn must finish before the next one starts.
function createAudioQueue() {
  let tail = Promise.resolve();
  return function enqueue<T>(operation: () => Promise<T>) {
    const result = tail.then(operation);
    tail = result.then(
      () => {},
      () => {},
    );
    return result;
  };
}

function formatFailure(err: unknown, fallback: string): string {
  const raw =
    err instanceof Error && err.message.trim().length > 0
      ? err.message.trim()
      : typeof err === "string" && err.trim().length > 0
        ? err.trim()
        : "";
  if (!raw) return fallback;
  if (isConnectionNotReadyMessage(raw)) {
    return "Connect to this machine first to call the Director.";
  }
  if (/timed out|timeout|aborted/i.test(raw)) {
    if (/local-transcribe|transcrib/i.test(raw)) {
      return "Voice transcription timed out. Tap the mic to try again.";
    }
    return "Director took too long to reply. Tap Try Again.";
  }
  if (
    /network request failed|failed to fetch|offline|unreachable|econnrefused|enotfound/i.test(raw)
  ) {
    return "Couldn't reach your server. Check your connection, then tap Try Again.";
  }
  if (/unauthorized|401|403|auth/i.test(raw)) {
    return "Your machine session needs to reconnect. Tap Try Again or re-open this machine.";
  }
  const cleaned = raw
    .replace(/https?:\/\/[^\s]+/gi, "your server")
    .replace(/\bRemote environment endpoint\b/gi, "Connection to")
    .replace(/\s+after \d+ms\.?/gi, ".")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > 0 && cleaned.length <= 160 ? cleaned : fallback;
}

function isConnectionNotReadyMessage(message: string): boolean {
  return /connect to this machine first/i.test(message);
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function triggerHaptic(kind: "light" | "medium" | "success" | "selection") {
  try {
    switch (kind) {
      case "light":
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        return;
      case "medium":
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
        return;
      case "success":
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        return;
      case "selection":
        void Haptics.selectionAsync();
        return;
    }
  } catch {
    // Ignore haptic failures on unsupported hardware.
  }
}

function buildFallbackSuggestions(input: {
  readonly pending: boolean;
  readonly triage: VoiceDirectorTriageState | null;
  readonly agenda: ReadonlyArray<VoiceDirectorAgendaItem>;
}): ReadonlyArray<string> {
  if (input.pending) {
    return ["Yes, do it", "No, cancel", "Tell me more"];
  }
  if (input.triage) {
    const out = [input.triage.item.action.label.slice(0, 28)];
    if (input.triage.index < input.triage.total) {
      out.push("Next item");
    } else {
      out.push("Finish triage");
    }
    out.push("Board status");
    return out;
  }
  const open = input.agenda.filter((entry) => entry.kind !== "stopped");
  if (open.length > 0) {
    return [
      open.length === 1 ? "Walk through what's open" : `Start triage (${open.length})`,
      open[0]!.action.label.slice(0, 28),
      "Board status",
    ];
  }
  return ["Board status", "What's running?", "Open Today"];
}

export function MobileDirectorCallProvider({ children }: { readonly children: ReactNode }) {
  const navigation = useNavigation<any>();
  const { identity } = useAccountSession();
  const liveBoard = useRef<DirectorBoard | null>(null);
  const quietUpdate = useRef<string | null>(null);
  const latestReply = useRef<VoiceDirectorReply | null>(null);
  const greetingRef = useRef(false);
  const sendingRef = useRef<ActiveCallRefState | null>(null);
  const dispatchWork = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  const interruptWork = useAtomCommand(threadEnvironment.interruptTurn, { reportFailure: false });
  const [workCall, setWorkCall] = useState<ActiveCallRefState | null>(null);
  const workTarget = useMemo(
    () =>
      workCall?.workThreadId
        ? { environmentId: workCall.environmentId, threadId: workCall.workThreadId }
        : null,
    [workCall],
  );
  const workDetail = useEnvironmentThread(
    workTarget?.environmentId ?? null,
    workTarget?.threadId ?? null,
  );
  const workShell = useThreadShell(workTarget);
  const work = useMemo<SessionWork | null>(
    () =>
      workTarget
        ? {
            target: workTarget,
            live: workDetail.status === "live" && Option.isNone(workDetail.error),
            pendingAccess: !!workShell?.source.pendingAccessRequest,
            projection: Option.getOrNull(workDetail.data),
          }
        : null,
    [workTarget, workDetail, workShell],
  );
  const latestWork = useRef<SessionWork | null>(null);
  const workObserver = useRef<ReturnType<typeof createVoiceWorkObserver> | null>(null);
  const voiceInProgress = useRef(false);
  const directorCommand = useAtomCommand(voiceCommands.director);
  const localTranscribeCommand = useAtomCommand(voiceCommands.localTranscribe);
  const localSpeakCommand = useAtomCommand(voiceCommands.localSpeak);
  const directorStreamCommand = useAtomCommand(voiceCommands.directorStream);
  const turnEndCommand = useAtomCommand(voiceCommands.turnEnd, { reportFailure: false });
  const soundStartedCommand = useAtomCommand(voiceCommands.soundStarted, { reportFailure: false });
  /** Only this phone knows when its speaker started. A server too old to be told fails quietly. */
  const reportSound = useCallback(
    (call: ActiveCallRefState, kind: "greeting" | "reply", firstAudioMs: number) => {
      void soundStartedCommand({
        environmentId: call.environmentId,
        input: { callId: call.callId, kind, firstAudioMs },
      });
    },
    [soundStartedCommand],
  );
  const voiceLockCommand = useAtomCommand(voiceCommands.voiceLock, {
    reportFailure: false,
    reportDefect: false,
  });
  /** This call listens to the one enrolled voice. False until the server says so. */
  const voiceLocked = useRef(false);
  const readVoiceLock = useCallback(
    async (call: ActiveCallRefState) => {
      voiceLocked.current = false;
      const lock = await voiceLockCommand({
        environmentId: call.environmentId,
        input: { signal: new AbortController().signal },
      });
      if (activeCallRef.current?.callId !== call.callId || lock._tag !== "Success") return;
      voiceLocked.current = lock.value.available && lock.value.enrolled && lock.value.on;
    },
    [voiceLockCommand],
  );
  const serverConfigs = useServerConfigs();
  const callSwitches = useCallback(
    (target: EnvironmentId) => {
      const switches = serverConfigs.get(target)?.settings.director2;
      return {
        conversational: switches?.voiceDirectorConversation === true,
        natural: switches?.voiceDirectorNaturalVoice === true,
        phone: switches?.voiceDirectorHandsFree === true && hasPhoneCalls(),
      };
    },
    [serverConfigs],
  );
  /** Kept from before a connection dropped, when nothing is known of the server for a while. */
  const canResendRef = useRef(new Map<EnvironmentId, boolean>());
  useEffect(() => {
    for (const [id, config] of serverConfigs) {
      const capabilities = config.environment?.capabilities;
      if (capabilities) canResendRef.current.set(id, capabilities.voiceTurnRetry === true);
    }
  }, [serverConfigs]);

  const initialPrefs = useMemo(() => readPersistedPrefs(), []);

  const [active, setActive] = useState(false);
  const [minimized, setMinimizedState] = useState(false);
  const [phase, setPhaseState] = useState<MobileDirectorCallPhase>("idle");
  const [displayMode, setDisplayModeState] = useState<MobileDirectorDisplayMode>("ambient");
  const [environmentId, setEnvironmentId] = useState<EnvironmentId | null>(null);
  const [environmentLabel, setEnvironmentLabel] = useState<string | null>(null);
  const [directorName, setDirectorName] = useState("Director");
  const [usingLocalVoice, setUsingLocalVoice] = useState(true);
  const [handsFree, setHandsFreeState] = useState(true);
  const [voiceId, setVoiceIdState] = useState<string>(() =>
    DIRECTOR_VOICE_PRESETS.some((preset) => preset.id === initialPrefs.voiceId)
      ? initialPrefs.voiceId!
      : DEFAULT_DIRECTOR_VOICE_ID,
  );
  const [speechSpeed, setSpeechSpeedState] = useState<number>(() =>
    typeof initialPrefs.speechSpeed === "number" &&
    DIRECTOR_SPEECH_SPEEDS.includes(initialPrefs.speechSpeed)
      ? initialPrefs.speechSpeed
      : DEFAULT_DIRECTOR_SPEECH_SPEED,
  );
  const [meter] = useState(createVoiceMeter);
  const { setAudioLevel, setSilenceProgress } = meter;
  const [isHoldingToTalk, setIsHoldingToTalk] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [screen, setScreen] = useState<VoiceDirectorReply["screen"] | null>(null);
  const [lines, setLines] = useState<ReadonlyArray<MobileDirectorTranscriptLine>>([]);
  const [agenda, setAgenda] = useState<ReadonlyArray<VoiceDirectorAgendaItem>>([]);
  const [actions, setActions] = useState<ReadonlyArray<VoiceDirectorScreenAction>>([]);
  const [suggestions, setSuggestions] = useState<ReadonlyArray<string>>([]);
  const [triage, setTriage] = useState<VoiceDirectorTriageState | null>(null);
  const [executedActionKeys, setExecutedActionKeys] = useState<ReadonlyArray<string>>([]);
  const userId = identity?.userId ?? null;
  const [savedRecap, setLastRecap] = useState<
    (MobileDirectorCallRecap & { userId: string | null }) | null
  >(null);
  const lastRecap = savedRecap?.userId === userId ? savedRecap : null;

  const activeCallRef = useRef<ActiveCallRefState | null>(null);
  const handsFreeRef = useRef(handsFree);
  const phaseRef = useRef<MobileDirectorCallPhase>(phase);
  const voiceIdRef = useRef(voiceId);
  const speechSpeedRef = useRef(speechSpeed);
  const holdToTalkRef = useRef(false);
  const minimizedAtRef = useRef<number | null>(null);
  const linesRef = useRef(lines);
  const executedActionLabelsRef = useRef<string[]>([]);
  const sessionConnectedRef = useRef(false);
  const lastFailedTurnRef = useRef<{
    readonly text: string;
    readonly sent?: SentTurn | undefined;
  } | null>(null);
  /** Hanging up aborts it, which ends a turn that is being sent again. */
  const callOverRef = useRef(new AbortController());

  const [callStep, setCallStep] = useState<MobileDirectorCallStep | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const showReconnecting = useCallback((call: ActiveCallRefState, waiting: boolean) => {
    if (activeCallRef.current === call) setReconnecting(waiting);
  }, []);
  /** What the phone has made of the person's words so far. It is only shown, never kept. */
  const [liveWords, setLiveWords] = useState<string | null>(null);
  // Native callbacks and gestures can run before React commits the new phase.
  const setPhase = useCallback((next: MobileDirectorCallPhase) => {
    phaseRef.current = next;
    setPhaseState(next);
    if (next !== "thinking" && next !== "speaking") setCallStep(null);
    // They stay until the final words take their place.
    if (next !== "transcribing") setLiveWords(null);
  }, []);
  /** The line of the last turn that was spoken, until its answer says whether it was one. */
  const spokenLineRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    voiceIdRef.current = voiceId;
  }, [voiceId]);
  useEffect(() => {
    speechSpeedRef.current = speechSpeed;
  }, [speechSpeed]);
  useEffect(() => {
    if (!active) return;
    // A call that is not a phone call is one iOS knows nothing of. Without this, answering a ring
    // would end it. The phone forgets it by itself when this code reloads.
    const tellPhone = (open: boolean) =>
      void directorSpeechBridge()
        ?.setInAppCall?.(open)
        .catch(() => {});
    tellPhone(true);
    return () => tellPhone(false);
  }, [active]);

  const onBoard = useCallback((board: DirectorBoard | null) => {
    if (liveBoard.current !== board) quietUpdate.current = null;
    liveBoard.current = board;
  }, []);

  const setDisplayMode = useCallback((mode: MobileDirectorDisplayMode) => {
    triggerHaptic("selection");
    setDisplayModeState(mode);
  }, []);

  const setVoiceId = useCallback((nextVoiceId: string) => {
    triggerHaptic("selection");
    setVoiceIdState(nextVoiceId);
    voiceIdRef.current = nextVoiceId;
    activeCallRef.current?.deviceVoice?.retry();
    writePersistedPrefs({
      voiceId: nextVoiceId,
      speechSpeed: speechSpeedRef.current,
    });
  }, []);

  const setSpeechSpeed = useCallback((nextSpeed: number) => {
    triggerHaptic("selection");
    setSpeechSpeedState(nextSpeed);
    speechSpeedRef.current = nextSpeed;
    writePersistedPrefs({
      voiceId: voiceIdRef.current,
      speechSpeed: nextSpeed,
    });
  }, []);

  const [withAudio] = useState(createAudioQueue);
  const ownsAudioRef = useRef(false);
  const playbackRef = useRef<AbortController | null>(null);
  const audioGenerationRef = useRef(0);
  const answerRef = useRef<Answer | null>(null);
  const missedRef = useRef<Answer | null>(null);
  /** How often the app was left. */
  const timesAwayRef = useRef(0);
  const startingRef = useRef<number | null>(null);
  const automaticStartRef = useRef(false);
  const vadTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const recordingRef = useRef<ReturnType<typeof createDirectorSpeechTurn> | null>(null);
  const finishingRef = useRef<ReturnType<typeof createDirectorSpeechTurn> | null>(null);
  const idleRecycleCountRef = useRef(0);
  const consecutiveEmptyTurnsRef = useRef(0);
  const startListeningRef = useRef<(interruption?: DirectorStream) => Promise<void>>(
    async () => {},
  );
  const startingSpeech = useRef<AbortController | null>(null);
  // Expo deactivates the audio session 100 ms after the last player is
  // released. Its recorder registry cannot see the native speech engine.
  const pausedPlayer = useRef<(() => void) | null>(null);
  const retainPlayer = useCallback((release: () => void) => {
    pausedPlayer.current?.();
    pausedPlayer.current = release;
  }, []);
  const monitoringRef = useRef<DirectorStream | null>(null);
  /** Listens for an interruption of what is playing now, again after the call was unmuted. */
  const reopenMonitor = useRef<(() => Promise<void>) | null>(null);
  const talkRef = useRef<{
    readonly ask: (
      text: string,
      unheard: boolean,
      timing?: DirectorTiming,
      button?: ConfirmButton,
      named?: SentTurn,
    ) => Promise<void>;
    /** Calls off what was just said. The sound has to be stopped before. */
    readonly cancel: () => void;
  } | null>(null);
  /** The turn being answered went through `talkRef`, which can call it off. */
  const canCancelRef = useRef(false);
  const [canCancel, setCanCancelState] = useState(false);
  const setCanCancel = useCallback((can: boolean) => {
    canCancelRef.current = can;
    setCanCancelState(can);
  }, []);
  /** A turn was called off before its answer came, so the server may hold a question unseen here. */
  const calledOffRef = useRef(false);
  const sayAgainRef = useRef(createSayAgain());
  /** A turn that began by silencing a question. */
  const silencedTurnRef = useRef<ReturnType<typeof createDirectorSpeechTurn> | null>(null);
  // A confirmation may be answered only after it was read out in full.
  const readBackRef = useRef(false);
  const holdsQuestionRef = useRef(createQuestionCheck());
  const [voiceNote, setVoiceNote] = useState<"device" | "text" | "ignored" | null>(null);
  const recordingStreamRef = useRef<DirectorStream | null>(null);
  const disableStreamingRef = useRef(false);
  const lastVoiceRef = useRef<number | null>(null);
  const turnEndRef = useRef<ReturnType<typeof createTurnEnd> | null>(null);
  const phoneRef = useRef<PhoneCall | null>(null);
  const startingPhone = useRef<AbortController | null>(null);
  const endPhoneHandoff = useRef<(() => void) | null>(null);
  const [phoneCall, setPhoneCall] = useState(false);
  const [muted, setMuted] = useState(false);
  const [onHold, setOnHold] = useState(false);
  /**
   * When a phone call last got a turn, and since when its microphone is closed. Only a turn starts
   * the count again: not what the Director says, and not muting. Closed time is left out of it.
   */
  const quietRef = useRef<{ since: number; closed: number | null }>({ since: 0, closed: null });
  const quietTooLong = useCallback(
    () => phoneRef.current !== null && Date.now() - quietRef.current.since >= PHONE_QUIET_MS,
    [],
  );
  const relistensRef = useRef(0);
  const sayGoodbyeRef = useRef<(text: string) => Promise<void>>(async () => {});
  const replayMissedRef = useRef<(opening?: string) => Promise<void>>(async () => {});
  /** Asked for while the screen could not be seen. */
  const laterOnScreen = useRef<VoiceDirectorScreenAction | null>(null);

  /** Closes the microphone and tells iOS that the call is over. */
  const closePhone = useCallback(() => {
    startingPhone.current?.abort();
    startingPhone.current = null;
    phoneRef.current?.end();
    phoneRef.current = null;
    endPhoneHandoff.current?.();
    endPhoneHandoff.current = null;
    setPhoneCall(false);
    setMuted(false);
    setOnHold(false);
  }, []);

  const closeMonitor = useCallback(() => {
    const monitor = monitoringRef.current;
    monitoringRef.current = null;
    if (monitor) {
      // Stop listening immediately, even while a clip owns the player queue.
      const stopped = monitor.cancel();
      void withAudio(() => stopped);
    }
  }, [withAudio]);

  const setHandsFree = useCallback(
    (enabled: boolean) => {
      if (!enabled) closeMonitor();
      handsFreeRef.current = enabled;
      setHandsFreeState(enabled);
      if (
        !enabled &&
        automaticStartRef.current &&
        startingRef.current !== null &&
        !recordingRef.current
      ) {
        startingSpeech.current?.abort();
        startingRef.current = null;
        setPhase("idle");
      }
    },
    [closeMonitor, setPhase],
  );

  const recorder = useAudioRecorder(RECORDING_OPTIONS);

  const appendLine = useCallback(
    (
      who: "You" | "Director",
      text: string,
      meta?: {
        readonly pending?: boolean;
        readonly topic?: string | undefined;
        readonly notice?: boolean;
        readonly navigation?: boolean;
        readonly actions?: ReadonlyArray<VoiceDirectorScreenAction>;
        readonly triage?: VoiceDirectorTriageState | null;
        readonly screen?: VoiceDirectorReply["screen"] | null;
      },
    ) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      linesRef.current = [
        ...linesRef.current.slice(-60),
        {
          id,
          who,
          text: trimmed,
          createdAt: Date.now(),
          ...meta,
        },
      ];
      setLines(linesRef.current);
      return id;
    },
    [],
  );

  /** Corrects a line to what was really heard; one that was not heard at all goes. */
  const amendLine = useCallback((id: string, text: string) => {
    linesRef.current = linesRef.current.flatMap((line) =>
      line.id !== id ? [line] : text ? [{ ...line, text }] : [],
    );
    setLines(linesRef.current);
  }, []);

  const clearVadTimer = useCallback(() => {
    if (vadTimerRef.current !== null) {
      clearInterval(vadTimerRef.current);
      vadTimerRef.current = null;
    }
  }, []);

  const stopPlayback = useCallback(() => {
    quietUpdate.current = null;
    audioGenerationRef.current += 1;
    answerRef.current = null;
    playbackRef.current?.abort();
    playbackRef.current = null;
    reopenMonitor.current = null;
    closeMonitor();
    startingSpeech.current?.abort();
    startingRef.current = null;
  }, [closeMonitor]);

  const stopSpeaking = useCallback(() => {
    if (phaseRef.current !== "speaking" || startingRef.current !== null) return;
    stopPlayback();
    setPhase("idle");
  }, [setPhase, stopPlayback]);

  /** Another call has the sound. What was being said is kept for when that call is over. */
  const holdPlayback = useCallback(() => {
    const answer = answerRef.current;
    if (answer) {
      answer.held = true;
      missedRef.current = answer;
    }
    stopPlayback();
    setPhase("idle");
  }, [setPhase, stopPlayback]);

  /** The person moved on, so what they missed is not played any more. */
  const dropMissed = useCallback(() => {
    const missed = missedRef.current;
    missedRef.current = null;
    missed?.settle(false);
  }, []);

  const stopRecordingRaw = useCallback(
    async (
      /** "heard" keeps the turn too, but its words are known already. */
      disposition: "discard" | "transcribe" | "heard" = "discard",
      onFinal?: (text: string, raw: string) => void,
    ): Promise<string | null> => {
      if (disposition === "discard") {
        // What was just said stays on screen until it stands in the conversation.
        if (phaseRef.current !== "transcribing") setLiveWords(null);
        startingRef.current = null;
        finishingRef.current?.cancel();
        finishingRef.current = null;
      }
      clearVadTimer();
      setAudioLevel(0);
      setSilenceProgress(0);
      const turn = recordingRef.current;
      if (!turn) return null;
      recordingRef.current = null;
      if (disposition === "discard") turn.cancel();
      voiceInProgress.current = false;
      const stream = recordingStreamRef.current;
      recordingStreamRef.current = null;
      if (stream) {
        return withAudio(async () => {
          if (disposition !== "transcribe") {
            await stream.cancel();
            return null;
          }
          const result = await stream.finish();
          if (result) onFinal?.(result.text, result.raw);
          return result?.uri ?? null;
        });
      }
      // Expo may release the shared object just after synchronous unmount cleanup.
      let uri: string | null = null;
      try {
        uri = recorder.uri;
      } catch {
        // A media services reset can invalidate the recorder.
      }
      return withAudio(async () => {
        try {
          await recorder.stop();
          return recorder.uri ?? uri;
        } catch {
          safeDeleteFile(uri);
          return null;
        }
      });
    },
    [clearVadTimer, recorder, setAudioLevel, setSilenceProgress, withAudio],
  );

  const releaseAudio = useCallback(
    () =>
      withAudio(async () => {
        if (activeCallRef.current || !ownsAudioRef.current) return;
        pausedPlayer.current?.();
        pausedPlayer.current = null;
        ownsAudioRef.current = false;
        await setAudioModeAsync({ allowsRecording: false }).catch(() => {});
        if (!activeCallRef.current) await setIsAudioActiveAsync(false).catch(() => {});
      }),
    [withAudio],
  );

  /** Hands the audio session to the speaker, with the microphone open only for an interruption. */
  const openPlayback = useCallback(
    async (input: {
      readonly signal: AbortSignal;
      readonly playback: () => string;
      readonly mayInterrupt: () => boolean;
      /** Only a request for quiet may interrupt, and it answers nothing. */
      readonly stopOnly: () => boolean;
      /** Runs before the microphone takes over from the speaker. */
      readonly onInterrupt?: () => void;
    }) => {
      const { signal, mayInterrupt } = input;
      safeDeleteFile(await stopRecordingRaw());
      await withAudio(async () => {
        if (!phoneRef.current) await untilInApp(signal);
        if (signal.aborted) return;
        // A phone call has its own audio session, which Expo must not touch.
        const phone = phoneRef.current;
        if (!phone) {
          ownsAudioRef.current = true;
          await setAudioModeAsync({
            allowsRecording: false,
            playsInSilentMode: true,
            shouldPlayInBackground: false,
            interruptionMode: "doNotMix",
          }).catch(() => {});
          // Composer dictation deactivates Expo audio, which silently ignores play()
          // until explicitly re-enabled, even after changing the audio mode.
          if (!signal.aborted) await setIsAudioActiveAsync(true).catch(() => {});
        }
        const open = async () => {
          if (!mayInterrupt()) return;
          const monitor = await openDirectorStream(
            {
              playback: input.playback,
              stopOnly: input.stopOnly,
              interrupt: () => {
                const active = monitoringRef.current;
                if (!active || active !== monitor || !mayInterrupt()) return;
                // Transfer ownership before aborting playback. The first words
                // stay in the same recognition request.
                monitoringRef.current = null;
                input.onInterrupt?.();
                void startListeningRef.current(active);
              },
              oneVoice: {
                locked: () => voiceLocked.current,
                ask: async (audio, asking) => {
                  const call = activeCallRef.current;
                  if (!call?.conversational) return null;
                  const answer = await turnEndCommand({
                    environmentId: call.environmentId,
                    input: { ...audio, callId: call.callId, signal: asking },
                  });
                  return answer._tag === "Success" ? answer.value : null;
                },
              },
            },
            signal,
            phone ? () => phone.listening : undefined,
          ).catch(() => null);
          const wanted = !phone || (reopenMonitor.current === open && !monitoringRef.current);
          if (monitor && (!mayInterrupt() || !wanted)) await monitor.cancel();
          else if (wanted) monitoringRef.current = monitor;
        };
        if (phone) reopenMonitor.current = open;
        await open();
      });
    },
    [stopRecordingRaw, turnEndCommand, withAudio],
  );

  /** Tells `onLeft` when a sound stopped short because the app was left, not because it failed. */
  const orLeft = useCallback(async (play: () => Promise<boolean>, onLeft: () => void) => {
    const before = timesAwayRef.current;
    let ended = false;
    try {
      ended = await play();
      return ended;
    } finally {
      if (!ended && timesAwayRef.current !== before) onLeft();
    }
  }, []);

  const afterSpeech = useCallback(
    async (current: () => boolean, resume: boolean) => {
      reopenMonitor.current = null;
      closeMonitor();
      if (resume && handsFreeRef.current) {
        await delayMs(POST_TTS_LISTEN_DELAY_MS);
        if (!current()) return;
        if (handsFreeRef.current) {
          await startListeningRef.current();
          return;
        }
      }
      setPhase("idle");
    },
    [closeMonitor, setPhase],
  );

  /** A question or a hand-over to the screen waits, which words over the Director must not answer. */
  const somethingWaits = useCallback(
    () => Boolean(latestReply.current?.pending || latestReply.current?.screen),
    [],
  );

  const speakText = useCallback(
    async (
      text: string,
      opts?: {
        readonly resumeListeningAfter?: boolean;
        readonly notice?: boolean;
        readonly timing?: Pick<DirectorTiming, "playing">;
        readonly voiceOverride?: string;
        readonly speedOverride?: number;
        /** Every word was played, before the microphone opens again. */
        readonly onHeard?: () => void;
        /** The second and last time this answer is played. */
        readonly replay?: boolean;
        /** The text so far that was played to its end. */
        readonly onReached?: (text: string) => void;
      },
    ): Promise<void> => {
      const trimmed = text.trim();
      const call = activeCallRef.current;
      if (!trimmed || !call) return;

      stopPlayback();
      setCallStep(null);
      const preview = opts?.voiceOverride !== undefined;
      const answer: Answer | null =
        opts?.notice || opts?.replay || preview
          ? null
          : {
              speech: trimmed,
              ready: true,
              open: false,
              resume: opts?.resumeListeningAfter !== false,
              held: false,
              replayed: false,
              settle: (all) => {
                if (all) opts?.onHeard?.();
              },
            };
      answerRef.current = answer;
      if (answer && phoneRef.current?.audible === false) {
        holdPlayback();
        return;
      }
      let left = false;
      const onLeft = () => {
        left = true;
      };
      const controller = new AbortController();
      playbackRef.current = controller;
      const { signal } = controller;
      const current = () => !signal.aborted && activeCallRef.current === call;
      setPhase("speaking");
      const chunks = splitSpeechIntoChunks(trimmed);
      const selectedVoice = opts?.voiceOverride ?? voiceIdRef.current;
      const selectedSpeed = opts?.speedOverride ?? speechSpeedRef.current;

      if (preview) call.deviceVoice?.retry();
      const natural = call.natural && !preview;
      const oneVoice = call.conversational || natural;
      const preferDevice =
        !preview && !natural && call.deviceVoice?.preferDevice(selectedVoice) === true;
      // The server keeps one voice for everything asked for under this name.
      const reply = natural ? Crypto.randomUUID() : undefined;
      if (natural) setVoiceNote(null);
      let unspoken = false;
      let device = false;
      let reached = 0;
      const heard = await playDirectorSpeech({
        chunks,
        current,
        signal,
        preview,
        basicVoiceOnly: () => call.deviceVoice?.hasHighQualityVoice(selectedVoice) === false,
        ...(oneVoice
          ? {
              onUnspoken: () => {
                unspoken = true;
                setVoiceNote("text");
              },
            }
          : {}),
        preparePlayback: () =>
          openPlayback({
            signal,
            playback: () => trimmed,
            mayInterrupt: () =>
              current() &&
              handsFreeRef.current &&
              !call.workThreadId &&
              !disableStreamingRef.current &&
              opts?.resumeListeningAfter !== false &&
              !opts?.voiceOverride &&
              !opts?.notice,
            stopOnly: somethingWaits,
          }),
        synthesize: async (chunkText, requestSignal) => {
          if (preferDevice) return null;
          const answer = await localSpeakCommand({
            environmentId: call.environmentId,
            input: {
              text: chunkText,
              signal: requestSignal,
              format: "wav",
              voice: selectedVoice,
              speed: selectedSpeed,
              ...(reply ? { reply } : {}),
            },
          });
          if (answer?._tag === "Success") return answer.value.audioBase64;
          return natural && !speechUnreachable(squashAtomCommandFailure(answer)) ? false : null;
        },
        play: (clip, length) => {
          const played = withAudio(async () => {
            if (!phoneRef.current) await untilInApp(signal);
            if (!current()) return false;
            let started = false;
            const onStart = () => {
              started = true;
              if (!current()) return;
              setUsingLocalVoice(true);
              opts?.timing?.playing("clip");
            };
            const phone = phoneRef.current;
            if (phone) {
              const speech = phone.speak(signal, onStart);
              speech.add(clip, CLIP_SAMPLE_RATE);
              const ended = await speech.done();
              if (!ended && !started) throw new Error("The clip could not be played.");
              if (ended) opts?.onReached?.(chunks.slice(0, ++reached).join(" "));
              return ended;
            }
            return orLeft(
              () =>
                playDirectorClip(
                  clip,
                  length,
                  signal,
                  onStart,
                  !call.workThreadId && directorSpeechBridge() ? retainPlayer : undefined,
                ),
              onLeft,
            );
          });
          // The voice was reached, so a clip that will not play is no reason for another one.
          return natural ? played.catch(() => false) : played;
        },
        speakOnDevice: (remainingText) =>
          withAudio(async () => {
            if (!phoneRef.current) await untilInApp(signal);
            if (!current() || phoneRef.current?.audible === false) return false;
            device = true;
            setUsingLocalVoice(false);
            if (oneVoice) setVoiceNote("device");
            const voice = call.deviceVoice?.select(selectedVoice);
            return orLeft(
              () =>
                speakDirectorOnDevice(
                  preview
                    ? "The preview couldn’t load. This is the backup voice on your device."
                    : remainingText,
                  selectedSpeed,
                  signal,
                  () => {
                    if (current()) opts?.timing?.playing("device");
                  },
                  voice,
                  Boolean(phoneRef.current),
                ),
              onLeft,
            );
          }),
      });

      if (!current()) return;
      if (answer && !heard && !phoneRef.current && left) {
        missedRef.current = answer;
        await replayMissedRef.current();
        return;
      }
      if (unspoken && phoneRef.current?.audible) {
        // Nobody may be looking at the note on the screen.
        await withAudio(() =>
          speakDirectorOnDevice(
            REST_ON_SCREEN,
            selectedSpeed,
            signal,
            undefined,
            call.deviceVoice?.select(selectedVoice),
            true,
          ),
        );
        if (!current()) return;
      }
      // The device's voice is no proof, in a phone call, that a question was heard.
      if (heard && !(device && phoneRef.current)) opts?.onHeard?.();
      if (answerRef.current === answer) answerRef.current = null;
      if (!opts?.notice) {
        idleRecycleCountRef.current = 0;
        consecutiveEmptyTurnsRef.current = 0;
      }
      await afterSpeech(current, opts?.resumeListeningAfter !== false);
    },
    [
      afterSpeech,
      holdPlayback,
      localSpeakCommand,
      openPlayback,
      orLeft,
      retainPlayer,
      setPhase,
      somethingWaits,
      stopPlayback,
      withAudio,
    ],
  );

  /** Plays the answer the person missed, once. Nothing is asked of the Director again. */
  const replayMissed = useCallback(
    async (opening = "") => {
      const missed = missedRef.current;
      if (!missed || missed.replayed) return;
      const resumeListeningAfter = missed.resume;
      if (!missed.ready && missed.open) {
        // The rest of it is still being written. Its end comes back here.
        setPhase("thinking");
        return;
      }
      if (!missed.ready) {
        // Nothing more of it is coming, so there is nothing to wait for.
        missedRef.current = null;
        const call = activeCallRef.current;
        if (opening) await speakText(opening.trim(), { notice: true, resumeListeningAfter });
        else await afterSpeech(() => activeCallRef.current === call, resumeListeningAfter);
        return;
      }
      missed.replayed = true;
      setVoiceNote(null);
      await speakText(`${opening}${missed.speech}`, {
        replay: true,
        resumeListeningAfter,
        onReached: (text) => missed.reached?.(text.slice(opening.length)),
        onHeard: () => {
          if (missedRef.current === missed) missedRef.current = null;
          missed.settle(true);
        },
      });
    },
    [afterSpeech, setPhase, speakText],
  );
  useEffect(() => {
    replayMissedRef.current = replayMissed;
  }, [replayMissed]);
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      // Control Centre or a notification only makes it inactive, and the sound goes on.
      if (state === "background") timesAwayRef.current += 1;
    });
    return () => subscription.remove();
  }, []);

  /** Tells the caller, who may not be looking, and then listens again. */
  const sayNotice = useCallback(
    async (text: string) => {
      appendLine("Director", text, { notice: true });
      await speakText(text, { notice: true });
    },
    [appendLine, speakText],
  );

  /**
   * Whether to ask for the words again, because the server took them for the Director's own. On a
   * loudspeaker every reply can come back like that, so it is asked once, until words said over the
   * Director did get an answer.
   */
  const lostAsEcho = useCallback(
    (reply: VoiceDirectorReply, timing?: Partial<Pick<DirectorTiming, "speech" | "overReply">>) => {
      if (reply.echo && !reply.speech.trim()) {
        const { startedAt, endedAt } = timing?.speech?.() ?? {};
        return (
          startedAt !== undefined &&
          endedAt !== undefined &&
          phoneRef.current?.audible !== false &&
          sayAgainRef.current.dropped(endedAt - startedAt)
        );
      }
      if (reply.speech.trim() && !reply.ignored)
        sayAgainRef.current.answered({ overReply: timing?.overReply });
      return false;
    },
    [],
  );

  const previewVoice = useCallback(
    async (nextVoiceId: string, nextSpeed?: number) => {
      await speakText("Hey, how can I help you today?", {
        resumeListeningAfter: false,
        voiceOverride: nextVoiceId,
        ...(nextSpeed !== undefined ? { speedOverride: nextSpeed } : {}),
      });
    },
    [speakText],
  );

  // Leave the recorder alone until a natural idle recycle. A new board, a
  // gesture or a different turn invalidates the queued spoken update.
  const offerUpdate = useCallback(
    (summary: string, resume: boolean) => {
      if (
        !activeCallRef.current ||
        !sessionConnectedRef.current ||
        latestReply.current?.pending ||
        latestReply.current?.screen ||
        sendingRef.current ||
        finishingRef.current ||
        startingRef.current !== null ||
        voiceInProgress.current ||
        holdToTalkRef.current
      )
        return;
      if (phaseRef.current === "idle") {
        // Nobody can be asked to tap the microphone of a phone call.
        const listen = resume || phoneRef.current !== null;
        void speakText(summary, { resumeListeningAfter: listen, notice: true });
      } else if (recordingRef.current && handsFreeRef.current) {
        quietUpdate.current = summary;
      }
    },
    [speakText],
  );

  const handleBoardNotice = useCallback(
    (summary: string) => {
      appendLine("Director", summary, { notice: true });
      offerUpdate(summary, false);
    },
    [appendLine, offerUpdate],
  );

  const setMinimized = useCallback(
    (nextMinimized: boolean) => {
      const awaySince = minimizedAtRef.current;
      if ((awaySince !== null) === nextMinimized) return;
      minimizedAtRef.current = nextMinimized ? Date.now() : null;
      setMinimizedState(nextMinimized);
      triggerHaptic("light");
      const call = activeCallRef.current;
      const before = latestReply.current;
      const generation = audioGenerationRef.current;
      const board = liveBoard.current;
      const available = () =>
        !voiceInProgress.current &&
        !holdToTalkRef.current &&
        !sendingRef.current &&
        !finishingRef.current &&
        startingRef.current === null &&
        (phaseRef.current === "idle" || phaseRef.current === "listening");
      if (
        awaySince === null ||
        Date.now() - awaySince < RETURN_CHECKIN_MIN_AWAY_MS ||
        !call ||
        call.workThreadId ||
        !before ||
        before.pending ||
        before.screen ||
        !available()
      )
        return;

      void (async () => {
        try {
          const res = await directorCommand({
            environmentId: call.environmentId,
            input: { callId: call.callId, action: "check_in" },
          });
          if (
            activeCallRef.current !== call ||
            minimizedAtRef.current !== null ||
            audioGenerationRef.current !== generation ||
            latestReply.current !== before ||
            liveBoard.current !== board ||
            !available() ||
            res._tag !== "Success" ||
            res.value.pending ||
            res.value.screen
          )
            return;
          const reply = res.value;
          if (reply.agenda) {
            setAgenda(reply.agenda);
            latestReply.current = {
              ...before,
              agenda: reply.agenda,
              triage: reply.triage,
              actions: reply.actions ?? [],
            };
          }
          if (reply.triage !== undefined) setTriage(reply.triage ?? null);
          if (reply.suggestions?.length) setSuggestions(reply.suggestions);
          setActions(reply.actions ?? []);
          if (reply.speech) {
            appendLine("Director", reply.speech, {
              ...(reply.actions ? { actions: reply.actions } : {}),
              triage: reply.triage ?? null,
            });
            offerUpdate(reply.speech, true);
          }
        } catch {
          // Older servers may not support check_in.
        }
      })();
    },
    [appendLine, directorCommand, offerUpdate],
  );

  const openScreen = useCallback(
    async (action: VoiceDirectorScreenAction, options?: { readonly minimize?: boolean }) => {
      const call = activeCallRef.current;
      const targetEnvId = call?.environmentId ?? environmentId;
      if (!targetEnvId) return;
      if (phoneRef.current && !inView()) {
        laterOnScreen.current = action;
        return "later";
      }

      triggerHaptic("medium");
      const unavailable = "I couldn't open that here. You can try again from the agenda.";
      try {
        if (action.url && !/^https?:\/\//i.test(action.url)) throw new Error(unavailable);
        const director = () =>
          navigation.navigate("Director", {
            environmentId: targetEnvId,
            focusDecisionKey: decisionTarget(action),
            focusNonce: Date.now(),
          });
        switch (action.kind) {
          case "open_provider_auth":
            navigation.navigate("Providers", { environmentId: targetEnvId });
            break;
          case "open_sign_in":
          case "open_visual":
            if (action.computerId) {
              navigation.navigate("ComputerScreen", {
                environmentId: targetEnvId,
                computerId: action.computerId,
              });
              break;
            }
            if (action.threadId && (action.kind === "open_visual" || action.url)) {
              if (action.url) {
                await openBrowserTab({
                  environmentId: targetEnvId,
                  threadId: ThreadId.make(action.threadId),
                  url: action.url,
                });
                if (activeCallRef.current !== call) return;
              }
              navigation.navigate("ThreadBrowser", {
                environmentId: targetEnvId,
                threadId: action.threadId,
              });
            } else if (action.url) {
              if (
                !(await tryOpenExternalUrl(
                  action.url,
                  action.kind === "open_sign_in" ? "provider-auth" : "markdown-link",
                ))
              )
                throw new Error(unavailable);
            } else if (action.kind === "open_sign_in") {
              navigation.navigate("Providers", { environmentId: targetEnvId });
            } else throw new Error(unavailable);
            break;
          case "open_thread":
            if (!action.threadId) throw new Error(unavailable);
            navigation.navigate("Thread", {
              environmentId: targetEnvId,
              threadId: action.threadId,
            });
            break;
          case "open_item":
          case "open_today":
            director();
            break;
          case "open_url":
            if (!action.url || !(await tryOpenExternalUrl(action.url, "pull-request")))
              throw new Error(unavailable);
            break;
        }
        if (activeCallRef.current !== call) return;
        const key = directorActionKey(action);
        setExecutedActionKeys((prev) => (prev.includes(key) ? prev : [...prev, key]));
        const label = action.kind === "open_item" ? action.detail || action.label : action.label;
        if (!executedActionLabelsRef.current.includes(label))
          executedActionLabelsRef.current.push(label);
        if (options?.minimize !== false) setMinimized(true);
        return true;
      } catch {
        if (activeCallRef.current === call) setError(unavailable);
      }
    },
    [environmentId, navigation, setMinimized],
  );

  const openLater = useEffectEvent(() => {
    const action = laterOnScreen.current;
    laterOnScreen.current = null;
    if (action && activeCallRef.current) void openScreen(action);
  });
  useEffect(() => {
    if (!phoneCall) return;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") openLater();
    });
    return () => subscription.remove();
  }, [phoneCall]);

  const executeScreenAction = useCallback<MobileDirectorCallContextValue["executeScreenAction"]>(
    async (action, opts) => {
      await openScreen(action, opts);
    },
    [openScreen],
  );

  const appendReply = useCallback(
    (reply: VoiceDirectorReply, text: string) => {
      const step = reply.triage ?? null;
      return appendLine("Director", text, {
        pending: reply.pending,
        navigation: reply.tool === "open_screen_action",
        topic:
          reply.tool === "screen_walkthrough" || reply.tool === "triage_step"
            ? step?.item.title
            : undefined,
        ...(reply.actions && reply.actions.length > 0 ? { actions: reply.actions } : {}),
        triage: step,
        screen: reply.screen ?? null,
      });
    },
    [appendLine],
  );

  const applyDirectorReply = useCallback(
    async (
      reply: VoiceDirectorReply,
      opts?: {
        readonly resumeListeningAfter?: boolean;
        readonly skipAutoOpen?: boolean;
        readonly timing?: Pick<DirectorTiming, "replied" | "playing"> &
          Partial<Pick<DirectorTiming, "speech" | "overReply">>;
        /** Already being spoken and written down by the stream it came from. */
        readonly streamed?: boolean;
      },
    ) => {
      opts?.timing?.replied();
      latestReply.current = reply;
      // Talk that was not for the Director must not stand there like an order.
      if (reply.ignored && spokenLineRef.current) amendLine(spokenLineRef.current, "");
      spokenLineRef.current = undefined;
      if (reply.directorName) {
        setDirectorName(reply.directorName);
      }
      setPending(reply.pending);
      setScreen(reply.screen ?? null);
      const nextAgenda = reply.agenda ?? agenda;
      if (reply.agenda) {
        setAgenda(reply.agenda);
      }
      setActions(reply.actions ?? []);
      const nextTriage = reply.triage !== undefined ? (reply.triage ?? null) : null;
      setTriage(nextTriage);

      const nextSuggestions =
        reply.suggestions && reply.suggestions.length > 0
          ? reply.suggestions
          : buildFallbackSuggestions({
              pending: reply.pending,
              triage: nextTriage,
              agenda: nextAgenda,
            });
      setSuggestions(nextSuggestions);

      if (reply.speech && !opts?.streamed) appendReply(reply, writtenReply(reply));

      const autoAction = !opts?.skipAutoOpen
        ? reply.actions?.find((item) => item.autoOpen)
        : undefined;
      if (autoAction) {
        void executeScreenAction(autoAction, { minimize: true });
      }

      if (opts?.streamed) return;
      const asksQuestion = holdsQuestionRef.current(reply);
      if (reply.speech) {
        lostAsEcho(reply, opts?.timing);
        await speakText(reply.speech, {
          resumeListeningAfter: opts?.resumeListeningAfter ?? true,
          ...(opts?.timing ? { timing: opts.timing } : {}),
          onHeard: () => {
            if (
              asksQuestion &&
              !activeCallRef.current?.conversational &&
              latestReply.current === reply
            )
              readBackRef.current = true;
          },
        });
      } else if (lostAsEcho(reply, opts?.timing)) {
        await sayNotice(SAY_AGAIN);
      } else if (handsFreeRef.current && opts?.resumeListeningAfter !== false) {
        await startListeningRef.current();
      } else {
        setPhase("idle");
      }
    },
    [
      agenda,
      amendLine,
      appendReply,
      executeScreenAction,
      lostAsEcho,
      sayNotice,
      setPhase,
      speakText,
    ],
  );

  useEffect(() => {
    latestWork.current = work;
    if (
      !work?.live ||
      !work.projection ||
      !workCall ||
      workCall.userId !== userId ||
      activeCallRef.current !== workCall ||
      work.projection.thread.id !== workCall.workThreadId
    )
      return;
    if (!workObserver.current) {
      workObserver.current = createVoiceWorkObserver(work.projection, { sessionMode: true });
      return;
    }
    const updates = workObserver.current(work.projection);
    for (const update of updates) appendLine("Director", update.text);
    const answer = updates.findLast((update) => update.speak);
    if (
      !answer ||
      voiceInProgress.current ||
      sendingRef.current ||
      finishingRef.current ||
      (phaseRef.current !== "idle" && phaseRef.current !== "listening")
    )
      return;
    const generation = audioGenerationRef.current;
    void stopRecordingRaw().then((uri) => {
      safeDeleteFile(uri);
      if (
        activeCallRef.current === workCall &&
        audioGenerationRef.current === generation &&
        !sendingRef.current
      )
        void speakText(answer.text.slice(0, 440));
    });
  }, [work, workCall, userId, appendLine, speakText, stopRecordingRaw]);

  const applyReplyRef = useRef(applyDirectorReply);
  useEffect(() => {
    applyReplyRef.current = applyDirectorReply;
  }, [applyDirectorReply]);

  /** Turns whose reply is played while it is still being written. */
  const createConversation = useCallback(
    (call: ActiveCallRefState) => {
      let asked = "";
      let sent: SentTurn | undefined;
      let timing: DirectorTiming | undefined;
      let answer: VoiceDirectorReply | null = null;
      let line: string | undefined;
      let cut = false;
      /** The turn may carry out a change, so nothing in the room may end it before it is told. */
      let mayAct = false;
      /** The stream ended by itself, so nothing of the answer is missing. */
      let whole = false;
      /** The words did not get through, so the person is asked for them again. */
      let sayAgain = false;
      const director = createDirectorTalk({
        callId: call.callId,
        request: async (input) => {
          const result = await directorStreamCommand({
            environmentId: call.environmentId,
            input: {
              ...input,
              turn: sent
                ? { ...input.turn, ...againAfter(sent, input.turn.againAfterMs) }
                : input.turn,
              onEvent: (event) => {
                // What still arrives of a turn that was given up says nothing about this one.
                if (!input.signal.aborted) {
                  if (event.type === "done") whole = true;
                  // The server says something meanwhile only when it is looking something up.
                  if (event.type === "sentence" || event.type === "reply")
                    setCallStep(event.type === "sentence" && event.filler ? "lookup" : null);
                }
                input.onEvent(event);
              },
            },
          });
          if (result._tag === "Failure") throw squashAtomCommandFailure(result);
          return result;
        },
        onReconnecting: (waiting) => showReconnecting(call, waiting),
        speech: () => ({
          voice: voiceIdRef.current,
          speed: speechSpeedRef.current,
          format: phoneRef.current ? "pcm" : "wav",
        }),
        openVoice: (onCut) => {
          const controller = new AbortController();
          playbackRef.current = controller;
          const { signal } = controller;
          const current = () => !signal.aborted && activeCallRef.current === call;
          answer = null;
          line = undefined;
          cut = false;
          whole = false;
          sayAgain = false;
          setVoiceNote(null);
          let left = false;
          const onLeft = () => {
            left = true;
          };
          /** What was said, by its place in the reply. Empty for what is no part of the answer. */
          const words: string[] = [];
          let heardWords = "";
          /** What was heard before the part that is played again. */
          let before = "";
          let tell: ((all: boolean, heard: string) => void) | undefined;
          /** Set once the whole answer is known: keeps it to be played again. */
          let keep: ((heard: string, rest?: string) => void) | undefined;
          const said: Answer = {
            speech: "",
            ready: false,
            open: true,
            held: false,
            replayed: false,
            resume: true,
            reached: (text) => {
              const heard = `${before} ${text}`.trim();
              if (heard.length > heardWords.length) heardWords = heard;
            },
            settle: (all) => {
              if (tell) tell(all, heardWords);
              else {
                // Still being written: it stops here. A question already on screen stays whole.
                cut = true;
                line = undefined;
                onCut(heardWords);
              }
            },
          };
          answerRef.current = said;
          const phone = phoneRef.current;
          // The microphone opens again while the answer is still being thought up. A person who
          // only paused goes on talking then, and those words belong to the same sentence.
          let opening: Promise<void> | undefined;
          const openEarly = () =>
            (opening ??= openPlayback({
              signal,
              playback: () => voice.playback(),
              mayInterrupt: () => current() && handsFreeRef.current && !disableStreamingRef.current,
              stopOnly: () => Boolean(answer?.pending || answer?.screen),
              onInterrupt: () => {
                if (sendingRef.current === call) sendingRef.current = null;
              },
            }));
          const voice = createReplyVoice({
            signal,
            phone: phone
              ? {
                  silence: phone.silence,
                  speak: (onStart) =>
                    phone.speak(signal, () => {
                      if (!current()) return;
                      setUsingLocalVoice(true);
                      onStart();
                    }),
                }
              : undefined,
            preparePlayback: async () => {
              timing?.replied();
              if (phoneRef.current?.audible === false) {
                sendingRef.current = null;
                holdPlayback();
                return;
              }
              setPhase("speaking");
              sendingRef.current = null;
              await openEarly();
            },
            play: (clip, length, onStart) =>
              withAudio(async () => {
                await untilInApp(signal);
                if (!current()) return false;
                return orLeft(
                  () =>
                    playDirectorClip(
                      clip,
                      length,
                      signal,
                      () => {
                        if (!current()) return;
                        setUsingLocalVoice(true);
                        onStart();
                      },
                      directorSpeechBridge() ? retainPlayer : undefined,
                    ),
                  onLeft,
                );
              }),
            onAnswering: () => timing?.playing("clip"),
            speakOnDevice: (text) =>
              withAudio(async () => {
                if (!phoneRef.current) await untilInApp(signal);
                if (!current() || phoneRef.current?.audible === false) return false;
                return orLeft(
                  () =>
                    speakDirectorOnDevice(
                      text,
                      speechSpeedRef.current,
                      signal,
                      () => {
                        if (current()) timing?.playing("device");
                      },
                      call.deviceVoice?.select(voiceIdRef.current),
                      Boolean(phoneRef.current),
                    ),
                  onLeft,
                );
              }),
            onNote: (note) => {
              setVoiceNote(note);
              if (note === "device") setUsingLocalVoice(false);
            },
            onCut: (heard) => {
              if (said.held) {
                // The person did not stop it, so the rest of it is still collected.
                heardWords = heard;
                keep?.(heard);
                return;
              }
              cut = true;
              said.open = false;
              onCut(heard);
              if (!heard && line) amendLine(line, "");
            },
            onDone: () => {
              idleRecycleCountRef.current = 0;
              consecutiveEmptyTurnsRef.current = 0;
              // It is over, so another call can no longer take anything away from it.
              if (answerRef.current === said) answerRef.current = null;
              if (missedRef.current === said) void replayMissedRef.current();
              else if (sayAgain && current() && phoneRef.current?.audible !== false)
                void sayNotice(SAY_AGAIN);
              else void afterSpeech(current, true);
            },
          });
          // Failing here is found out, and handled, when there is something to play.
          if (handsFreeRef.current && !mayAct) openEarly().catch(() => {});
          return {
            ...voice,
            sentence: (index, text, filler) => {
              // Giving up is said in the first place, which may have been played already.
              const place = sent && text && words[index] !== undefined ? words.length : index;
              words[place] = filler ? "" : text;
              voice.sentence(place, text, filler);
            },
            finish: (onComplete) => {
              const spoken = words.filter(Boolean).join(" ");
              const full = answer?.speech.trim() || spoken;
              const store = (heard: string, rest = full) => {
                said.speech = rest;
                said.ready = true;
                heardWords = heard;
                before = rest === full ? "" : heard;
                tell = onComplete;
              };
              keep = store;
              said.open = false;
              if (said.held) {
                if (missedRef.current !== said) return;
                store(heardWords);
                const back = phoneRef.current?.audible === true;
                if (!full) {
                  missedRef.current = null;
                  said.settle(true);
                  if (back) void afterSpeech(() => activeCallRef.current === call, true);
                  else setPhase("idle");
                } else if (back) void replayMissedRef.current("I'm back. ");
                return;
              }
              voice.finish((all, heard) => {
                // The connection went after the answer was known but before all of it was sent.
                const rest =
                  all && !whole && full.startsWith(spoken) ? full.slice(spoken.length).trim() : "";
                const missed = !all && full && left && !phoneRef.current;
                if (current() && answer && (rest || missed)) {
                  store(heard, rest || full);
                  missedRef.current = said;
                } else onComplete?.(all, heard);
              });
            },
          };
        },
        onReply: (reply) => {
          if (activeCallRef.current !== call) return;
          answer = reply;
          if (reply.ignored) setVoiceNote("ignored");
          sayAgain = lostAsEcho(reply, timing);
          void applyReplyRef.current(conversationReply(reply), { streamed: true });
        },
        onSaid: (text, reply) => {
          if (activeCallRef.current !== call) return;
          line = reply
            ? appendReply(conversationReply(reply), cut || whole ? text : writtenReply(reply))
            : appendLine("Director", text, { notice: !cut });
          if (reply || cut) return;
          lastFailedTurnRef.current = { text: asked, sent: sent && { ...sent, again: true } };
          setError("Director couldn't answer that turn.");
        },
        onHeard: (text) => {
          // After a failed voice the rest is read on screen, so it stays there.
          if (line && cut) amendLine(line, text);
        },
      });
      const ask = async (
        text: string,
        unheard: boolean,
        turnTiming?: DirectorTiming,
        button?: ConfirmButton,
        named?: SentTurn,
      ) => {
        asked = text;
        sent = named;
        timing = turnTiming;
        readBackRef.current = false;
        mayAct =
          button !== undefined ||
          unheard ||
          latestReply.current?.pending === true ||
          directedConfirmation.test(text.trim());
        await director.ask(
          unheard ? "repeat that" : button ? "Director, confirm" : text,
          timing?.speech(),
          () => {
            readBackRef.current = true;
          },
          { tapped: button?.token, unheard, turnId: named?.turnId },
        );
        if (activeCallRef.current === call && !cut) sendingRef.current = null;
      };
      const cancel = () => {
        if (!answer) calledOffRef.current = true;
        director.cancel();
      };
      return { ask, cancel };
    },
    [
      afterSpeech,
      amendLine,
      appendLine,
      appendReply,
      directorStreamCommand,
      holdPlayback,
      lostAsEcho,
      openPlayback,
      orLeft,
      retainPlayer,
      sayNotice,
      setPhase,
      showReconnecting,
      withAudio,
    ],
  );

  const sendDirectorTurn = useCallback(
    async (
      text: string,
      displayUserText?: string,
      timing?: DirectorTiming,
      button?: ConfirmButton,
      spoken = false,
      /** The turn that is tried again. */
      failed?: SentTurn,
    ) => {
      const call = activeCallRef.current;
      if (!call || !sessionConnectedRef.current) return;

      if (sendingRef.current === call) {
        if (call.workThreadId)
          appendLine("Director", "I’m still sending the last request. Please repeat that.");
        return;
      }
      sendingRef.current = call;
      const now = Date.now();
      quietRef.current = { since: now, closed: quietRef.current.closed === null ? null : now };
      dropMissed();
      stopPlayback();
      safeDeleteFile(await stopRecordingRaw());
      if (activeCallRef.current !== call) return;
      setError(null);
      const failedBefore = lastFailedTurnRef.current !== null || calledOffRef.current;
      lastFailedTurnRef.current = null;
      calledOffRef.current = false;
      const line = displayUserText ? appendLine("You", displayUserText) : undefined;
      spokenLineRef.current = spoken ? line : undefined;
      setCallStep(null);
      setCanCancel(false);
      setPhase("thinking");

      if (call.workThreadId) {
        const current = latestWork.current;
        const action =
          call.userId === userId &&
          current &&
          current.target.environmentId === call.environmentId &&
          current.target.threadId === call.workThreadId
            ? planSessionWork(current, text, "voice:" + call.callId + ":" + Crypto.randomUUID())
            : null;
        let response: string | null = null;
        if (!action) response = "The session is still connecting. Try again in a moment.";
        else if (action.type === "reply") response = action.message;
        else if (action.type === "open") {
          const opened = await openScreen({
            kind: action.preview ? "open_visual" : "open_thread",
            threadId: call.workThreadId,
            label: action.preview ? "Show Preview" : "Open Session",
          });
          if (opened === "later") response = LATER_ON_SCREEN;
        } else {
          setCallStep(action.type === "stop" ? "stop" : "send");
          const result =
            action.type === "stop"
              ? await interruptWork(action.request)
              : await dispatchWork(action.request);
          response = workReceipt(action.type, result._tag === "Success");
        }
        if (activeCallRef.current !== call) return;
        sendingRef.current = null;
        if (response) appendLine("Director", response, { notice: action?.type === "send" });
        if (response && action?.type !== "send") await speakText(response);
        else if (handsFreeRef.current) await startListeningRef.current();
        else setPhase("idle");
        return;
      }
      const previous = latestReply.current;
      const utterance = directorUtterance(text, previous, greetingRef.current);
      const card = requestedCard(text, previous);
      greetingRef.current = false;
      // A confirmation needs the question read out to its end, and the button all of it on screen.
      // After a turn that failed, the server may hold a question that never got here.
      const unheard = button
        ? button.token === undefined
        : directedConfirmation.test(utterance.trim()) &&
          (previous?.pending === true || failedBefore) &&
          !readBackRef.current;
      if (button?.token || (previous?.pending && !unheard && directedConfirmation.test(utterance)))
        setCallStep("confirm");
      const sent = canResendRef.current.get(call.environmentId)
        ? (failed ?? { turnId: Crypto.randomUUID(), firstSentAt: Date.now(), again: false })
        : undefined;
      if (call.conversational && !card) {
        talkRef.current ??= createConversation(call);
        setCanCancel(true);
        await talkRef.current.ask(utterance, unheard, timing, button, sent);
        return;
      }
      const brief = decisionBrief(text, previous, liveBoard.current);
      if (brief) {
        sendingRef.current = null;
        await applyDirectorReply(brief, timing ? { timing } : undefined);
        return;
      }
      if (card) {
        const opened = await openScreen(card);
        if (activeCallRef.current !== call) return;
        sendingRef.current = null;
        if (opened === "later") await sayNotice(LATER_ON_SCREEN);
        else if (handsFreeRef.current && (opened || phoneRef.current))
          await startListeningRef.current();
        else setPhase("idle");
        return;
      }
      readBackRef.current = false;
      const send = async (retriedAfterMs?: number) => {
        const result = await directorCommand({
          environmentId: call.environmentId,
          input: {
            callId: call.callId,
            action: "utterance",
            text: unheard ? "repeat that" : button ? "Director, confirm" : utterance,
            ...deviceTimeZone(),
            ...(button?.token ? { tapped: button.token } : {}),
            ...(sent ? { turnId: sent.turnId, ...againAfter(sent, retriedAfterMs) } : {}),
          },
        });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
        return result.value;
      };
      let reply: VoiceDirectorReply;
      try {
        reply = await (sent
          ? keepTrying(({ againAfterMs }) => send(againAfterMs), {
              signal: callOverRef.current.signal,
              refused: refusedForGood,
              onWaiting: (waiting) => showReconnecting(call, waiting),
            })
          : send());
      } catch (failure) {
        if (activeCallRef.current !== call) return;
        sendingRef.current = null;
        lastFailedTurnRef.current = { text: utterance, sent: sent && { ...sent, again: true } };
        setError(formatFailure(failure, "Director couldn't answer that turn."));
        if (phoneRef.current) await sayNotice("I couldn't answer that. Could you say it again?");
        else setPhase("idle");
        return;
      }

      if (activeCallRef.current !== call) return;
      sessionConnectedRef.current = true;
      sendingRef.current = null;
      await applyDirectorReply(conversationReply(reply), timing ? { timing } : undefined);
    },
    [
      appendLine,
      applyDirectorReply,
      directorCommand,
      dispatchWork,
      interruptWork,
      setPhase,
      showReconnecting,
      speakText,
      sayNotice,
      createConversation,
      dropMissed,
      setCanCancel,
      userId,
      openScreen,
      stopPlayback,
      stopRecordingRaw,
    ],
  );

  const finishRecordingAndTranscribe = useCallback(async () => {
    if (finishingRef.current) return;
    const call = activeCallRef.current;
    const turn = recordingRef.current;
    if (!call || !turn) return;

    finishingRef.current = turn;
    const current = () => activeCallRef.current === call && finishingRef.current === turn;
    holdToTalkRef.current = false;
    setIsHoldingToTalk(false);
    triggerHaptic("light");

    setPhase("transcribing");
    const stream = recordingStreamRef.current;
    const silenced = silencedTurnRef.current === turn;
    silencedTurnRef.current = null;
    const timing =
      lastVoiceRef.current !== null && !call.workThreadId
        ? measureDirectorTurn(
            lastVoiceRef.current,
            stream?.interrupted ? "interruption" : stream ? "stream" : "clip",
            turn.startedAt(),
            (firstAudioMs) => reportSound(call, "reply", firstAudioMs),
            stream?.overReply,
          )
        : undefined;
    const pendingApproval = latestReply.current?.pending === true;
    // The end-of-turn check has already transcribed a turn that nothing was added to, so there is
    // no need to wait for the phone's own words as well.
    const heardByServer = () => {
      const text = pendingApproval ? "" : (turnEndRef.current?.text(lastVoiceRef.current) ?? "");
      return !isBlankTranscript(text) && stream?.accepts(text) === true ? text : "";
    };
    const early = heardByServer();
    // A few quiet words can follow the pause it heard. With one voice enrolled, words the phone has
    // and the server doesn't are likelier somebody else's.
    const known =
      early !== "" &&
      (voiceLocked.current ||
        spokenWords(stream?.partial ?? "") - spokenWords(early) < MORE_WAS_SAID);
    let liveText = known ? early : "";
    /** All that the phone wrote down, also what is no turn. */
    let raw = "";
    const recordedUri = await stopRecordingRaw(known ? "heard" : "transcribe", (text, all) => {
      liveText = text;
      raw = all;
    });
    // The phone writes down everyone in the room, so with one voice enrolled its words count only
    // when the server cannot answer. A turn with a stranger's words beats a lost one.
    const oneVoice = voiceLocked.current;
    const phoneWords = oneVoice && !pendingApproval ? liveText : "";
    if (oneVoice && recordedUri) liveText = "";
    // The server's answer may have come while the phone was still writing.
    if (isBlankTranscript(liveText)) liveText = heardByServer();
    const useLive = !pendingApproval && !isBlankTranscript(liveText);
    if ((!recordedUri && !useLive && !stream?.interrupted) || !current()) {
      turn.cancel();
      safeDeleteFile(recordedUri);
      if (current()) {
        finishingRef.current = null;
        if (phoneRef.current?.listening)
          await sayNotice("I couldn't catch that. Could you repeat it?");
        else {
          if (!phoneRef.current) setError("Recording stopped. Tap the mic to try again.");
          setPhase("idle");
        }
      }
      return;
    }

    let transcript = "";
    let transcribeFailure: string | null = null;
    let timedOut = false;
    try {
      if (useLive) transcript = liveText;
      else if (recordedUri)
        transcript = await transcribeDirectorSpeech({
          signal: turn.signal,
          serverFirst: pendingApproval || oneVoice,
          server: async (signal, onDropped) => {
            const audioBase64 = await new File(recordedUri).base64();
            if (!audioBase64 || signal.aborted || !current()) return "";
            const send = async (now: AbortSignal) => {
              const transcribed = await localTranscribeCommand({
                environmentId: call.environmentId,
                input: {
                  audioBase64,
                  callId: call.callId,
                  signal: now,
                  mimeType: stream ? "audio/wav" : "audio/m4a",
                },
              });
              if (transcribed._tag === "Failure") throw squashAtomCommandFailure(transcribed);
              return transcribed.value.text.trim();
            };
            try {
              if (!canResendRef.current.get(call.environmentId)) return await send(signal);
              return await keepTrying((now) => send(now.signal), {
                signal,
                refused: refusedForGood,
                onWaiting: (waiting) => {
                  if (waiting) onDropped();
                  showReconnecting(call, waiting);
                },
              });
            } catch (failure) {
              throw new Error(
                formatFailure(failure, "Voice transcription timed out. Tap the mic to try again."),
                { cause: failure },
              );
            }
          },
          device: async (signal) => {
            if (activeCallRef.current !== call) return null;
            // The phone cannot tell who said "yes", so it never hears an approval by itself.
            if (oneVoice && pendingApproval) return null;
            if (!isBlankTranscript(phoneWords)) return phoneWords;
            const prepared = await turn.prepare();
            if (!prepared || !current() || signal.aborted) return null;
            return prepared.transcribe(recordedUri, { signal });
          },
        });
    } catch (err) {
      timedOut = err instanceof DirectorTranscriptionTimeout;
      // A server that hangs is a server that cannot answer.
      if (timedOut && !isBlankTranscript(phoneWords)) transcript = phoneWords;
      else
        transcribeFailure = formatFailure(
          err,
          "Couldn't transcribe that clip. Tap the mic to try again.",
        );
    } finally {
      turn.cancel();
      safeDeleteFile(recordedUri);
    }

    if (!current()) return;
    finishingRef.current = null;
    // A stop only silences. It is no turn, and what is said next does not go on from what it stopped.
    const stopped =
      (silenced || stream?.interrupted === true) &&
      (asksToStop(isBlankTranscript(transcript) ? raw : transcript) ||
        (isBlankTranscript(transcript) && turnEndRef.current?.stopped === true));
    // A request for quiet can be all there was, and be in no transcript of the turn.
    const onlyStop = stream?.heardStop === true && isBlankTranscript(transcript);
    if (stopped || onlyStop || stream?.toldToStop) talkRef.current?.cancel();
    if (stopped) {
      transcript = "";
      transcribeFailure = null;
    } else if (silenced) transcript = afterStop(transcript);
    // Words heard while the Director was talking may be its own, whoever transcribed them.
    let lost = false;
    if (stream && !stream.accepts(transcript)) {
      // With a recording the server has the last word on whether, and by whom, anything was said.
      lost =
        !stopped &&
        !silenced &&
        !stream.someoneElse &&
        lastVoiceRef.current !== null &&
        phoneRef.current?.audible !== false &&
        !isBlankTranscript(recordedUri ? transcript : transcript || raw) &&
        stream.fromSomeone(transcript || raw) &&
        sayAgainRef.current.dropped(lastVoiceRef.current - stream.voiceFrom);
      transcript = "";
    }
    if (
      phoneRef.current &&
      (transcribeFailure || isBlankTranscript(transcript)) &&
      quietTooLong()
    ) {
      await sayGoodbyeRef.current(QUIET_GOODBYE);
      return;
    }
    if (transcribeFailure && phoneRef.current) {
      await sayNotice("I couldn't catch that. Could you repeat it?");
      return;
    }
    if (transcribeFailure) {
      if (
        timedOut &&
        !pendingApproval &&
        handsFreeRef.current &&
        consecutiveEmptyTurnsRef.current === 0
      ) {
        // Ask for fresh audio once. Never resubmit a clip or infer a confirmation.
        consecutiveEmptyTurnsRef.current++;
        appendLine("Director", "I couldn't catch that. Could you repeat it?", { notice: true });
        await startListeningRef.current();
        return;
      }
      setError(transcribeFailure);
      setPhase("idle");
      return;
    }
    if (lost) {
      await sayNotice(SAY_AGAIN);
      return;
    }
    if (isBlankTranscript(transcript)) {
      if (
        handsFreeRef.current &&
        (phoneRef.current || consecutiveEmptyTurnsRef.current < HANDS_FREE_MAX_EMPTY_TURNS)
      ) {
        consecutiveEmptyTurnsRef.current += 1;
        const generation = audioGenerationRef.current;
        await delayMs(EMPTY_TRANSCRIPT_RESUME_DELAY_MS);
        if (activeCallRef.current !== call || audioGenerationRef.current !== generation) return;
        if (handsFreeRef.current) {
          await startListeningRef.current();
          return;
        }
      }
      setPhase("idle");
      return;
    }

    idleRecycleCountRef.current = 0;
    consecutiveEmptyTurnsRef.current = 0;
    timing?.recognized(useLive);
    await sendDirectorTurn(transcript, transcript, timing, undefined, true);
  }, [
    appendLine,
    localTranscribeCommand,
    quietTooLong,
    reportSound,
    sayNotice,
    sendDirectorTurn,
    setPhase,
    showReconnecting,
    stopRecordingRaw,
  ]);

  /** A phone call has nobody to tap Try Again, so a microphone that did not open is tried again. */
  const relisten = useCallback(
    (call: ActiveCallRefState, generation: number) => {
      setPhase("idle");
      if (relistensRef.current >= PHONE_MAX_RELISTENS) {
        void sayGoodbyeRef.current("I can't hear you, so I'll hang up. Please call me again.");
        return;
      }
      relistensRef.current += 1;
      setTimeout(() => {
        if (activeCallRef.current !== call || audioGenerationRef.current !== generation) return;
        if (handsFreeRef.current && phaseRef.current === "idle") void startListeningRef.current();
      }, PHONE_RELISTEN_MS);
    },
    [setPhase],
  );

  const startListening = useCallback(
    async (automatic = false, interruption?: DirectorStream) => {
      const call = activeCallRef.current;
      const phone = phoneRef.current;
      if (phone && !phone.listening) {
        await interruption?.cancel();
        // Muted, or another call has the audio. Listening starts again when that ends.
        if (!sendingRef.current && !finishingRef.current) {
          stopPlayback();
          setPhase("idle");
        }
        return;
      }
      if (
        !call ||
        !sessionConnectedRef.current ||
        (!phone && inBackground()) ||
        recordingRef.current ||
        startingRef.current !== null ||
        finishingRef.current ||
        sendingRef.current === call
      ) {
        await interruption?.cancel();
        return;
      }

      stopPlayback();
      const generation = audioGenerationRef.current;
      startingRef.current = generation;
      automaticStartRef.current = automatic;
      const current = () => activeCallRef.current === call && startingRef.current === generation;
      setError(null);
      setSilenceProgress(0);

      try {
        // Monitoring starts only with an existing grant. Do not wait on a
        // permission round-trip before silencing the speaker.
        const perm =
          interruption || phone ? { granted: true } : await requestRecordingPermissionsAsync();
        if (!current()) return;
        if (!perm.granted) throw new Error("Microphone permission is needed for live voice calls.");

        const turn = await withAudio(async () => {
          if (!current()) {
            await interruption?.cancel();
            return;
          }
          if (!phone) ownsAudioRef.current = true;
          if (
            phone ||
            (!latestReply.current?.pending && !call.workThreadId && !disableStreamingRef.current)
          ) {
            const controller = new AbortController();
            startingSpeech.current = controller;
            const stream =
              interruption ??
              (await openDirectorStream(
                undefined,
                controller.signal,
                phone ? () => phone.listening : undefined,
              ).catch(() => null));
            startingSpeech.current = null;
            if (stream) {
              if (current() && (!interruption || (await stream.promote())) && current()) {
                recordingStreamRef.current = stream;
                const recording = createDirectorSpeechTurn(() => null);
                recordingRef.current = recording;
                return recording;
              }
              await stream.cancel();
              if (!current()) return;
            }
          } else await interruption?.cancel();
          if (!current()) return;
          if (phone) {
            relisten(call, generation);
            return;
          }
          if (inBackground()) {
            setPhase("idle");
            return;
          }
          await setAudioModeAsync({
            allowsRecording: true,
            playsInSilentMode: true,
            shouldPlayInBackground: false,
            interruptionMode: "doNotMix",
          });
          if (!current()) return;
          await setIsAudioActiveAsync(true);
          if (!current()) return;
          await recorder.prepareToRecordAsync(RECORDING_OPTIONS);
          try {
            if (!current()) return;
            recorder.record();
            const recording = createDirectorSpeechTurn(getLocalVoiceTranscriber);
            recordingRef.current = recording;
            return recording;
          } finally {
            if (!recordingRef.current) {
              await recorder.stop().catch(() => {});
              safeDeleteFile(recorder.uri);
            }
          }
        });
        if (!turn || !current()) return;
        silencedTurnRef.current = interruption?.silenced ? turn : null;
        setPhase("listening");
        if (!interruption) triggerHaptic("light");

        const stream = recordingStreamRef.current;
        const startedAt = Date.now();
        let lastDuration = 0;
        let advancedAt = startedAt;
        voiceInProgress.current = Boolean(stream?.interrupted);
        lastVoiceRef.current = stream?.interrupted ? stream.lastVoice : null;
        if (stream?.interrupted) turn.noteSpeech(stream.lastVoice, false);
        const pending = latestReply.current?.pending === true;
        const turnEnd =
          phone && stream && call.conversational && (!pending || voiceLocked.current)
            ? createTurnEnd({
                // An interruption began before the microphone took over from the speaker.
                startedAt: stream.interrupted
                  ? Math.min(startedAt, stream.voiceFrom || startedAt)
                  : startedAt,
                snapshot: stream.snapshot,
                locked: () => voiceLocked.current,
                ...(pending ? { leastSilenceMs: APPROVAL_SILENCE_MS } : {}),
                ask: async (audio) => {
                  const answer = await turnEndCommand({
                    environmentId: call.environmentId,
                    input: { ...audio, callId: call.callId, signal: turn.signal },
                  });
                  return answer._tag === "Success" ? answer.value : null;
                },
              })
            : null;
        turnEndRef.current = turnEnd;

        clearVadTimer();
        vadTimerRef.current = setInterval(() => {
          if (recordingRef.current !== turn || activeCallRef.current !== call) return;
          const now = Date.now();
          let status;
          let sampleAt = now;
          if (stream) {
            const sample = stream.sample;
            if (!sample && !stream.failed && now - startedAt < VAD_STALL_MS) return;
            if (sample && !stream.failed) {
              if (sample.at <= lastDuration && now - sample.at < VAD_STALL_MS) return;
              sampleAt = sample.at;
              lastDuration = sample.at;
              advancedAt = sample.at;
              status = { isRecording: true, metering: sample.db, mediaServicesDidReset: false };
            } else if (!phone) disableStreamingRef.current = true;
          } else
            try {
              status = recorder.getStatus();
              // Expo's iOS durationMillis follows the device clock even if the
              // underlying AVAudioRecorder stopped advancing.
              const duration =
                Platform.OS === "ios" ? recorder.currentTime * 1000 : status.durationMillis;
              if (status.isRecording && duration > lastDuration) {
                advancedAt = now;
                lastDuration = duration;
              }
            } catch {
              status = undefined;
            }
          if (!status || status.mediaServicesDidReset || now - advancedAt >= VAD_STALL_MS) {
            if (stream && !phone) disableStreamingRef.current = true;
            const lost = voiceInProgress.current;
            const restart =
              handsFreeRef.current &&
              !holdToTalkRef.current &&
              !voiceInProgress.current &&
              idleRecycleCountRef.current === 0;
            holdToTalkRef.current = false;
            setIsHoldingToTalk(false);
            void stopRecordingRaw().then((uri) => {
              safeDeleteFile(uri);
              if (activeCallRef.current !== call || audioGenerationRef.current !== generation)
                return;
              if (phone) {
                if (lost && phone.listening)
                  void sayNotice("I couldn't catch that. Could you repeat it?");
                else relisten(call, generation);
              } else if (restart && handsFreeRef.current && !inBackground()) {
                idleRecycleCountRef.current++;
                void startListeningRef.current();
              } else {
                setError("Recording stopped. Tap the mic to try again.");
                setPhase("idle");
              }
            });
            return;
          }
          const partial = stream?.partial.trim();
          if (partial && stream?.accepts(partial)) setLiveWords(partial);
          if (!status.isRecording || advancedAt !== sampleAt) return;
          const db = status.metering;
          if (typeof db === "number" && Number.isFinite(db)) {
            setAudioLevel(normalizeVoiceInputDecibels(db));
            if (db >= VAD_SPEECH_THRESHOLD_DB) {
              voiceInProgress.current = true;
              relistensRef.current = 0;
              lastVoiceRef.current = sampleAt;
              turn.noteSpeech(sampleAt, latestReply.current?.pending === true);
              setSilenceProgress(0);
            }
          }
          if (now - startedAt >= VAD_MAX_TURN_MS) {
            void finishRecordingAndTranscribe();
            return;
          }
          if (holdToTalkRef.current) {
            setSilenceProgress(0);
            return;
          }
          if (handsFreeRef.current) {
            turnEnd?.check(now, lastVoiceRef.current);
            if (turnEnd?.over) {
              void finishRecordingAndTranscribe();
              return;
            }
            const progress = turn.silenceProgress(
              now,
              Boolean(call.workThreadId),
              stream?.quickQuestion,
              call.conversational ? stream?.partial : undefined,
              turnEnd?.pauseMs(lastVoiceRef.current),
            );
            if (progress !== null) {
              setSilenceProgress(progress);
              if (progress >= 1) {
                void finishRecordingAndTranscribe();
              }
            } else if (now - startedAt >= VAD_INITIAL_TIMEOUT_MS) {
              void stopRecordingRaw().then((uri) => {
                safeDeleteFile(uri);
                if (activeCallRef.current !== call || audioGenerationRef.current !== generation)
                  return;
                relistensRef.current = 0;
                if (phone && quietTooLong()) void sayGoodbyeRef.current(QUIET_GOODBYE);
                else if (
                  handsFreeRef.current &&
                  (phone || idleRecycleCountRef.current < HANDS_FREE_MAX_IDLE_CYCLES)
                ) {
                  idleRecycleCountRef.current += 1;
                  const update = quietUpdate.current;
                  if (update) void speakText(update, { notice: true });
                  else void startListeningRef.current();
                } else {
                  idleRecycleCountRef.current = 0;
                  setPhase("idle");
                }
              });
            }
          }
        }, VAD_POLL_INTERVAL_MS);
      } catch (err) {
        if (!current()) return;
        void stopRecordingRaw().then(safeDeleteFile);
        holdToTalkRef.current = false;
        setIsHoldingToTalk(false);
        if (phone) {
          relisten(call, generation);
          return;
        }
        setError(err instanceof Error ? err.message : "Could not start the microphone.");
        setPhase("idle");
      } finally {
        if (current()) startingRef.current = null;
      }
    },
    [
      withAudio,
      clearVadTimer,
      finishRecordingAndTranscribe,
      quietTooLong,
      recorder,
      setPhase,
      relisten,
      sayNotice,
      speakText,
      stopPlayback,
      stopRecordingRaw,
      setAudioLevel,
      setSilenceProgress,
      turnEndCommand,
    ],
  );

  useEffect(() => {
    startListeningRef.current = (interruption) => startListening(true, interruption);
  }, [startListening]);

  const hangUp = useCallback(async () => {
    const call = activeCallRef.current;
    activeCallRef.current = null;
    callOverRef.current.abort();
    callOverRef.current = new AbortController();
    setReconnecting(false);
    // First of all: this is what stops the microphone of a phone call.
    closePhone();
    laterOnScreen.current = null;
    setWorkCall(null);
    latestWork.current = null;
    workObserver.current = null;
    voiceInProgress.current = false;
    holdToTalkRef.current = false;
    setIsHoldingToTalk(false);
    minimizedAtRef.current = null;

    dropMissed();
    stopPlayback();
    const stopped = stopRecordingRaw().then(safeDeleteFile);
    const released = call ? releaseAudio() : undefined;
    if (call) void deactivateKeepAwake(KEEP_AWAKE_TAG + call.callId).catch(() => {});

    if (
      call &&
      (linesRef.current.some((line) => line.who === "You") ||
        executedActionLabelsRef.current.length)
    ) {
      const details = recapDetails(linesRef.current, latestReply.current);
      const directorLines = linesRef.current.filter(
        (entry) => entry.who === "Director" && !entry.notice,
      );
      const lastDirectorLine = directorLines[directorLines.length - 1]?.text ?? "";
      setLastRecap({
        userId: call.userId,
        environmentId: call.environmentId,
        label: call.label,
        endedAt: Date.now(),
        durationSec: Math.max(1, Math.round((Date.now() - call.startedAt) / 1000)),
        turnCount: linesRef.current.length,
        ...details,
        lastSummary: details.highlights.at(-1) ?? lastDirectorLine,
        actionsTaken: [...executedActionLabelsRef.current],
      });
    }

    setActive(false);
    setMinimizedState(false);
    setPhase("idle");
    setPending(false);
    setScreen(null);
    setTriage(null);
    sessionConnectedRef.current = false;
    lastFailedTurnRef.current = null;
    setAudioLevel(0);
    setSilenceProgress(0);
    setError(null);

    if (call && !call.workThreadId) {
      const transcript = linesRef.current
        .map((line) => `${line.who}: ${line.text}`)
        .join("\n")
        .slice(-19000);
      // Nobody waits for it. A server that was away for a moment must still hear that it is over,
      // or it would take the call for one that goes on.
      void keepTrying(
        async () => {
          const result = await directorCommand({
            environmentId: call.environmentId,
            input: { callId: call.callId, action: "end", transcript },
          });
          if (result._tag === "Failure") throw squashAtomCommandFailure(result);
        },
        { signal: new AbortController().signal, refused: refusedForGood },
      ).catch(() => {});
    }
    await Promise.all([stopped, released]);
  }, [
    closePhone,
    directorCommand,
    dropMissed,
    setPhase,
    releaseAudio,
    stopPlayback,
    stopRecordingRaw,
    setAudioLevel,
    setSilenceProgress,
  ]);

  useEffect(() => {
    sayGoodbyeRef.current = async (text) => {
      const call = activeCallRef.current;
      appendLine("Director", text, { notice: true });
      await speakText(text, { notice: true, resumeListeningAfter: false });
      if (call && activeCallRef.current === call && phaseRef.current === "idle") await hangUp();
    };
  }, [appendLine, hangUp, speakText]);

  // Ends a call that waits for a tap to talk, and one that was muted or put on hold and forgotten.
  useEffect(() => {
    if (!phoneCall) return;
    const timer = setInterval(() => {
      const { closed } = quietRef.current;
      if (closed !== null) {
        if (Date.now() - closed >= PHONE_CLOSED_MS) void hangUp();
      } else if (phaseRef.current === "idle" && quietTooLong())
        void sayGoodbyeRef.current(QUIET_GOODBYE);
    }, PHONE_CHECK_MS);
    return () => clearInterval(timer);
  }, [hangUp, phoneCall, quietTooLong]);

  const onPhoneChangeRef = useRef<(phone: PhoneCall, returned: boolean) => void>(() => {});
  useEffect(() => {
    onPhoneChangeRef.current = (phone, returned) => {
      setMuted(phone.muted);
      setOnHold(!phone.audible);
      const now = Date.now();
      const quiet = quietRef.current;
      if (!phone.listening) quiet.closed ??= now;
      else if (quiet.closed !== null) {
        quiet.since += now - quiet.closed;
        quiet.closed = null;
      }
      if (returned && missedRef.current && !missedRef.current.replayed) {
        void replayMissed("I'm back. ");
        return;
      }
      if (!phone.listening) {
        // What was being said is dropped. A reply goes on playing while muted, but not on hold.
        const silenced = phaseRef.current === "speaking" && !phone.audible;
        const capturing = recordingRef.current !== null || startingRef.current !== null;
        if (silenced) holdPlayback();
        else closeMonitor();
        if (capturing) void stopRecordingRaw().then(safeDeleteFile);
        if (silenced || capturing) setPhase("idle");
        return;
      }
      if (phaseRef.current === "speaking" && !monitoringRef.current) void reopenMonitor.current?.();
      if (
        phaseRef.current !== "idle" ||
        !sessionConnectedRef.current ||
        sendingRef.current ||
        finishingRef.current ||
        !handsFreeRef.current
      )
        return;
      if (returned) void speakText("I'm back.", { notice: true });
      else void startListeningRef.current();
    };
  }, [closeMonitor, holdPlayback, replayMissed, setPhase, speakText, stopRecordingRaw]);

  /** False when the call must not go on: it was hung up, or iOS has another call. */
  const connectPhone = useCallback(
    async (call: ActiveCallRefState) => {
      if (!call.phone || phoneRef.current) return true;
      const permission = await requestRecordingPermissionsAsync().catch(() => null);
      if (activeCallRef.current !== call) return false;
      if (!permission?.granted) {
        if (!call.ring) return true;
        await hangUp();
        return false;
      }
      let audible = true;
      const starting = new AbortController();
      startingPhone.current = starting;
      const opened = await withAudio(() =>
        openPhoneCall({
          id: call.ring?.id ?? Crypto.randomUUID(),
          signal: starting.signal,
          onChange: () => {
            const phone = phoneRef.current;
            if (!phone) return;
            const returned = phone.audible && !audible;
            audible = phone.audible;
            onPhoneChangeRef.current(phone, returned);
          },
          onEnded: () => {
            if (activeCallRef.current === call) void hangUp();
          },
        }),
      );
      if ("id" in opened) {
        if (activeCallRef.current !== call) {
          opened.end();
          return false;
        }
        phoneRef.current = opened;
        setPhoneCall(true);
        setMuted(opened.muted);
        setOnHold(!opened.audible);
        disableStreamingRef.current = false;
        quietRef.current = { since: Date.now(), closed: opened.listening ? null : Date.now() };
        relistensRef.current = 0;
        // An app update must not restart the app under a call that goes on in the background.
        endPhoneHandoff.current = beginForegroundHandoff();
        // The screen may turn off, which also keeps a pocket from pressing anything.
        void deactivateKeepAwake(KEEP_AWAKE_TAG + call.callId).catch(() => {});
        return true;
      }
      if (activeCallRef.current !== call) return false;
      if (call.ring) {
        // It was answered on the phone, perhaps a locked one. It never becomes a call in the app.
        await hangUp();
        return false;
      }
      switch (opened.refused) {
        case "phone":
        case "app":
        case "reset":
        case "closed":
          await hangUp();
          return false;
        case "busy":
          setError("Finish your phone call first, then tap Try Again.");
          setPhase("idle");
          return false;
        default:
          appendLine("Director", "This call works only while the app stays open.", {
            notice: true,
          });
          return true;
      }
    },
    [appendLine, hangUp, setPhase, withAudio],
  );

  const endWorkCall = useEffectEvent((call: ActiveCallRefState) => {
    if (activeCallRef.current === call) void hangUp();
  });
  useEffect(() => {
    if (workCall && workCall.userId !== userId) endWorkCall(workCall);
  }, [workCall, userId]);

  const openDirectorSession = useCallback(
    async (callState: ActiveCallRefState, initialPrompt?: string) => {
      setError(null);
      setPhase("connecting");

      let lastFailure = "Could not reach the Director.";
      for (let attempt = 0; attempt < CONNECT_RETRY_ATTEMPTS; attempt += 1) {
        if (activeCallRef.current !== callState) return;
        const said: string[] = [];
        let worded: VoiceDirectorReply | undefined;
        const turn = {
          callId: callState.callId,
          action: "start",
          localSpeech: true,
          ...(callState.topicId === undefined ? {} : { topicId: callState.topicId }),
        } as const;
        const opened = callState.conversational
          ? await directorStreamCommand({
              environmentId: callState.environmentId,
              input: {
                turn,
                signal: new AbortController().signal,
                onEvent: (event) => {
                  if (event.type === "sentence" && !event.filler) said.push(event.text);
                  if (event.type === "reply") worded = event.reply;
                },
              },
            })
          : await directorCommand({ environmentId: callState.environmentId, input: turn });
        if (activeCallRef.current !== callState) return;

        const startReply = opened._tag === "Success" ? (opened.value ?? worded) : undefined;
        if (startReply) {
          sessionConnectedRef.current = true;
          lastFailedTurnRef.current = null;
          callState.ring?.onConnected();
          if (initialPrompt && initialPrompt.trim().length > 0) {
            // Hydrate agenda/directorName quietly and immediately jump into the requested prompt!
            if (startReply.directorName) setDirectorName(startReply.directorName);
            if (startReply.agenda) setAgenda(startReply.agenda);
            await sendDirectorTurn(initialPrompt.trim(), initialPrompt.trim());
            return;
          }
          greetingRef.current = true;
          const offered = greetCaller(startReply, identity?.name);
          const greeting =
            callState.conversational && offered !== startReply
              ? {
                  ...offered,
                  speech: personalizeOpening(
                    said.join(" ") || startReply.speech,
                    startReply.directorName ?? "Director",
                    identity?.name,
                  ),
                }
              : offered;
          await applyDirectorReply(
            !greeting.speech.trim() && !greeting.pending && !greeting.screen
              ? { ...greeting, speech: "Hey there, how can I help you today?" }
              : greeting,
            {
              skipAutoOpen: true,
              timing: {
                replied: () => {},
                playing: () => reportSound(callState, "greeting", Date.now() - callState.startedAt),
              },
            },
          );
          return;
        }

        if (opened._tag === "Success") break;
        lastFailure = formatFailure(
          squashAtomCommandFailure(opened),
          "Could not reach the Director.",
        );
        if (!isConnectionNotReadyMessage(lastFailure) || attempt + 1 >= CONNECT_RETRY_ATTEMPTS) {
          break;
        }
        await delayMs(CONNECT_RETRY_DELAY_MS);
      }

      if (activeCallRef.current !== callState) return;
      if (phoneRef.current) {
        await speakText("I can't reach the Director right now. Please try again in a moment.", {
          notice: true,
          resumeListeningAfter: false,
        });
        if (activeCallRef.current !== callState) return;
        closePhone();
      }
      setError(lastFailure);
      setPhase("idle");
    },
    [
      applyDirectorReply,
      closePhone,
      directorCommand,
      directorStreamCommand,
      identity?.name,
      reportSound,
      sendDirectorTurn,
      setPhase,
      speakText,
    ],
  );

  const connectCall = useCallback(
    async (call: ActiveCallRefState, initialPrompt?: string) => {
      setError(null);
      setPhase("connecting");
      if (!(await connectPhone(call))) return;
      if (!call.workThreadId) {
        await openDirectorSession(call, initialPrompt);
        return;
      }
      setDirectorName("Director");
      sessionConnectedRef.current = true;
      setSuggestions([]);
      const greeting = "Hey, I'm here. What would you like to work on?";
      appendLine("Director", greeting);
      await speakText(greeting);
    },
    [appendLine, connectPhone, openDirectorSession, setPhase, speakText],
  );

  const startCall = useCallback(
    async (target: MobileDirectorStartCallTarget) => {
      if (activeCallRef.current) {
        if (
          !target.ring &&
          activeCallRef.current.environmentId === target.environmentId &&
          activeCallRef.current.workThreadId === target.workThreadId
        ) {
          setMinimized(false);
          if (target.initialPrompt?.trim()) {
            await sendDirectorTurn(target.initialPrompt.trim(), target.initialPrompt.trim());
          }
          return;
        }
        const ending = hangUp();
        const generation = audioGenerationRef.current;
        await ending;
        if (activeCallRef.current || audioGenerationRef.current !== generation) return;
      }

      triggerHaptic("medium");
      const callId = Crypto.randomUUID();
      const callState: ActiveCallRefState = {
        deviceVoice: Platform.OS === "ios" ? createDirectorDeviceVoice() : null,
        callId,
        workThreadId: target.workThreadId,
        environmentId: target.environmentId,
        label: target.label,
        startedAt: Date.now(),
        userId,
        ...callSwitches(target.environmentId),
        ...(target.workThreadId ? { conversational: false, natural: false } : {}),
        topicId: target.topicId,
        ...(target.ring ? { ring: target.ring, phone: true } : {}),
      };
      activeCallRef.current = callState;
      void readVoiceLock(callState);
      talkRef.current = null;
      setCanCancel(false);
      calledOffRef.current = false;
      sayAgainRef.current = createSayAgain();
      setVoiceNote(null);
      disableStreamingRef.current = false;
      idleRecycleCountRef.current = 0;
      consecutiveEmptyTurnsRef.current = 0;
      setWorkCall(target.workThreadId ? callState : null);
      executedActionLabelsRef.current = [];
      sessionConnectedRef.current = false;
      lastFailedTurnRef.current = null;

      setActive(true);
      setMinimizedState(false);
      setDisplayModeState("ambient");
      setEnvironmentId(target.environmentId);
      setEnvironmentLabel(target.label);
      setError(null);
      setPending(false);
      setScreen(null);
      setTriage(null);
      linesRef.current = [];
      greetingRef.current = false;
      latestReply.current = null;
      holdsQuestionRef.current = createQuestionCheck();
      liveBoard.current = null;
      sendingRef.current = null;
      setLines([]);
      setAgenda([]);
      setActions([]);
      setSuggestions([]);
      setExecutedActionKeys([]);
      setPhase("connecting");

      const tag = KEEP_AWAKE_TAG + callId;
      void activateKeepAwakeAsync(tag)
        .then(() => {
          if (activeCallRef.current?.callId !== callId) return deactivateKeepAwake(tag);
        })
        .catch(() => {});

      await connectCall(callState, target.initialPrompt);
    },
    [
      connectCall,
      hangUp,
      sendDirectorTurn,
      setDisplayMode,
      setMinimized,
      setPhase,
      userId,
      callSwitches,
      readVoiceLock,
      setCanCancel,
    ],
  );

  const clearError = useCallback(() => {
    setError(null);
  }, []);

  const retryCall = useCallback(async () => {
    const existing = activeCallRef.current;
    const targetEnvId = existing?.environmentId ?? environmentId;
    const targetLabel = existing?.label ?? environmentLabel ?? "Director";
    if (!targetEnvId) return;

    stopPlayback();
    const danglingUri = await stopRecordingRaw();
    safeDeleteFile(danglingUri);
    if (activeCallRef.current !== existing) return;

    const failedTurn = lastFailedTurnRef.current;
    if (existing && sessionConnectedRef.current && failedTurn) {
      await sendDirectorTurn(
        failedTurn.text,
        undefined,
        undefined,
        undefined,
        false,
        failedTurn.sent,
      );
      return;
    }
    if (existing && sessionConnectedRef.current) {
      setError(null);
      await startListening();
      return;
    }

    const switches = callSwitches(targetEnvId);
    // Only a phone call can be refused before a session call has begun, and is tried again here.
    const workThreadId = switches.phone ? existing?.workThreadId : undefined;
    const nextState: ActiveCallRefState = {
      deviceVoice: Platform.OS === "ios" ? createDirectorDeviceVoice() : null,
      callId: existing?.callId ?? Crypto.randomUUID(),
      environmentId: targetEnvId,
      label: targetLabel,
      startedAt: existing?.startedAt ?? Date.now(),
      userId: existing ? existing.userId : userId,
      ...switches,
      ...(workThreadId ? { workThreadId, conversational: false, natural: false } : {}),
      topicId: existing?.topicId,
    };
    activeCallRef.current = nextState;
    void readVoiceLock(nextState);
    if (workThreadId) setWorkCall(nextState);
    talkRef.current = null;
    minimizedAtRef.current = null;
    setActive(true);
    setMinimizedState(false);
    await connectCall(nextState);
  }, [
    connectCall,
    environmentId,
    environmentLabel,
    userId,
    callSwitches,
    sendDirectorTurn,
    startListening,
    stopPlayback,
    stopRecordingRaw,
    readVoiceLock,
  ]);

  const toggleListening = useCallback(async () => {
    if (!activeCallRef.current) return;
    if (phoneRef.current?.muted) {
      phoneRef.current.setMuted(false);
      return;
    }
    if (recordingRef.current) {
      await finishRecordingAndTranscribe();
    } else {
      idleRecycleCountRef.current = 0;
      consecutiveEmptyTurnsRef.current = 0;
      await startListening();
    }
  }, [finishRecordingAndTranscribe, startListening]);

  const toggleMute = useCallback(() => {
    const phone = phoneRef.current;
    if (!phone) return;
    triggerHaptic("light");
    phone.setMuted(!phone.muted);
  }, []);

  const startHoldToTalk = useCallback(async () => {
    if (
      !activeCallRef.current ||
      !sessionConnectedRef.current ||
      sendingRef.current ||
      finishingRef.current ||
      phoneRef.current?.listening === false
    )
      return;
    holdToTalkRef.current = true;
    setIsHoldingToTalk(true);
    triggerHaptic("medium");
    if (!recordingRef.current) {
      await startListening();
    }
  }, [startListening]);

  const releaseHoldToTalk = useCallback(async () => {
    if (!holdToTalkRef.current) return;
    holdToTalkRef.current = false;
    setIsHoldingToTalk(false);
    if (recordingRef.current) {
      await finishRecordingAndTranscribe();
    } else if (startingRef.current !== null) {
      // A short hold can end while permission or native preparation is pending.
      startingRef.current = null;
      setPhase("idle");
    }
  }, [finishRecordingAndTranscribe, setPhase]);

  const interruptAndListen = useCallback(async () => {
    const call = activeCallRef.current;
    if (!call || !sessionConnectedRef.current) return;
    if (phaseRef.current === "thinking" && canCancelRef.current && talkRef.current) {
      // The sound goes first, so that the turn counts as cut off and not as one that failed: a
      // failed one is offered again. The server finishes a change it has begun, and tells of it
      // with the next answer.
      dropMissed();
      stopPlayback();
      talkRef.current.cancel();
      if (sendingRef.current === call) sendingRef.current = null;
      setCanCancel(false);
      setCallStep(null);
      setPhase("idle");
    } else if (sendingRef.current) return;
    // Retake an unsent utterance. Never supersede a confirmation or a screen handoff.
    if (finishingRef.current) {
      if (latestReply.current?.pending || latestReply.current?.screen) return;
      finishingRef.current.cancel();
      finishingRef.current = null;
    }
    idleRecycleCountRef.current = 0;
    consecutiveEmptyTurnsRef.current = 0;
    triggerHaptic("light");
    await startListening();
  }, [dropMissed, setCanCancel, setPhase, startListening, stopPlayback]);

  const sendText = useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      triggerHaptic("light");
      await sendDirectorTurn(trimmed, trimmed);
    },
    [sendDirectorTurn],
  );

  const confirmPending = useCallback(async () => {
    // The button answers what can be read, and nothing can be read on a locked phone.
    if (phoneRef.current && !inView()) return;
    triggerHaptic("success");
    // Pressing the button answers what is on screen, so the whole question has to be there.
    const asked = latestReply.current;
    // Anything the Director said since then stands between the question and the button.
    const latest = linesRef.current.findLast((line) => line.who === "Director");
    const readable =
      asked !== null && latest?.pending === true && latest.text === writtenReply(asked);
    await sendDirectorTurn("yes", "Yes, confirm", undefined, {
      token: readable ? asked.pendingToken : undefined,
    });
  }, [sendDirectorTurn]);

  const cancelPending = useCallback(async () => {
    triggerHaptic("light");
    await sendDirectorTurn("cancel", "Cancel");
  }, [sendDirectorTurn]);

  const dismissRecap = useCallback(() => {
    setLastRecap(null);
  }, []);

  useEffect(() => {
    return () => {
      const call = activeCallRef.current;
      activeCallRef.current = null;
      callOverRef.current.abort();
      callOverRef.current = new AbortController();
      startingPhone.current?.abort();
      phoneRef.current?.end();
      phoneRef.current = null;
      endPhoneHandoff.current?.();
      dropMissed();
      stopPlayback();
      void stopRecordingRaw().then(safeDeleteFile);
      if (call) {
        void releaseAudio();
        void deactivateKeepAwake(KEEP_AWAKE_TAG + call.callId).catch(() => {});
      }
    };
  }, [dropMissed, releaseAudio, stopPlayback, stopRecordingRaw]);

  const activity = useMemo(() => (work ? currentActivity(work) : null), [work]);
  const sessionStatus = work ? workStatus(work) : null;
  const value = useMemo<MobileDirectorCallContextValue>(
    () => ({
      active,
      workActivity: activity,
      callStep,
      canCancel,
      reconnecting,
      liveWords,
      workStatus: sessionStatus,
      minimized,
      phoneCall,
      muted,
      onHold,
      phase,
      displayMode,
      environmentId,
      environmentLabel,
      directorName,
      usingLocalVoice,
      voiceNote,
      handsFree,
      voiceId,
      speechSpeed,
      meter,
      isHoldingToTalk,
      error,
      pending,
      screen,
      lines,
      agenda,
      actions,
      suggestions,
      triage,
      executedActionKeys,
      lastRecap,
      startCall,
      retryCall,
      clearError,
      hangUp,
      setMinimized,
      setDisplayMode,
      setHandsFree,
      setVoiceId,
      setSpeechSpeed,
      previewVoice,
      toggleListening,
      toggleMute,
      startHoldToTalk,
      releaseHoldToTalk,
      stopSpeaking,
      interruptAndListen,
      sendText,
      confirmPending,
      cancelPending,
      dismissRecap,
      executeScreenAction,
    }),
    [
      actions,
      activity,
      callStep,
      canCancel,
      reconnecting,
      liveWords,
      sessionStatus,
      active,
      agenda,
      meter,
      cancelPending,
      clearError,
      confirmPending,
      directorName,
      dismissRecap,
      displayMode,
      environmentId,
      environmentLabel,
      error,
      executedActionKeys,
      executeScreenAction,
      handsFree,
      hangUp,
      stopSpeaking,
      interruptAndListen,
      isHoldingToTalk,
      lastRecap,
      lines,
      minimized,
      muted,
      onHold,
      pending,
      phase,
      phoneCall,
      previewVoice,
      releaseHoldToTalk,
      retryCall,
      screen,
      sendText,
      setDisplayMode,
      setHandsFree,
      setMinimized,
      setSpeechSpeed,
      setVoiceId,
      speechSpeed,
      startCall,
      startHoldToTalk,
      suggestions,
      toggleListening,
      toggleMute,
      triage,
      usingLocalVoice,
      voiceNote,
      voiceId,
    ],
  );

  return (
    <MobileDirectorCallContext.Provider value={value}>
      {active && environmentId && !workCall ? (
        <BoardNoticeWatcher
          key={environmentId}
          onBoard={onBoard}
          environmentId={environmentId}
          onNotice={handleBoardNotice}
        />
      ) : null}
      {children}
    </MobileDirectorCallContext.Provider>
  );
}

function BoardNoticeWatcher({
  onBoard,
  environmentId,
  onNotice,
}: {
  readonly environmentId: EnvironmentId;
  readonly onBoard: (board: DirectorBoard | null) => void;
  readonly onNotice: (summary: string) => void;
}) {
  const { board } = useDirectorBoard(environmentId);
  const observerRef = useRef<ReturnType<typeof createDirectorNoticeObserver> | null>(null);

  useEffect(() => {
    onBoard(board);
    if (!board) return;
    if (!observerRef.current) {
      observerRef.current = createDirectorNoticeObserver(board);
      return;
    }
    const notices = observerRef.current(board);
    if (notices.length > 0) {
      onNotice(notices.join(" "));
    }
  }, [board, onBoard, onNotice]);

  return null;
}
