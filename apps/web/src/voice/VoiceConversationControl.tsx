import { useAccountSession } from "../cloud/accountSessionContext";
import { openComputerLiveView } from "../components/computers/openComputerLiveView";
import { useWorkbenchPreferences } from "../components/workbench/workbenchPreferences";
import { openDecision } from "./directorWorkspace";
import { directedConfirmation } from "@t3tools/shared/spokenTurn";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { createDirectorReplies } from "./directorReplies";
import {
  createDirectorTalk,
  createQuestionCheck,
  createSayAgain,
  NOT_ANSWERED,
  personalizeOpening,
  SAY_AGAIN,
  type SpeechTiming,
  writtenReply,
  deviceTimeZone,
} from "@t3tools/client-runtime/voice-conversation/director-talk";
import { keepTrying } from "@t3tools/client-runtime/voice-conversation/keep-trying";
import { refusedForGood } from "@t3tools/client-runtime/voice-conversation/speech-failure";
import {
  createVoiceMeter,
  type VoiceMeter,
} from "@t3tools/client-runtime/voice-conversation/meter";
import { createElevenConnection } from "./elevenConnection";
import { createGeminiLiveConnection } from "./geminiLiveConnection";
import { createLocalVoiceConnection, type VoiceNote } from "./localConnection";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { Popover, PopoverTrigger, PopoverPopup } from "../components/ui/popover";
import { useServerConfigs, useThreadShell } from "../state/entities";
import { useWorkbenchStore } from "../components/workbench/workbenchStore";
import { readThreadPreviewState } from "../previewStateStore";
import { useRightPanelStore } from "../rightPanelStore";
import { useWorkbenchStartTurn } from "../components/workbench/useWorkbenchStartTurn";
import {
  currentActivity,
  planSessionWork,
  workReceipt,
  workStatus,
  type SessionWork,
  createVoiceWorkObserver,
} from "@t3tools/client-runtime/voice-conversation/work-updates";
import { createDirectorNoticeObserver } from "@t3tools/client-runtime/voice-conversation/director-notices";
import { serverEnvironment } from "../state/server";
import { useEnvironmentQuery } from "../state/query";
import { OPEN_VOICE_CONVERSATION, sameVoiceTarget, type VoiceTarget } from "./voiceActions";
import { randomUUID } from "../lib/utils";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProviderInstanceId,
  SHARED_BROWSER_AGENT_ID,
  ThreadId,
  type VoiceDirectorAgendaItem,
  type VoiceDirectorReply,
  type VoiceDirectorScreenAction,
  type VoiceDirectorTurn,
  type VoiceDirectorTriageState,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import {
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Ellipsis,
  ListChecks,
  Mic,
  MicOff,
  Monitor,
  Phone,
  PictureInPicture2,
  X,
} from "lucide-react";
import { announceVoiceKeyChanged, voiceCommands } from "./voiceKeyStatus";
import { createVoiceConversationProtocol } from "@t3tools/client-runtime/voice-conversation/protocol";
import { useAtomCommand } from "../state/use-atom-command";
import { threadEnvironment, useEnvironmentThread } from "../state/threads";
import { createLiveConnection, type VoiceConnectionState } from "./liveConnection";
import { useDirectorOverlay } from "./useDirectorOverlay";
import { useHostDeviceId } from "./useHostDeviceId";
import { setDirectorCallLive } from "./directorCallLive";
import {
  DEFAULT_DIRECTOR_SUGGESTIONS,
  formatCallDuration,
  loadDirectorVoicePrefs,
  saveDirectorVoicePrefs,
  type DirectorCallRecap,
  type DirectorVoicePrefs,
} from "./directorVoicePrefs";
import { canCall, needsProvider, readCallPieces, whyNoCall, type CallPieces } from "./callPieces";
import { callView, explainCallProblem } from "./callState";
import { DirectorCallSetup } from "./DirectorCallSetup";
import { DirectorCallGlow } from "./DirectorCallGlow";
import { DirectorMiniEqualizer, DirectorVoiceOrb, type DirectorOrbPhase } from "./DirectorVoiceOrb";
import { useEnvironmentConnectionPhase } from "./useEnvironmentConnectionPhase";
import { DirectorVoiceSettingsDrawer, type VoiceProviderId } from "./DirectorVoiceSettingsDrawer";
import "./voiceConversation.css";

function MeteredOrb({
  meter,
  phase,
  size,
}: {
  meter: VoiceMeter;
  phase: DirectorOrbPhase;
  size: "mini" | "hero";
}) {
  const silence = () => meter.getSnapshot().silenceProgress;
  const silenceProgress = useSyncExternalStore(meter.subscribe, silence, silence);
  return <DirectorVoiceOrb phase={phase} size={size} silenceProgress={silenceProgress} />;
}

const microphoneDenied = async () => {
  try {
    return (await navigator.permissions.query({ name: "microphone" })).state === "denied";
  } catch {
    // Some browsers cannot be asked. The general microphone wording still fits.
    return false;
  }
};

const commands = voiceCommands;
type Target = VoiceTarget;

interface ChatTurn {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly actions?: readonly VoiceDirectorScreenAction[] | undefined;
  readonly screenCard?: { readonly title: string; readonly detail: string } | null | undefined;
  /** The change this turn asks about, when its text is the whole question. */
  readonly pendingToken?: string | undefined;
  readonly timestamp: number;
}

function actionKey(action: VoiceDirectorScreenAction): string {
  return `${action.kind}:${action.itemId ?? action.threadId ?? action.url ?? action.label}`;
}

/**
 * Mounted in the shell so changing tabs never ends a call or changes its recipient. A thread call
 * sends each request to that agent's thread; a Director call answers board questions from the
 * board. Work Here pins both voice and text to an explicitly chosen session.
 */
export function VoiceConversationControl({ target }: { target: Target | null }) {
  const { identity } = useAccountSession();
  const [callTarget, setCallTarget] = useState<Target | null>(null);
  /** The Director agent's thread and name, learned when a Director call starts. */
  const [directorThread, setDirectorThread] = useState<{
    environmentId: string;
    threadId: ThreadId | null;
    name: string;
  } | null>(null);
  const [open, setOpen] = useState(false);
  const [configuration, setConfiguration] = useState<{
    environmentId: string;
    configured: boolean;
    elevenLabsConfigured: boolean;
    geminiConfigured: boolean;
    localConfigured: boolean;
    /** What a Director call would run on. Null when the server could not be asked. */
    pieces?: CallPieces | null;
  } | null>(null);
  /** Changing the provider that answers calls, from Call Options. */
  const [changingProvider, setChangingProvider] = useState(false);
  const [chatProvider, setVoiceProvider] = useState<VoiceProviderId>("local");
  const userPickedProvider = useRef(false);
  const [prefs, setPrefs] = useState<DirectorVoicePrefs>(() => loadDirectorVoicePrefs());
  const prefsRef = useRef(prefs);
  useEffect(() => {
    prefsRef.current = prefs;
    saveDirectorVoicePrefs(prefs);
  }, [prefs]);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [agendaOpen, setAgendaOpen] = useState(false);
  const [previewingVoiceId, setPreviewingVoiceId] = useState<string | null>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);

  const previewRevision = useRef(0);
  const stopPreview = useCallback(() => {
    previewRevision.current++;
    previewAudioRef.current?.pause();
    previewAudioRef.current = null;
    setPreviewingVoiceId(null);
  }, []);

  const totalCharacters = useRef(0);
  const [key, setKey] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const autoResumeRef = useRef(false);
  const [autoResumeTick, setAutoResumeTick] = useState(0);
  const totalSeconds = useRef(0);
  const [transcript, setTranscript] = useState("");
  const [turns, setTurns] = useState<readonly ChatTurn[]>([]);
  const [draft, setDraft] = useState("");
  const [thinking, setThinking] = useState(false);
  /** Words the Director has not got yet, because the connection dropped. */
  const [resending, setResending] = useState(false);
  const [meter] = useState(createVoiceMeter);
  const setMeter = meter.set;
  const lastMeterUpdateRef = useRef(0);

  const [state, setState] = useState<VoiceConnectionState>({
    phase: "ended",
    message: "",
    seconds: 0,
    muted: false,
  });

  const selected = callTarget ?? target;
  const toDirector = selected?.kind === "director";
  // A paid provider selected for a thread must never carry into a Director call.
  const voiceProvider = toDirector ? "local" : chatProvider;
  const [textOnly, setTextOnly] = useState(false);
  /** Why the sound or the microphone stopped, in the connection's own words. */
  const [failure, setFailure] = useState("");
  const spokenOnlyRef = useRef<HTMLDivElement>(null);
  const [microphoneBlocked, setMicrophoneBlocked] = useState(false);
  const noteFailure = useCallback((message: string) => {
    setFailure(message || "The call was cut off. Call again to go on.");
    if (/microphone|\bmic\b/i.test(message)) void microphoneDenied().then(setMicrophoneBlocked);
  }, []);
  const [voiceNote, setVoiceNote] = useState<VoiceNote>(null);
  const [notAnswered, setNotAnswered] = useState(false);
  const directorEnd = useRef<((pageGone?: boolean) => void) | null>(null);
  const interruptDirector = useRef<((fromMic?: boolean) => void) | null>(null);
  const cancelDirectorTurn = useRef<(() => void) | null>(null);
  const directorThreadId =
    directorThread && directorThread.environmentId === selected?.environmentId
      ? directorThread.threadId
      : null;
  const conversationThreadId = toDirector ? directorThreadId : (selected?.threadId ?? null);
  const callName = toDirector ? (directorThread?.name ?? "Director") : selected?.name;
  const pieces =
    toDirector && configuration?.environmentId === selected?.environmentId
      ? (configuration?.pieces ?? null)
      : null;
  const configured =
    configuration && configuration.environmentId === selected?.environmentId
      ? voiceProvider === "local"
        ? pieces
          ? canCall(pieces)
          : configuration.localConfigured
        : voiceProvider === "elevenlabs"
          ? configuration.elevenLabsConfigured
          : voiceProvider === "gemini"
            ? configuration.geminiConfigured
            : configuration.configured
      : null;
  const server = useEnvironmentConnectionPhase(selected?.environmentId ?? null);
  const detail = useEnvironmentThread(selected?.environmentId ?? null, conversationThreadId);
  const projection = Option.getOrNull(detail.data);
  const workTarget = selected?.kind === "work" ? selected : null;
  const workShell = useThreadShell(workTarget);
  const work = useMemo<SessionWork | null>(
    () =>
      workTarget
        ? {
            target: workTarget,
            projection,
            live: detail.status === "live" && Option.isNone(detail.error),
            pendingAccess: !!workShell?.source.pendingAccessRequest,
          }
        : null,
    [detail.status, detail.error, projection, workTarget, workShell],
  );
  const currentWork = useRef<SessionWork | null>(null);
  useEffect(() => {
    currentWork.current = work;
  }, [work]);
  const latest = useRef(projection);
  useEffect(() => {
    latest.current = projection;
  }, [projection]);

  const connection = useRef<
    | ReturnType<typeof createLiveConnection>
    | ReturnType<typeof createElevenConnection>
    | ReturnType<typeof createGeminiLiveConnection>
    | ReturnType<typeof createLocalVoiceConnection>
    | null
  >(null);
  const audio = useRef<HTMLAudioElement | null>(null);
  const observeWork = useRef<ReturnType<typeof createVoiceWorkObserver> | null>(null);
  const panel = useRef<HTMLElement | null>(null);
  const session = useRef("");
  const [directorCallId, setDirectorCallId] = useState<string | null>(null);
  const savedDialogue = useRef({ recipient: "", text: "" });
  const heardRef = useRef<
    ((delegationId: string, context: string, speech: string, tapped?: string) => void) | null
  >(null);
  const lastTurnRef = useRef<HTMLDivElement | null>(null);
  const actionsOpenedCountRef = useRef(0);
  const turnsRef = useRef(turns);
  useEffect(() => {
    turnsRef.current = turns;
  }, [turns]);

  const status = useAtomCommand(commands.status, { reportFailure: false });
  const configure = useAtomCommand(commands.configure, {
    reportFailure: false,
    reportDefect: false,
  });
  const token = useAtomCommand(commands.token, { reportFailure: false, reportDefect: false });
  const create = useAtomCommand(commands.create, { reportFailure: false });
  const directorTurn = useAtomCommand(commands.director, {
    reportFailure: false,
    reportDefect: false,
  });
  const directorStream = useAtomCommand(commands.directorStream, {
    reportFailure: false,
    reportDefect: false,
  });
  const turnEnd = useAtomCommand(commands.turnEnd, { reportFailure: false, reportDefect: false });
  const voiceLock = useAtomCommand(commands.voiceLock, {
    reportFailure: false,
    reportDefect: false,
  });
  const soundStarted = useAtomCommand(commands.soundStarted, {
    reportFailure: false,
    reportDefect: false,
  });
  /** Calls listen to one enrolled voice. Off until the server says so: the call never waits for it. */
  const voiceLocked = useRef(false);
  const serverConfigs = useServerConfigs();
  const localTranscribe = useAtomCommand(commands.localTranscribe, {
    reportFailure: false,
    reportDefect: false,
  });
  const localSpeak = useAtomCommand(commands.localSpeak, {
    reportFailure: false,
    reportDefect: false,
  });

  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });

  const navigate = useNavigate();
  const [screenCard, setScreenCard] = useState<{ title: string; detail: string } | null>(null);
  const [agenda, setAgenda] = useState<readonly VoiceDirectorAgendaItem[]>([]);
  const [suggestions, setSuggestions] = useState<readonly string[]>([]);
  const [triage, setTriage] = useState<VoiceDirectorTriageState | null>(null);
  const [awaitingYes, setAwaitingYes] = useState(false);
  const pendingConfirmation = useRef(false);
  const localDirectorRevision = useRef(0);
  const [openedActionKeys, setOpenedActionKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingCheckInLabel, setPendingCheckInLabel] = useState<string | null>(null);
  const [recap, setRecap] = useState<DirectorCallRecap | null>(null);
  const pendingAutoStartRef = useRef<{
    prompt?: string | undefined;
    topicId?: string | undefined;
  } | null>(null);
  const [autoStartTick, setAutoStartTick] = useState(0);

  const active =
    state.phase === "connected" || state.phase === "connecting" || state.phase === "closing";

  const appendTurn = useCallback((turn: Omit<ChatTurn, "id" | "timestamp">) => {
    const clean = turn.text.trim();
    if (!clean) return;
    setTurns((prev) => {
      const last = prev[prev.length - 1];
      if (last && last.role === turn.role && last.text === clean) {
        if (!turn.actions?.length && !turn.screenCard) return prev;
        return [
          ...prev.slice(0, -1),
          {
            ...last,
            actions: turn.actions ?? last.actions,
            screenCard: turn.screenCard ?? last.screenCard,
          },
        ];
      }
      return [
        ...prev.slice(-49),
        {
          ...turn,
          text: clean,
          id: randomUUID(),
          timestamp: Date.now(),
        },
      ];
    });
  }, []);

  useEffect(() => {
    if (!open || turns.length === 0) return;
    // A long answer is read from its first word, so its start comes into view and not its end,
    // with the question it answers above it unless that is long itself.
    const last = lastTurnRef.current;
    const asked = last?.dataset.voiceTurn === "assistant" ? last.previousElementSibling : null;
    const from = asked instanceof HTMLElement && asked.offsetHeight < 110 ? asked : last;
    from?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [turns.length, open]);

  const executeScreenAction = useCallback(
    (action: VoiceDirectorScreenAction, envId?: string | null) => {
      const resolvedEnvId = envId ?? selected?.environmentId ?? null;
      const resolvedThreadId = action.threadId ?? directorThreadId ?? null;
      if (action.url && !/^https?:\/\//i.test(action.url)) {
        setError("I couldn’t open that link safely.");
        return;
      }
      const k = actionKey(action);
      setOpenedActionKeys((prev) => {
        if (prev.has(k)) return prev;
        const next = new Set(prev);
        next.add(k);
        return next;
      });
      actionsOpenedCountRef.current += 1;
      if (toDirector && active) {
        setPendingCheckInLabel(action.label);
      }
      switch (action.kind) {
        case "open_provider_auth":
          void navigate({ to: "/settings/providers" });
          return;
        case "open_sign_in":
        case "open_visual":
          if (action.computerId && resolvedEnvId) {
            openComputerLiveView(EnvironmentId.make(resolvedEnvId), action.computerId);
            setOpen(false);
            return;
          }
          if (action.url) {
            window.open(action.url, "_blank", "noopener,noreferrer");
          }
          if (resolvedEnvId && resolvedThreadId) {
            useWorkbenchStore.getState().setMode("thread");
            setOpen(false);
            void navigate({
              to: "/$environmentId/$threadId",
              params: { environmentId: resolvedEnvId, threadId: resolvedThreadId },
            });
          }
          return;
        case "open_thread":
          if (resolvedEnvId && resolvedThreadId) {
            useWorkbenchStore.getState().setMode("thread");
            setOpen(false);
            void navigate({
              to: "/$environmentId/$threadId",
              params: { environmentId: resolvedEnvId, threadId: resolvedThreadId },
            });
          }
          return;
        case "open_url":
          if (action.url) {
            window.open(action.url, "_blank", "noopener,noreferrer");
          }
          return;
        case "open_item":
        case "open_today":
          if (resolvedEnvId) {
            openDecision(
              action,
              resolvedEnvId,
              useWorkbenchPreferences.getState(),
              useWorkbenchStore.getState(),
            );
            setOpen(false);
          }
          return;
      }
    },
    [active, directorThreadId, navigate, selected?.environmentId, toDirector],
  );

  const noticeBoard = useRef<ReturnType<typeof createDirectorNoticeObserver> | null>(null);
  const dispatch = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  const interrupt = useAtomCommand(threadEnvironment.interruptTurn, { reportFailure: false });

  const dispatchSession = useWorkbenchStartTurn();
  const runHere = useCallback(
    async (recipient: VoiceTarget, speech: string, id: string, generation?: string) => {
      const current = currentWork.current;
      if (
        !current ||
        recipient !== current.target ||
        (generation !== undefined && generation !== session.current)
      )
        return;
      const action = planSessionWork(current, speech, "work:" + (generation ?? "text") + ":" + id);
      let message: string;
      if (action.type === "open") {
        if (action.preview) {
          const preview = readThreadPreviewState(current.target);
          const tab = preview.activeTabId ?? Object.keys(preview.sessions)[0];
          if (!tab) {
            const text = "I don’t see an open browser preview for this session.";
            appendTurn({ role: "assistant", text });
            if (generation) connection.current?.append(text, true, id);
            return;
          }
          useRightPanelStore.getState().openBrowser(current.target, tab);
        }
        useWorkbenchStore.getState().setMode("thread");
        executeScreenAction(
          { kind: "open_thread", threadId: current.target.threadId, label: "Open Session" },
          current.target.environmentId,
        );
        setOpen(false);
        if (generation)
          connection.current?.append(
            action.preview ? "Opening the preview." : "Opening the session.",
            false,
            id,
          );
        return;
      }
      if (action.type === "reply") message = action.message;
      else {
        const result =
          action.type === "stop"
            ? await interrupt(action.request)
            : await dispatchSession(action.request);
        if (
          currentWork.current?.target !== recipient ||
          (generation !== undefined && generation !== session.current)
        )
          return;
        message = workReceipt(action.type, result._tag === "Success");
      }
      appendTurn({ role: "assistant", text: message });
      if (generation) connection.current?.append(message, action.type !== "send", id);
    },
    [appendTurn, dispatchSession, executeScreenAction, interrupt],
  );

  const board = useEnvironmentQuery(
    toDirector && active && selected
      ? serverEnvironment.directorBoardLive({ environmentId: selected.environmentId, input: {} })
      : null,
  ).data;

  const deferDirectorUpdates =
    toDirector &&
    voiceProvider === "local" &&
    (state.userSpeaking || state.transcribing || state.speaking || thinking || awaitingYes);

  // While a Director call is live, finished work and new questions are mentioned at the next pause.
  useEffect(() => {
    if (state.phase !== "connected" || !board) return;
    if (!noticeBoard.current) {
      noticeBoard.current = createDirectorNoticeObserver(board);
      return;
    }
    if (deferDirectorUpdates) return;
    for (const notice of noticeBoard.current(board)) {
      connection.current?.append(`Board update: ${notice}`, true);
      appendTurn({ role: "assistant", text: `Board update: ${notice}` });
    }
  }, [appendTurn, board, deferDirectorUpdates, state.phase]);

  useEffect(() => {
    if (!awaitingYes) return;
    // The server expires voice confirmation requests after one minute.
    const timeout = window.setTimeout(() => setAwaitingYes(false), 60_000);
    return () => window.clearTimeout(timeout);
  }, [awaitingYes]);

  // The Director's avatar shows it speaking while a call to it is connected.
  const liveDirectorEnvironment =
    toDirector && !textOnly && state.phase === "connected"
      ? (selected?.environmentId ?? null)
      : null;
  useEffect(() => {
    setDirectorCallLive(liveDirectorEnvironment);
    return () => setDirectorCallLive(null);
  }, [liveDirectorEnvironment]);

  useEffect(
    () => () => {
      directorEnd.current?.();
      session.current = "";
      connection.current?.dispose();
      stopPreview();
    },
    [stopPreview],
  );

  // Closing the tab hangs up. A hidden page, or one the browser may bring back, keeps its call.
  // Over a relay the request is signed first, so the page can be gone before it is sent. The server's
  // idle limit then ends the call.
  useEffect(() => {
    const leave = (event: PageTransitionEvent) => {
      if (!event.persisted) directorEnd.current?.(true);
    };
    window.addEventListener("pagehide", leave);
    return () => window.removeEventListener("pagehide", leave);
  }, []);

  useEffect(() => {
    const show = (event: Event) => {
      const requested = (event as CustomEvent<VoiceTarget>).detail;
      if (!active) {
        stopPreview();
        pendingAutoStartRef.current = null;
        if (requested.kind === "work" || callTarget?.kind === "work") {
          setDraft("");
          setTurns([]);
          setScreenCard(null);
          setAgenda([]);
          setTriage(null);
          setSuggestions([]);
          setRecap(null);
          setPendingCheckInLabel(null);
          setThinking(false);
          setAwaitingYes(false);
          setTranscript("");
          pendingAutoStartRef.current = null;
          observeWork.current = null;
          session.current = "";
        }
        setCallTarget(requested);
        setError("");
        setFailure("");
        if (requested.kind === "director" && (requested.autoStart || requested.initialPrompt)) {
          pendingAutoStartRef.current = {
            prompt: requested.initialPrompt,
            topicId: requested.topicId,
          };
          setAutoStartTick((tick) => tick + 1);
        }
      } else if (!sameVoiceTarget(requested, callTarget)) {
        setError("End this call before calling another agent.");
      } else if (requested.kind === "director" && requested.initialPrompt && heardRef.current) {
        const prompt = requested.initialPrompt.trim();
        if (prompt) {
          appendTurn({ role: "user", text: prompt });
          heardRef.current(randomUUID(), `New user speech:\n${prompt}`, prompt);
        }
      }
      setOpen(true);
    };
    window.addEventListener(OPEN_VOICE_CONVERSATION, show);
    return () => window.removeEventListener(OPEN_VOICE_CONVERSATION, show);
  }, [active, appendTurn, callTarget, stopPreview]);

  const selectedEnvironmentId = selected?.environmentId;
  useEffect(() => {
    // Asked again once a call ends: the provider that answered it may be gone by then.
    if (!open || active || !selectedEnvironmentId) return;
    let cancelled = false;
    void status({ environmentId: selectedEnvironmentId, input: {} }).then(async (result) => {
      if (cancelled) return;
      if (result._tag === "Success") {
        const pieces = toDirector
          ? await readCallPieces(result.value, async () => {
              const lock = await voiceLock({
                environmentId: selectedEnvironmentId,
                input: { signal: AbortSignal.timeout(5000) },
              });
              return lock._tag === "Failure" ? null : lock.value;
            })
          : null;
        if (cancelled) return;
        setConfiguration({
          environmentId: selectedEnvironmentId,
          configured: result.value.configured,
          elevenLabsConfigured: result.value.elevenLabsConfigured,
          geminiConfigured: result.value.geminiConfigured,
          localConfigured: result.value.localConfigured,
          pieces,
        });
        if (!toDirector && !userPickedProvider.current && !result.value.localConfigured) {
          if (result.value.geminiConfigured) setVoiceProvider("gemini");
          else if (result.value.elevenLabsConfigured) setVoiceProvider("elevenlabs");
          else if (result.value.configured) setVoiceProvider("openai");
        }
      } else if (toDirector) {
        setConfiguration({
          environmentId: selectedEnvironmentId,
          configured: false,
          elevenLabsConfigured: false,
          geminiConfigured: false,
          localConfigured: false,
        });
      } else setError("Voice is unavailable on this machine. Update its server or reconnect.");
    });
    return () => {
      cancelled = true;
    };
  }, [active, open, selectedEnvironmentId, status, toDirector, voiceLock]);

  useEffect(() => {
    if (
      !projection ||
      (work
        ? !work.live || projection.thread.id !== work.target.threadId
        : state.phase !== "connected")
    )
      return;
    if (!observeWork.current) {
      observeWork.current = createVoiceWorkObserver(projection, {
        sessionMode: !!work,
        speakProgress: !work && (voiceProvider === "elevenlabs" || voiceProvider === "local"),
      });
      return;
    }
    if (deferDirectorUpdates) return;
    for (const update of observeWork.current(projection)) {
      if (state.phase === "connected") connection.current?.append(update.text, update.speak);
      if (update.speak || work) {
        appendTurn({ role: "assistant", text: update.text });
      }
    }
  }, [appendTurn, deferDirectorUpdates, projection, state.phase, voiceProvider, work]);

  const applyDirectorReply = useCallback(
    (reply: VoiceDirectorReply, envId: string) => {
      pendingConfirmation.current = reply.pending;
      setAwaitingYes(reply.pending);
      if (reply.agenda !== undefined) setAgenda(reply.agenda);
      if (reply.suggestions !== undefined) setSuggestions(reply.suggestions);
      if (reply.triage !== undefined) setTriage(reply.triage);
      if (reply.screen) {
        setScreenCard(reply.screen);
        // A reply must not replace the floating composer while the user is typing.
        if (!window.desktopBridge?.setDirectorOverlay) setOpen(true);
      }
      const autoAction = reply.actions?.find((entry) => entry.autoOpen);
      if (autoAction) {
        executeScreenAction(autoAction, envId);
      }
    },
    [executeScreenAction],
  );

  const previewVoice = useCallback(
    async (voiceId: string, speed: number) => {
      if (!selected || voiceProvider !== "local") return;
      stopPreview();
      const revision = previewRevision.current;
      const finish = () => {
        if (previewRevision.current === revision) setPreviewingVoiceId(null);
      };
      setPreviewingVoiceId(voiceId);
      try {
        const result = await localSpeak({
          environmentId: selected.environmentId,
          input: {
            text: "Hey, I'm your Director. Ready whenever you are.",
            voice: voiceId,
            speed,
            format: "wav",
          },
        });
        if (revision !== previewRevision.current) return;
        if (result._tag === "Success") {
          const el = new Audio(`data:audio/wav;base64,${result.value.audioBase64}`);
          previewAudioRef.current = el;
          el.addEventListener("ended", finish, { once: true });
          el.addEventListener("error", finish, { once: true });
          await el.play().catch(finish);
        } else {
          finish();
        }
      } catch {
        finish();
      }
    },
    [localSpeak, selected, stopPreview, voiceProvider],
  );

  // Read when a call starts, so a call keeps one style from beginning to end.
  const conversational =
    toDirector &&
    voiceProvider === "local" &&
    selected !== null &&
    serverConfigs.get(selected.environmentId)?.settings.director2?.voiceDirectorConversation ===
      true;

  const naturalVoice =
    toDirector &&
    voiceProvider === "local" &&
    selected !== null &&
    serverConfigs.get(selected.environmentId)?.settings.director2?.voiceDirectorNaturalVoice ===
      true;

  const canResend =
    selected !== null &&
    serverConfigs.get(selected.environmentId)?.environment.capabilities.voiceTurnRetry === true;

  // Otherwise a server that was away for a moment would take the call for one still going on.
  const endDirectorCall = (environmentId: EnvironmentId, callId: string, transcript?: string) =>
    void keepTrying(
      async () => {
        const result = await directorTurn({
          environmentId,
          input: { callId, action: "end", ...(transcript === undefined ? {} : { transcript }) },
        });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      },
      { signal: new AbortController().signal, refused: refusedForGood },
    ).catch(() => undefined);

  // With the switch off nothing about this computer is sent, so the turns are what they always were.
  const hostDevice = useHostDeviceId();
  const takesCommands =
    toDirector &&
    selected !== null &&
    serverConfigs.get(selected.environmentId)?.settings.director2?.voiceComputer === true;

  const openDirectorCall = async (callId: string, localSpeech: boolean, topicId?: string) => {
    const environmentId = selected!.environmentId;
    const turn = { callId, action: "start" as const, localSpeech, topicId };
    if (!conversational) return directorTurn({ environmentId, input: turn });
    let reply: VoiceDirectorReply | undefined;
    const said: string[] = [];
    const result = await directorStream({
      environmentId,
      input: {
        turn,
        signal: new AbortController().signal,
        onEvent: (event) => {
          if (event.type === "sentence" && !event.filler) said.push(event.text);
          if (event.type === "reply") reply = event.reply;
        },
      },
    });
    if (result._tag === "Failure") return result;
    if (!reply) return { _tag: "Failure" as const };
    return {
      _tag: "Success" as const,
      value: { ...reply, speech: said.join(" ") || reply.speech },
    };
  };

  const start = async (options?: {
    initialPrompt?: string | undefined;
    topicId?: string | undefined;
    resuming?: boolean;
  }) => {
    if (
      !selected ||
      !audio.current ||
      active ||
      directorEnd.current ||
      (!toDirector && !projection)
    )
      return;
    const recipient = selected;
    const recipientKey = `${recipient.environmentId}/${recipient.kind ?? "thread"}/${recipient.threadId ?? ""}/${voiceProvider}`;
    const generation = randomUUID();
    /** What the person is waiting to hear, and since when. */
    let awaitingSound: { kind: "greeting" | "reply"; since: number } | null = {
      kind: "greeting",
      since: Date.now(),
    };
    const typed = toDirector && configured !== true;
    if (typed && !options?.initialPrompt?.trim()) return;
    stopPreview();
    const isResuming = options?.resuming === true;
    let threadId = recipient.threadId ?? null;
    let name = recipient.name;
    let openingBriefing = "";
    let openingActions: readonly VoiceDirectorScreenAction[] = [];

    setError("");
    setFailure("");
    setMicrophoneBlocked(false);
    setVoiceNote(null);
    setNotAnswered(false);
    setRecap(null);
    setPendingCheckInLabel(null);
    setOpenedActionKeys(new Set());
    actionsOpenedCountRef.current = 0;

    if (recipient.kind === "director") {
      session.current = generation;
      connection.current?.dispose();
      connection.current = null;
      heardRef.current = null;
      setTextOnly(typed);
      setCallTarget(recipient);
      setState({ phase: "connecting", message: "", muted: false, seconds: 0 });
      const hangUp = () => endDirectorCall(recipient.environmentId, generation);
      directorEnd.current = (pageGone) => {
        session.current = "";
        directorEnd.current = null;
        // A page that is closing never sees the call open, so it cannot wait to end it.
        if (pageGone) hangUp();
        setTextOnly(false);
        setState({ phase: "ended", message: "", muted: false, seconds: 0 });
      };
      const opened = await openDirectorCall(generation, !typed, options?.topicId);
      if (session.current !== generation) {
        if (opened._tag === "Success") hangUp();
        return;
      }
      if (opened._tag === "Failure") {
        directorEnd.current?.();
        if (options?.initialPrompt) setDraft(options.initialPrompt);
        setError(
          "Could not reach the Director. Check that calling the Director is switched on in Settings.",
        );
        return;
      }
      threadId = opened.value.directorThreadId;
      name = opened.value.directorName;
      openingBriefing = personalizeOpening(opened.value.speech.trim(), name, identity?.name);
      openingActions = opened.value.actions ?? [];
      setAgenda(opened.value.agenda ?? []);
      setSuggestions(opened.value.suggestions ?? []);
      setTriage(opened.value.triage ?? null);
      setDirectorThread({ environmentId: recipient.environmentId, threadId, name });
    } else {
      setAgenda([]);
      setSuggestions([]);
      setTriage(null);
    }

    if (savedDialogue.current.recipient !== recipientKey) {
      totalSeconds.current = 0;
      totalCharacters.current = 0;
      if (recipient.kind !== "work") setTurns([]);
    }
    const priorDialogue =
      savedDialogue.current.recipient === recipientKey ? savedDialogue.current.text : "";
    setCallTarget(recipient);
    setTranscript(priorDialogue);
    session.current = generation;

    if (openingBriefing) {
      appendTurn({
        role: "assistant",
        text: openingBriefing,
        actions: openingActions.length > 0 ? openingActions : undefined,
      });
    }

    if (!isResuming)
      observeWork.current =
        projection && projection.thread.id === threadId
          ? createVoiceWorkObserver(projection, {
              sessionMode: !!work,
              speakProgress: !work && (voiceProvider === "elevenlabs" || voiceProvider === "local"),
            })
          : null;

    const submit = (delegationId: string, context: string) => {
      const current = latest.current;
      if (session.current !== generation) return;
      if (!current || threadId === null || current.thread.id !== threadId) {
        const msg =
          threadId === null
            ? "I can answer questions about the board on this call. To ask the Director for anything else, choose an agent to plan for it in the Agents tab."
            : "I could not open the Director's conversation. Please check it on screen.";
        appendTurn({ role: "assistant", text: msg });
        connection.current?.append(msg, true, delegationId);
        return;
      }
      const id = `voice:${generation}:${delegationId}`;
      void dispatch({
        environmentId: recipient.environmentId,
        input: {
          threadId,
          commandId: CommandId.make(id),
          message: {
            messageId: MessageId.make(id),
            role: "user",
            attachments: [],
            text: `Live voice conversation. Carry out the latest request or correction below using your existing tools and permissions. Earlier dialogue is context; do not repeat actions already done. Voice transcripts may contain mistakes; clarify ambiguity. Respond conversationally with brief, speakable progress and final results. Keep code and long lists in the thread; speak a short summary. Answer casual questions naturally as well as doing project work.\n\n${context}`,
          },
          runtimeMode: current.thread.runtimeMode,
          interactionMode: current.thread.interactionMode,
          dispatchMode: "auto",
        },
      }).then((result) => {
        if (session.current !== generation) return;
        const msg =
          result._tag === "Success"
            ? "The request was accepted by the agent. It may be running or queued. This is not a completed result."
            : "I could not confirm that the request started. Please check the thread before trying again.";
        if (result._tag !== "Success") {
          appendTurn({ role: "assistant", text: msg });
        }
        connection.current?.append(msg, result._tag !== "Success", delegationId);
      });
    };

    let withoutAudio = typed;
    // Replies ask for turns one at a time, in the order they were sent.
    const asked: { id: string; words: string; timing?: SpeechTiming | undefined }[] = [];
    // A confirmation counts once its answer was applied and every word of it was delivered.
    let delivered = "";
    let awaitingDelivery: { id: string; readBack: () => void } | null = null;
    const holdsQuestion = createQuestionCheck();
    const sayAgain = createSayAgain();
    /** The speech of each turn that has no reply yet. */
    const speechOf = new Map<string, SpeechTiming>();
    const askAgain = (speechMs = 0) => {
      if (!currentCall() || withoutAudio || !sayAgain.dropped(speechMs)) return;
      awaitingSound = null;
      appendTurn({ role: "assistant", text: SAY_AGAIN });
      connection.current?.append(SAY_AGAIN, true);
    };
    let finished = false;
    const currentCall = () => !finished && session.current === generation;
    const callOver = new AbortController();
    const onReconnecting = (waiting: boolean) => {
      if (currentCall()) setResending(waiting);
    };
    const commandDevice = () => (takesCommands ? hostDevice.current : undefined);
    const talk =
      conversational && recipient.kind === "director"
        ? createDirectorTalk({
            callId: generation,
            deviceId: commandDevice,
            request: async (input) => {
              const result = await directorStream({
                environmentId: recipient.environmentId,
                input,
              });
              if (result._tag === "Failure") throw squashAtomCommandFailure(result);
              return result;
            },
            onReconnecting,
            openVoice: (onCut) => {
              const call = connection.current;
              return !withoutAudio && call && "openReply" in call ? call.openReply(onCut) : null;
            },
            speech: () => ({
              voice: prefsRef.current.voiceId,
              speed: prefsRef.current.speechSpeed,
            }),
            onSaid: (text, reply) => {
              if (!currentCall()) return;
              setThinking(false);
              appendTurn({
                role: "assistant",
                text,
                actions: reply?.actions?.length ? reply.actions : undefined,
                screenCard: reply?.screen,
                ...(reply?.pendingToken && text === writtenReply(reply)
                  ? { pendingToken: reply.pendingToken }
                  : {}),
              });
            },
            onHeard: (text) => {
              if (currentCall()) recordTranscript("Voice", text);
            },
          })
        : null;
    const replies = createDirectorReplies(
      currentCall,
      async (
        speech,
        turnId,
        tapped,
      ): Promise<
        | Awaited<ReturnType<typeof directorTurn>>
        | { readonly _tag: "Failure" }
        | VoiceDirectorReply
        | null
      > => {
        if (!talk) {
          const input = {
            callId: generation,
            action: "utterance",
            text: speech,
            ...deviceTimeZone(),
            deviceId: commandDevice(),
          } as const;
          const send = (turn: VoiceDirectorTurn) =>
            directorTurn({ environmentId: recipient.environmentId, input: turn });
          if (!canResend) return send(input);
          return keepTrying(
            async ({ againAfterMs }) => {
              const result = await send({
                ...input,
                turnId,
                ...(againAfterMs === undefined ? {} : { againAfterMs }),
              });
              if (result._tag === "Failure") throw squashAtomCommandFailure(result);
              return result;
            },
            { signal: callOver.signal, refused: refusedForGood, onWaiting: onReconnecting },
          ).catch(() => ({ _tag: "Failure" as const }));
        }
        const { id = "", words, timing } = asked.shift() ?? {};
        return talk.ask(
          speech,
          timing,
          () => {
            delivered = id;
            if (awaitingDelivery?.id === id) awaitingDelivery.readBack();
          },
          // A yes nobody had heard the question for is replaced by asking to hear it.
          {
            tapped,
            unheard: speech === "repeat that" && words !== speech,
            turnId: canResend ? turnId : undefined,
          },
        );
      },
      (delegationId, answer, current, readBack) => {
        const asksQuestion =
          answer && "_tag" in answer && answer._tag === "Success" && holdsQuestion(answer.value);
        const spokenAs = speechOf.get(delegationId);
        speechOf.delete(delegationId);
        if (!current) return;
        const said =
          answer && "_tag" in answer ? answer._tag === "Success" && answer.value : answer;
        // Nothing will be said, so whatever is spoken next is not this reply.
        if (said && !said.speech.trim()) awaitingSound = null;
        if (said) {
          if (said.echo) {
            if (!said.speech.trim() && spokenAs?.startedAt !== undefined)
              askAgain(spokenAs.endedAt - spokenAs.startedAt);
          } else if (said.speech.trim() && !said.ignored) sayAgain.answered(spokenAs);
        }
        if (!answer || !("_tag" in answer)) {
          // Already being spoken; only the parts for the screen are left.
          setNotAnswered(answer?.ignored === true);
          if (answer) applyDirectorReply(answer, recipient.environmentId);
          if (delivered === delegationId) readBack();
          else awaitingDelivery = { id: delegationId, readBack };
          return;
        }
        const result = answer;
        const reply = result._tag === "Success" ? result.value : null;
        const spoken = reply
          ? reply.handled
            ? reply.speech
            : reply.speech.trim() ||
              "Tell me what you want to check or open on screen, like sign-ins, visuals, or open decisions."
          : "I could not reach the board just now. Please check the Agents tab.";
        const text = reply ? writtenReply(reply, spoken) : spoken;
        if (withoutAudio) recordTranscript("Assistant", text);
        appendTurn({
          role: "assistant",
          text,
          actions: reply?.actions?.length ? reply.actions : undefined,
          screenCard: reply?.screen,
        });
        setThinking(false);
        if (reply) applyDirectorReply(reply, recipient.environmentId);
        const call = connection.current;
        if (reply?.pending && reply.speech.trim()) {
          const heard = () => {
            if (asksQuestion) readBack();
          };
          if (withoutAudio) heard();
          else if (call && "cancelPending" in call) {
            call.append(spoken, true, delegationId, () => {
              if (!withoutAudio) heard();
            });
          }
        } else {
          call?.append(spoken, true, delegationId);
        }
      },
    );
    if (recipient.kind === "director") {
      interruptDirector.current = (fromMic) => {
        stopPreview();
        localDirectorRevision.current++;
        replies.interrupt();
        const call = connection.current;
        if (call && "cancelPending" in call) {
          if (fromMic) call.interrupt();
          else call.cancelPending();
        }
      };
    }
    if (talk)
      cancelDirectorTurn.current = () => {
        // Words that are not in text yet are part of what is called off.
        interruptDirector.current?.();
        awaitingSound = null;
        talk.cancel();
      };
    const heard = (
      delegationId: string,
      context: string,
      speech: string,
      fromMic = false,
      timing?: SpeechTiming,
      tapped?: string,
    ) => {
      if (!currentCall()) return;
      if (recipient.kind === "work")
        return void runHere(recipient, speech, delegationId, generation);
      if (recipient.kind !== "director") return submit(delegationId, context);
      interruptDirector.current?.(fromMic);
      awaitingSound = fromMic ? { kind: "reply", since: timing?.endedAt ?? Date.now() } : null;
      if (withoutAudio) recordTranscript("User", speech);
      setThinking(true);
      setNotAnswered(false);
      setPendingCheckInLabel(null);
      talk?.stop();
      if (talk) asked.push({ id: delegationId, words: speech, timing });
      if (timing) speechOf.set(delegationId, timing);
      void replies.send(delegationId, speech, talk ? tapped : undefined);
    };
    heardRef.current = (id, context, speech, tapped) =>
      heard(id, context, speech, false, undefined, tapped);

    const protocol = createVoiceConversationProtocol(heard);
    const previousSeconds = totalSeconds.current;
    const previousCharacters = totalCharacters.current;
    let saved = false;
    const onState = (next: VoiceConnectionState) => {
      if (session.current !== generation) return;
      // A call that lost its sound goes on in text, so its floating window stays and says so.
      setDirectorCallId(
        recipient.kind === "director" && !typed && next.phase === "connected" ? generation : null,
      );
      if (next.phase === "error") noteFailure(next.message);
      // Hanging up normally leaves no old problem on the screen.
      if (next.phase === "ended") setFailure("");
      if (next.phase === "ended" || next.phase === "error") {
        stopPreview();
        finished = true;
        callOver.abort();
        talk?.stop();
        setResending(false);
        directorEnd.current = null;
        interruptDirector.current = null;
        cancelDirectorTurn.current = null;
        heardRef.current = null;
        setTextOnly(false);
        session.current = "";
        setThinking(false);
        setMeter({ audioLevel: 0, silenceProgress: 0 });
        if (recipient.kind === "director" && !saved) {
          saved = true;
          setAwaitingYes(false);
          setPendingCheckInLabel(null);
          const finalDuration = previousSeconds + next.seconds;
          const allTurns = turnsRef.current;
          if (finalDuration > 0 || allTurns.length > 0) {
            const lastAssistant = allTurns.toReversed().find((t) => t.role === "assistant");
            setRecap({
              label: name,
              endedAt: Date.now(),
              durationSec: finalDuration,
              turnCount: allTurns.length,
              actionsOpened: actionsOpenedCountRef.current,
              lastSummary: lastAssistant?.text ?? "Call ended.",
            });
          }
          endDirectorCall(
            recipient.environmentId,
            generation,
            (voiceProvider === "local" ||
            voiceProvider === "elevenlabs" ||
            voiceProvider === "gemini"
              ? elevenTranscript
              : protocol.transcript()
            ).slice(-20000),
          );
        }
      }
      totalSeconds.current = previousSeconds + next.seconds;
      totalCharacters.current = previousCharacters + (next.characters ?? 0);
      setState({ ...next, seconds: totalSeconds.current, characters: totalCharacters.current });
    };

    const onExpired = () => {
      if (session.current === generation) {
        autoResumeRef.current = true;
        setAutoResumeTick((tick) => tick + 1);
      }
    };

    let elevenTranscript = priorDialogue;
    function recordTranscript(role: string, text: string) {
      elevenTranscript = `${elevenTranscript}\n${role}: ${text}`.slice(-8000);
      setTranscript(elevenTranscript);
      savedDialogue.current = { recipient: recipientKey, text: elevenTranscript };
    }
    noticeBoard.current = null;
    setScreenCard(null);
    pendingConfirmation.current = false;
    setAwaitingYes(false);

    const initialPrompt = options?.initialPrompt?.trim();
    if (recipient.kind === "director") {
      directorEnd.current = (pageGone) => {
        if (!currentCall()) return;
        // Some connections wait for a goodbye before they end, which a closing page never hears.
        if (pageGone) {
          connection.current?.dispose();
          connection.current = null;
        }
        if (connection.current) connection.current.end();
        else
          onState({
            phase: "ended",
            message: "",
            seconds: totalSeconds.current - previousSeconds,
            muted: false,
          });
      };
      if (typed && initialPrompt) {
        onState({ phase: "connected", message: "", seconds: 0, muted: false });
        appendTurn({ role: "user", text: initialPrompt });
        heard(randomUUID(), "", initialPrompt);
        return;
      }
    }

    const deviceListens = toDirector && pieces?.listening === "device";
    voiceLocked.current = false;
    if ((talk || deviceListens) && voiceProvider === "local")
      void voiceLock({
        environmentId: recipient.environmentId,
        input: { signal: AbortSignal.timeout(5000) },
      }).then((result) => {
        if (result._tag !== "Failure" && currentCall())
          voiceLocked.current = result.value.available && result.value.enrolled && result.value.on;
        // Switched on since this screen was opened, or no way to know. This device cannot tell
        // voices apart.
        if (
          deviceListens &&
          currentCall() &&
          (result._tag === "Failure" || (result.value.enrolled && result.value.on))
        )
          directorEnd.current?.();
      });

    /** Lets the server count speech that never became a turn of this call, and no other speech. */
    const hearingCall =
      recipient.kind === "director" ? { callId: generation } : { outsideCall: true };
    const live =
      voiceProvider === "local"
        ? createLocalVoiceConnection({
            ...(recipient.kind === "director"
              ? { useDeviceSpeech: () => !pendingConfirmation.current && !replies.busy }
              : {}),
            deviceListens,
            speechSpeed: () => prefsRef.current.speechSpeed,
            onSpeechStart: () => {
              if (recipient.kind !== "director" || !currentCall() || withoutAudio) return;
              stopPreview();
              localDirectorRevision.current++;
              replies.interrupt();
              setThinking(false);
            },
            onUnclear: (speechMs) => {
              if (recipient.kind === "director") askAgain(speechMs);
            },
            muted: isResuming && state.muted,
            onState: (next) => {
              if (!currentCall() || withoutAudio) return;
              if (recipient.kind === "director" && next.phase === "error") {
                withoutAudio = true;
                connection.current = null;
                setTextOnly(true);
                setMeter({ audioLevel: 0, silenceProgress: 0 });
                noteFailure(next.message);
                onState({ phase: "connected", message: "", seconds: next.seconds, muted: false });
                return;
              }
              onState(next);
            },
            onSoundStarted: () => {
              if (recipient.kind !== "director" || !currentCall() || !awaitingSound) return;
              const { kind, since } = awaitingSound;
              awaitingSound = null;
              void soundStarted({
                environmentId: recipient.environmentId,
                input: { callId: generation, kind, firstAudioMs: Math.max(0, Date.now() - since) },
              });
            },
            onMeter: (nextMeter) => {
              if (!currentCall() || withoutAudio) return;
              const now = Date.now();
              if (
                now - lastMeterUpdateRef.current >= 70 ||
                (nextMeter.audioLevel === 0 && nextMeter.silenceProgress === 0)
              ) {
                lastMeterUpdateRef.current = now;
                setMeter(nextMeter);
              }
            },
            transcribe: async (audioBase64, sampleRate, signal) => {
              const result = await localTranscribe({
                environmentId: recipient.environmentId,
                input: { audioBase64, sampleRate, signal, ...hearingCall },
              });
              if (result._tag === "Failure")
                throw new Error("Could not transcribe speech.", {
                  cause: squashAtomCommandFailure(result),
                });
              return result.value.text;
            },
            speak: async (text, signal, reply) => {
              const result = await localSpeak({
                environmentId: recipient.environmentId,
                input: {
                  text,
                  signal,
                  voice: prefsRef.current.voiceId,
                  speed: prefsRef.current.speechSpeed,
                  ...(naturalVoice ? { reply } : {}),
                },
              });
              if (result._tag === "Failure")
                throw new Error("Could not make speech with the voice service.", {
                  cause: squashAtomCommandFailure(result),
                });
              return result.value;
            },
            ...(talk
              ? {
                  conversation: {
                    turnEnd: async (audioBase64, sampleRate, signal) => {
                      const result = await turnEnd({
                        environmentId: recipient.environmentId,
                        input: { audioBase64, sampleRate, signal, ...hearingCall },
                      });
                      if (result._tag === "Failure") throw new Error("No end-of-turn answer.");
                      return result.value;
                    },
                    // A question that is still being worked out has not been heard, so nothing said
                    // before it can confirm it, and the words need no second listen.
                    confirming: () => pendingConfirmation.current,
                    locked: () => voiceLocked.current,
                  },
                }
              : {}),
            ...(talk || naturalVoice
              ? { oneVoice: { natural: naturalVoice, onVoiceNote: setVoiceNote } }
              : {}),
            onUtterance: (id, text, timing) => {
              if (!withoutAudio) heard(id, `New user speech:\n${text}`, text, true, timing);
            },
            onTranscript: (role, text) => {
              if (!currentCall() || withoutAudio) return;
              recordTranscript(role, text);
              if (role === "User") {
                appendTurn({ role: "user", text });
              } else if (recipient.kind !== "director") {
                appendTurn({ role: "assistant", text });
              }
            },
          })
        : voiceProvider === "gemini"
          ? createGeminiLiveConnection({
              agentName: name,
              target: "thread",
              muted: isResuming && state.muted,
              fetchToken: async () => {
                const result = await token({
                  environmentId: recipient.environmentId,
                  input: { purpose: "gemini_live" },
                });
                if (result._tag === "Failure")
                  throw new Error("Could not authorize Gemini Live API.");
                return result.value;
              },
              onState,
              onUserTranscript: (text) => {
                if (session.current !== generation) return;
                elevenTranscript = `${elevenTranscript}\nYou: ${text}`.slice(-8000);
                setTranscript(elevenTranscript);
                savedDialogue.current = { recipient: recipientKey, text: elevenTranscript };
                appendTurn({ role: "user", text });
                void heard(randomUUID(), `New user speech:\n${text}`, text);
              },
              onAssistantTranscript: (text) => {
                if (session.current !== generation) return;
                elevenTranscript = `${elevenTranscript}\n${name}: ${text}`.slice(-8000);
                setTranscript(elevenTranscript);
                savedDialogue.current = { recipient: recipientKey, text: elevenTranscript };
                if (recipient.kind !== "director") {
                  appendTurn({ role: "assistant", text });
                }
              },
            })
          : voiceProvider === "elevenlabs"
            ? createElevenConnection({
                muted: isResuming && state.muted,
                onState,
                onExpired,
                token: async (purpose) => {
                  const result = await token({
                    environmentId: recipient.environmentId,
                    input: { purpose },
                  });
                  if (result._tag === "Failure") throw new Error("Could not authorize ElevenLabs.");
                  return result.value.token;
                },
                onUtterance: (id, text) => heard(id, `New user speech:\n${text}`, text),
                onTranscript: (role, text) => {
                  if (session.current !== generation) return;
                  elevenTranscript = `${elevenTranscript}\n${role}: ${text}`.slice(-8000);
                  setTranscript(elevenTranscript);
                  savedDialogue.current = { recipient: recipientKey, text: elevenTranscript };
                  if (role === "User") {
                    appendTurn({ role: "user", text });
                  } else if (recipient.kind !== "director") {
                    appendTurn({ role: "assistant", text });
                  }
                },
              })
            : createLiveConnection({
                muted: isResuming && state.muted,
                onExpired: () => {
                  if (session.current === generation) {
                    autoResumeRef.current = true;
                    setAutoResumeTick((tick) => tick + 1);
                  }
                },
                audio: audio.current,
                negotiate: async (sdp) => {
                  const result = await create({
                    environmentId: recipient.environmentId,
                    input: {
                      sdp,
                      agentName: name,
                      target: "thread",
                    },
                  });
                  if (result._tag === "Failure")
                    throw new Error(
                      "Could not connect GPT-Live. Check the API key, model access, and billing.",
                    );
                  return result.value;
                },
                onState,
                onEvent: (event) => {
                  if (session.current !== generation) return;
                  protocol.receive(event);
                  setTranscript(protocol.transcript());
                  savedDialogue.current = {
                    recipient: recipientKey,
                    text: (priorDialogue + "\n" + protocol.transcript()).slice(-8000),
                  };
                  if (
                    event &&
                    typeof event === "object" &&
                    "type" in event &&
                    event.type === "session.started"
                  ) {
                    const recent = latest.current?.messages
                      .slice(-4)
                      .map((m) => `${m.role}: ${m.text.slice(0, 600)}`)
                      .join("\n");
                    if (priorDialogue)
                      live.append(
                        `Previous voice conversation, context only. Do not repeat any actions: ${priorDialogue.slice(-3000)}`,
                      );
                    live.append(
                      `Current agent: ${name}. Recent work, for context only:\n${recent ?? "No previous messages."}`,
                    );
                  }
                },
              });

    connection.current?.dispose();
    connection.current = live;
    const openingRevision = localDirectorRevision.current;
    const localOpening =
      voiceProvider === "local" && recipient.kind === "director" && !initialPrompt
        ? openingBriefing
        : undefined;
    await live.start(localOpening);

    if (!currentCall() || openingRevision !== localDirectorRevision.current) return;

    if (initialPrompt) {
      appendTurn({ role: "user", text: initialPrompt });
      heard(randomUUID(), `New user speech:\n${initialPrompt}`, initialPrompt);
    } else if (openingBriefing && !localOpening) {
      live.append(openingBriefing, true);
    }
  };

  /** The panel asks first. What the person wanted to say waits in the message box. */
  const choiceNeeded = pieces !== null && needsProvider(pieces);
  const choosingProvider = changingProvider || (choiceNeeded && !active);
  const triggerAutoStart = useEffectEvent((prompt?: string, topicId?: string) => {
    void start({ initialPrompt: prompt, topicId });
  });

  useEffect(() => {
    const pending = pendingAutoStartRef.current;
    if (
      autoStartTick === 0 ||
      !pending ||
      active ||
      configured === null ||
      !selected ||
      !toDirector
    )
      return;
    pendingAutoStartRef.current = null;
    if (choiceNeeded) {
      if (pending.prompt) setDraft(pending.prompt);
      return;
    }
    triggerAutoStart(pending.prompt, pending.topicId);
  }, [active, autoStartTick, choiceNeeded, configured, selected, toDirector]);

  const resumeExpired = useEffectEvent(() => {
    void start({ resuming: true });
  });
  useEffect(() => {
    if (autoResumeTick === 0 || !autoResumeRef.current || active) return;
    autoResumeRef.current = false;
    resumeExpired();
  }, [active, autoResumeTick]);

  const sendToCall = (text: string, tapped?: string) => {
    appendTurn({ role: "user", text });
    heardRef.current?.(randomUUID(), `New user speech:\n${text}`, text, tapped);
  };

  const view = callView({
    state: resending ? { ...state, reconnecting: true } : state,
    server,
    textOnly: textOnly || (!active && (toDirector || !!work) && configured === false),
    thinking,
    awaitingYes,
    canInterrupt: voiceProvider === "local",
    canCancel: conversational,
    problem: failure ? explainCallProblem(failure, microphoneBlocked) : null,
    notReady: pieces ? whyNoCall(pieces) : null,
  });
  const canCancelTurn = view.orb === "thinking" && active && conversational;
  const canTapOrb = canCancelTurn || (view.orb === "speaking" && voiceProvider === "local");
  const canFloat = useDirectorOverlay({
    directorCallId: toDirector ? directorCallId : null,
    state,
    open,
    thinking,
    awaitingConfirmation: awaitingYes,
    minimize: () => setOpen(false),
    textOnly,
    problem: view.wrong ? { title: view.label, text: view.hint } : null,
    onAction: (id, action) => {
      if (session.current !== id) return;
      switch (action._tag) {
        case "end":
          directorEnd.current?.();
          break;
        case "mute":
          connection.current?.mute(action.muted);
          break;
        case "message":
          sendToCall(action.text);
          break;
      }
    },
  });

  const sendPrompt = (text: string, tapped?: string) => {
    const clean = text.trim();
    if (!clean || !selected) return;
    if (active && state.phase !== "connected" && !workTarget) return;
    setDraft("");
    if (workTarget) {
      appendTurn({ role: "user", text: clean });
      void runHere(workTarget, clean, randomUUID(), active ? session.current : undefined);
      return;
    }
    if (!active) {
      if (configured || toDirector) {
        void start({ initialPrompt: clean });
      }
      return;
    }
    sendToCall(clean, tapped);
  };

  const triggerReturnCheckIn = async () => {
    if (!selected || !toDirector || !active || !session.current) return;
    const generation = session.current;
    interruptDirector.current?.();
    const revision = localDirectorRevision.current;
    setPendingCheckInLabel(null);
    setThinking(true);
    const result = await directorTurn({
      environmentId: selected.environmentId,
      input: { callId: generation, action: "check_in" },
    });
    if (session.current !== generation || localDirectorRevision.current !== revision) return;
    setThinking(false);
    if (result._tag === "Success") {
      applyDirectorReply(result.value, selected.environmentId);
      if (result.value.speech.trim()) {
        appendTurn({
          role: "assistant",
          text: result.value.speech,
          actions: result.value.actions?.length ? result.value.actions : undefined,
          screenCard: result.value.screen,
        });
        connection.current?.append(result.value.speech, true);
      }
    }
  };

  const save = async (value: string) => {
    if (!selected || voiceProvider === "local") return;
    setBusy(true);
    setError("");
    const result = await configure({
      environmentId: selected.environmentId,
      input: { apiKey: value, provider: voiceProvider },
    });
    setKey("");
    setBusy(false);
    if (result._tag === "Success") {
      setConfiguration({
        environmentId: selected.environmentId,
        configured: result.value.configured,
        elevenLabsConfigured: result.value.elevenLabsConfigured,
        geminiConfigured: result.value.geminiConfigured,
        localConfigured: result.value.localConfigured,
      });
      announceVoiceKeyChanged();
    } else
      setError("Could not save the key. An administrator must configure voice on this machine.");
  };

  const saveCallProvider = async (choice: { instanceId: string; model: string } | null) => {
    if (!selected) return false;
    const result = await updateSettings({
      environmentId: EnvironmentId.make(selected.environmentId),
      input: {
        patch: {
          directorCallModel: choice && {
            instanceId: ProviderInstanceId.make(choice.instanceId),
            model: choice.model,
          },
        },
      },
    });
    if (result._tag !== "Success") return false;
    setConfiguration((now) =>
      now?.pieces?.model
        ? {
            ...now,
            pieces: {
              ...now.pieces,
              model: {
                ...now.pieces.model,
                ready: choice !== null,
                chosen: choice && ProviderInstanceId.make(choice.instanceId),
              },
            },
          }
        : now,
    );
    return true;
  };

  const stopWork = async () => {
    if (!selected || selected.kind === "director") return;
    setBusy(true);
    const result = await interrupt({
      environmentId: selected.environmentId,
      input: { threadId: selected.threadId },
    });
    setBusy(false);
    const msg =
      result._tag === "Success"
        ? "A stop request was accepted. Wait for the run status before confirming it stopped."
        : "Could not confirm that work stopped. Check the agent conversation.";
    appendTurn({ role: "assistant", text: msg });
    connection.current?.append(msg, true);
  };

  const promptDisabled =
    (!active && !configured && !work && !toDirector) ||
    (toDirector && state.phase === "connecting");
  const activeSuggestions =
    suggestions.length > 0 ? suggestions : toDirector ? DEFAULT_DIRECTOR_SUGGESTIONS : [];

  const latestTurn = turns.length > 0 ? turns[turns.length - 1] : null;
  /** Only the confirm button, under the whole question, says which change it answers. */
  const tapSuggestion = (prompt: string) =>
    sendPrompt(prompt, directedConfirmation.test(prompt) ? latestTurn?.pendingToken : undefined);
  /** Only a connection that keeps its words elsewhere needs its transcript shown. */
  const spokenOnly = voiceProvider === "openai" ? transcript.trim() : "";
  useEffect(() => {
    if (open && spokenOnly) spokenOnlyRef.current?.scrollIntoView({ block: "end" });
  }, [open, spokenOnly]);
  const answeredBy = pieces?.model?.local
    ? undefined
    : pieces?.model?.choices.find((item) => item.instanceId === pieces.model?.chosen)?.name;
  const sharedBrowser =
    toDirector && selected
      ? serverConfigs.get(EnvironmentId.make(selected.environmentId))?.settings.director2
          ?.sharedBrowser === true
      : false;

  const interruptSpeech = () => {
    setThinking(false);
    if (canCancelTurn && cancelDirectorTurn.current) return cancelDirectorTurn.current();
    if (interruptDirector.current) return interruptDirector.current(true);
    const call = connection.current;
    if (call && "interrupt" in call) call.interrupt();
  };
  const restartSound = () => {
    const call = connection.current;
    const playback = call && "resumeAudio" in call ? call.resumeAudio() : audio.current?.play();
    void playback?.catch(() =>
      setError("Audio playback is blocked. Check your browser’s sound permission."),
    );
    setSettingsOpen(false);
  };
  const finish = () => {
    if (work) {
      setTurns([]);
      setDraft("");
      observeWork.current = null;
      session.current = "";
    }
    setCallTarget(null);
    setOpen(false);
  };

  if (!target && !callTarget) return null;

  const talking = view.orb === "speaking" || view.orb === "listening";
  const callStart = !active && (
    <button
      type="button"
      data-voice-primary-cta=""
      disabled={!configured || (!toDirector && (!projection || detail.status !== "live"))}
      onClick={() => void start()}
    >
      <Phone size={17} aria-hidden />
      {state.seconds > 0 ? "Resume Call" : "Start Call"}
    </button>
  );

  return (
    <div data-voice-conversation="" data-voice-live={active ? "true" : "false"}>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <button
              type="button"
              data-voice-trigger=""
              data-voice-trigger-live={active ? "true" : "false"}
              aria-label={active ? `Call with ${callName}, ${view.label}` : "Talk to Your Agent"}
            />
          }
        >
          {active ? (
            <>
              <MeteredOrb phase={view.orb} size="mini" meter={meter} />
              {talking && <DirectorMiniEqualizer phase={view.orb} />}
              <span data-voice-pill-status="">{view.label}</span>
              {/* The open screen has the timer, so only one is ever on show. */}
              {!open && <span data-voice-pill-timer="">{formatCallDuration(state.seconds)}</span>}
            </>
          ) : (
            <>
              <Phone size={15} />
              <span data-voice-trigger-label="">{work ? "Director" : "Talk"}</span>
            </>
          )}
        </PopoverTrigger>

        <PopoverPopup
          width="auto"
          padding="none"
          align="end"
          variant="rounded"
          className="w-[min(440px,calc(100vw-2rem))]"
          // The screen itself takes focus, so opening it neither pops up a tooltip nor a keyboard.
          initialFocus={panel}
        >
          <section
            ref={panel}
            tabIndex={-1}
            data-voice-conversation-panel=""
            aria-label="Agent Voice Conversation"
          >
            <DirectorCallGlow light={view.light} meter={meter} />

            <header data-voice-header="">
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      data-voice-round-btn=""
                      aria-label={canFloat ? "Float Director Call" : "Minimize Call"}
                      onClick={() => setOpen(false)}
                    />
                  }
                >
                  {canFloat ? <PictureInPicture2 size={18} /> : <ChevronDown size={20} />}
                </TooltipTrigger>
                <TooltipPopup>{canFloat ? "Float Director Call" : "Minimize Call"}</TooltipPopup>
              </Tooltip>

              <div data-voice-header-copy="">
                <strong>{work ? "Director" : callName}</strong>
                {(active || voiceProvider !== "local") && state.seconds > 0 && (
                  <span data-voice-timer="">
                    {formatCallDuration(state.seconds)}
                    {voiceProvider === "elevenlabs" &&
                      ` · ${(state.characters ?? 0).toLocaleString()} Characters`}
                    {(voiceProvider === "openai" || voiceProvider === "gemini") &&
                      ` · ~$${((state.seconds / 60) * 0.05).toFixed(2)}`}
                  </span>
                )}
              </div>

              <div data-voice-header-controls="">
                {toDirector && agenda.length > 0 && (
                  <button
                    type="button"
                    data-voice-agenda-toggle=""
                    aria-label={`Open Agenda, ${agenda.length}`}
                    aria-expanded={agendaOpen}
                    onClick={() => {
                      setSettingsOpen(false);
                      setAgendaOpen((cur) => !cur);
                    }}
                  >
                    <ListChecks size={17} aria-hidden />
                    {agenda.length}
                  </button>
                )}
                <button
                  type="button"
                  data-voice-options-btn=""
                  aria-label="Call Options"
                  aria-expanded={settingsOpen}
                  onClick={() => {
                    setAgendaOpen(false);
                    setSettingsOpen((cur) => !cur);
                  }}
                >
                  <Ellipsis size={19} aria-hidden />
                </button>
                {!active && callTarget && (
                  <button type="button" data-voice-done-btn="" onClick={finish}>
                    Done
                  </button>
                )}
              </div>
            </header>

            <DirectorVoiceSettingsDrawer
              open={settingsOpen}
              onClose={() => setSettingsOpen(false)}
              voiceProvider={voiceProvider}
              onSelectProvider={(nextProvider) => {
                if (toDirector) {
                  setError("Director calls use this server’s own voice.");
                  return;
                }
                userPickedProvider.current = true;
                setVoiceProvider(nextProvider);
                setKey("");
                setError("");
                setTranscript("");
                setTurns([]);
                totalSeconds.current = 0;
                totalCharacters.current = 0;
                setState({ phase: "ended", message: "", seconds: 0, muted: false });
              }}
              prefs={prefs}
              onChangeVoiceId={(voiceId) => setPrefs((prev) => ({ ...prev, voiceId }))}
              onChangeSpeechSpeed={(speechSpeed) => setPrefs((prev) => ({ ...prev, speechSpeed }))}
              onPreviewVoice={(voiceId, speed) => void previewVoice(voiceId, speed)}
              previewingVoiceId={previewingVoiceId}
              onRestartSound={active && !textOnly ? restartSound : undefined}
              active={active || toDirector}
              busy={busy}
              configured={configured}
              toDirector={toDirector}
              answeredBy={answeredBy}
              onChangeAnsweredBy={() => {
                setSettingsOpen(false);
                setChangingProvider(true);
              }}
              apiKey={key}
              onChangeApiKey={setKey}
              onSaveApiKey={(val) => void save(val)}
            />

            {toDirector && agendaOpen && agenda.length > 0 && (
              <section data-voice-sheet="" data-voice-agenda="" aria-label="Open Agenda">
                <div data-voice-sheet-head="">
                  <strong>Open Agenda</strong>
                  <button
                    type="button"
                    data-voice-icon-btn=""
                    aria-label="Close Agenda"
                    onClick={() => setAgendaOpen(false)}
                  >
                    <X size={16} />
                  </button>
                </div>
                <ul>
                  {agenda.slice(0, 6).map((item) => (
                    <li key={item.id}>
                      <button
                        type="button"
                        onClick={() => {
                          setAgendaOpen(false);
                          executeScreenAction(item.action);
                        }}
                      >
                        <span>
                          <strong>
                            {item.urgent && (
                              <span data-voice-urgent-dot="" role="img" aria-label="Urgent" />
                            )}
                            {item.title}
                          </strong>
                          {item.detail && <small>{item.detail}</small>}
                        </span>
                        <ChevronRight size={17} aria-hidden />
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            <div data-voice-presence="">
              {/* One element throughout, so the animation never restarts and focus stays put. */}
              <button
                type="button"
                data-voice-orb-btn=""
                aria-label={canCancelTurn ? "Cancel This Request" : `Interrupt ${callName}`}
                aria-disabled={!canTapOrb}
                tabIndex={canTapOrb ? 0 : -1}
                onClick={canTapOrb ? interruptSpeech : undefined}
              >
                <MeteredOrb phase={view.orb} size="hero" meter={meter} />
              </button>
              <p data-voice-state={view.wrong ? "wrong" : ""} role="status">
                {talking && <DirectorMiniEqualizer phase={view.orb} />}
                <strong>{view.label}</strong>
                {view.hint && <span>{view.hint}</span>}
              </p>
            </div>

            <div data-voice-scroll="">
              {pieces && (changingProvider || !active) && (
                <DirectorCallSetup
                  key={`${selected?.environmentId}/${changingProvider}`}
                  pieces={pieces}
                  changing={changingProvider}
                  onSave={saveCallProvider}
                  onClose={() => setChangingProvider(false)}
                  onOpenProviders={() => {
                    setOpen(false);
                    void navigate({ to: "/settings/providers" });
                  }}
                />
              )}
              {work && (
                <div data-voice-card="" data-work-session="">
                  <button
                    type="button"
                    aria-label={`Open Session, ${callName}`}
                    onClick={() => sendPrompt("Open session")}
                  >
                    <strong>{callName}</strong>
                    <span role="status">
                      {currentActivity(work) ?? workStatus(work)} · Open Session
                    </span>
                  </button>
                  {(workStatus(work) === "Working" || workStatus(work) === "Waiting on You") && (
                    <button
                      type="button"
                      data-voice-text-btn=""
                      onClick={() => sendPrompt("Stop work")}
                    >
                      Stop Work
                    </button>
                  )}
                </div>
              )}

              {toDirector && active && triage && (
                <section data-voice-card="" data-voice-triage="" aria-label="Guided Review">
                  <button
                    type="button"
                    data-voice-triage-open=""
                    onClick={() => executeScreenAction(triage.item.action)}
                  >
                    <span>
                      <small>
                        Item {triage.index} of {triage.total}
                      </small>
                      <strong>{triage.item.title}</strong>
                    </span>
                    <ChevronRight size={17} aria-hidden />
                  </button>
                  <div>
                    <button type="button" data-voice-text-btn="" onClick={() => sendPrompt("skip")}>
                      Skip
                    </button>
                    <button type="button" data-voice-text-btn="" onClick={() => sendPrompt("next")}>
                      Next
                    </button>
                  </div>
                </section>
              )}

              {error && (
                <p role="alert" data-voice-note="wrong">
                  {error}
                </p>
              )}
              {active && !textOnly && voiceNote && (
                <p role="status" data-voice-note="">
                  {voiceNote === "device"
                    ? pieces?.speaking === "device"
                      ? "Using this device’s voice."
                      : "Using this device’s voice. The server’s voice can’t be reached."
                    : "The voice stopped. The rest of the answer is here in text."}
                </p>
              )}
              {active && notAnswered && (
                <p role="status" data-voice-note="" data-voice-quiet="">
                  {NOT_ANSWERED}
                </p>
              )}
              {!toDirector && configured === false && !settingsOpen && (
                <button
                  type="button"
                  data-voice-text-btn=""
                  data-voice-set-up=""
                  onClick={() => setSettingsOpen(true)}
                >
                  Set Up Voice
                </button>
              )}

              {/* Something was opened on screen, so the call offers to carry on from there. */}
              {toDirector && active && pendingCheckInLabel && (
                <div data-voice-card="" data-voice-checkin-banner="">
                  <span>Opened “{pendingCheckInLabel}”</span>
                  <button
                    type="button"
                    data-voice-text-btn=""
                    onClick={() => void triggerReturnCheckIn()}
                  >
                    Check Back In
                  </button>
                </div>
              )}

              {/* Things that may only be done on screen, never by voice */}
              {screenCard && (
                <section data-voice-card="" data-voice-screen-card="" aria-label={screenCard.title}>
                  <div data-voice-sheet-head="">
                    <strong>{screenCard.title}</strong>
                    <button
                      type="button"
                      data-voice-icon-btn=""
                      aria-label="Dismiss Card"
                      onClick={() => setScreenCard(null)}
                    >
                      <X size={16} />
                    </button>
                  </div>
                  <p>{screenCard.detail}</p>
                  <small>Finish this on screen. The call stays on.</small>
                </section>
              )}

              {!active && recap && (
                <section data-voice-card="" data-voice-recap="" aria-label="Last Call">
                  <div data-voice-sheet-head="">
                    <strong>Last Call · {formatCallDuration(recap.durationSec)}</strong>
                    <button
                      type="button"
                      data-voice-icon-btn=""
                      aria-label="Dismiss Last Call"
                      onClick={() => setRecap(null)}
                    >
                      <X size={16} />
                    </button>
                  </div>
                  <p>{recap.lastSummary}</p>
                  {recap.actionsOpened > 0 && <small>{recap.actionsOpened} opened on screen</small>}
                </section>
              )}

              <div data-voice-stream="" aria-live="polite">
                {turns.length === 0 && !spokenOnly && !recap && !choosingProvider && (
                  <p data-voice-empty-state="">
                    {work
                      ? "Try “Catch me up” or “Show preview.” Your computer asks before sharing an app."
                      : toDirector
                        ? "Ask what is running, go through what needs you, or have something opened on screen."
                        : `Talk or type while ${callName} works. Hanging up never stops the work.`}
                  </p>
                )}
                {spokenOnly && (
                  <div ref={spokenOnlyRef} data-voice-text="assistant">
                    {spokenOnly}
                  </div>
                )}
                {turns.map((turn, index) => (
                  <div
                    key={turn.id}
                    ref={index === turns.length - 1 ? lastTurnRef : undefined}
                    data-voice-turn={turn.role}
                  >
                    <div data-voice-text={turn.role}>{turn.text}</div>
                    {turn.actions?.map((action) => {
                      const k = actionKey(action);
                      const opened = openedActionKeys.has(k);
                      return (
                        <button
                          key={k}
                          type="button"
                          data-voice-card=""
                          data-voice-action-card=""
                          data-opened={opened ? "true" : "false"}
                          onClick={() => executeScreenAction(action)}
                        >
                          <span>
                            <strong>{action.label}</strong>
                            {action.detail && <small>{action.detail}</small>}
                          </span>
                          {opened ? (
                            <span data-voice-opened-badge="">
                              <Check size={14} aria-hidden /> Opened
                            </span>
                          ) : (
                            <ChevronRight size={17} aria-hidden />
                          )}
                        </button>
                      );
                    })}
                  </div>
                ))}
              </div>

              {active && !toDirector && !work && (
                <button
                  type="button"
                  data-voice-text-btn=""
                  disabled={busy}
                  onClick={() => void stopWork()}
                >
                  Stop Work
                </button>
              )}
            </div>

            {activeSuggestions.length > 0 && !thinking && !choosingProvider && (
              <div
                key={activeSuggestions.join("\n")}
                data-voice-suggestions=""
                role="group"
                aria-label="Suggested Prompts"
                onBlur={(event) => {
                  // Tabbing to a wrapped one scrolls it into view; put the first row back after.
                  if (!event.currentTarget.contains(event.relatedTarget))
                    event.currentTarget.scrollTop = 0;
                }}
              >
                {activeSuggestions.slice(0, 4).map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    data-voice-chip=""
                    disabled={promptDisabled}
                    onClick={() => tapSuggestion(prompt)}
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            )}

            <footer data-voice-bar="">
              {active && !textOnly && (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        data-voice-round-btn=""
                        data-voice-mute-btn=""
                        aria-label={state.muted ? "Unmute" : "Mute"}
                        aria-pressed={state.muted}
                        disabled={state.phase !== "connected"}
                        onClick={() => connection.current?.mute(!state.muted)}
                      />
                    }
                  >
                    {state.muted ? <MicOff size={20} /> : <Mic size={20} />}
                  </TooltipTrigger>
                  <TooltipPopup>{state.muted ? "Unmute" : "Mute"}</TooltipPopup>
                </Tooltip>
              )}
              <form
                data-voice-composer=""
                onSubmit={(e) => {
                  e.preventDefault();
                  sendPrompt(draft);
                }}
              >
                <input
                  type="text"
                  value={draft}
                  disabled={promptDisabled}
                  onChange={(e) => setDraft(e.target.value)}
                  placeholder={
                    !active
                      ? "Message"
                      : textOnly || state.muted || view.wrong
                        ? "Type a message"
                        : "Ask or just talk"
                  }
                  aria-label={`Message ${callName}`}
                />
                {draft.trim() && (
                  <button
                    type="submit"
                    data-voice-send-btn=""
                    aria-label="Send Message"
                    disabled={promptDisabled}
                  >
                    <ArrowUp size={18} strokeWidth={2.4} />
                  </button>
                )}
              </form>
              {sharedBrowser && selected && (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        data-voice-round-btn=""
                        data-voice-browser-btn=""
                        aria-label="Shared Browser"
                        onClick={() => {
                          openComputerLiveView(
                            EnvironmentId.make(selected.environmentId),
                            SHARED_BROWSER_AGENT_ID,
                          );
                          setOpen(false);
                        }}
                      />
                    }
                  >
                    <Monitor size={20} />
                  </TooltipTrigger>
                  <TooltipPopup>Shared Browser</TooltipPopup>
                </Tooltip>
              )}
              {callStart || (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        data-voice-end-btn=""
                        aria-label="Hang Up"
                        disabled={state.phase === "closing"}
                        onClick={() => {
                          if (directorEnd.current) directorEnd.current();
                          else connection.current?.end();
                        }}
                      />
                    }
                  >
                    <Phone size={22} fill="currentColor" strokeWidth={0} />
                  </TooltipTrigger>
                  <TooltipPopup>Hang Up</TooltipPopup>
                </Tooltip>
              )}
            </footer>
          </section>
        </PopoverPopup>
      </Popover>

      {/* Mute stays one press away in the top bar while the call screen is closed. */}
      {active && !textOnly && !open && (
        <button
          type="button"
          data-voice-pill-quick-mute=""
          data-muted={state.muted ? "true" : "false"}
          aria-label={state.muted ? "Unmute Call" : "Mute Call"}
          disabled={state.phase !== "connected"}
          onClick={() => connection.current?.mute(!state.muted)}
        >
          {state.muted ? <MicOff size={13} /> : <Mic size={13} />}
        </button>
      )}

      <audio ref={audio} hidden />
    </div>
  );
}
