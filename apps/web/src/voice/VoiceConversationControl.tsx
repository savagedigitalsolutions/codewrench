import { createElevenConnection } from "./elevenConnection";
import { createGeminiLiveConnection } from "./geminiLiveConnection";
import { createLocalVoiceConnection } from "./localConnection";
import { Popover, PopoverTrigger, PopoverPopup } from "../components/ui/popover";
import { createVoiceWorkObserver } from "@t3tools/client-runtime/voice-conversation/work-updates";
import { createDirectorNoticeObserver } from "@t3tools/client-runtime/voice-conversation/director-notices";
import { serverEnvironment } from "../state/server";
import { useEnvironmentQuery } from "../state/query";
import { OPEN_VOICE_CONVERSATION, sameVoiceTarget, type VoiceTarget } from "./voiceActions";
import { randomUUID } from "../lib/utils";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import {
  CommandId,
  MessageId,
  ThreadId,
  type VoiceDirectorAgendaItem,
  type VoiceDirectorScreenAction,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { Phone, PhoneOff, Mic, MicOff, X, ExternalLink } from "lucide-react";
import { NO_VOICE_KEY_MESSAGE, announceVoiceKeyChanged, voiceCommands } from "./voiceKeyStatus";
import { createVoiceConversationProtocol } from "@t3tools/client-runtime/voice-conversation/protocol";
import { useAtomCommand } from "../state/use-atom-command";
import { threadEnvironment, useEnvironmentThread } from "../state/threads";
import { createLiveConnection, type VoiceConnectionState } from "./liveConnection";
import { setDirectorCallLive } from "./directorCallLive";
import "./voiceConversation.css";

const commands = voiceCommands;
type Target = VoiceTarget;

/**
 * Mounted in the shell so changing tabs never ends a call or changes its recipient. A thread call
 * sends each request to that agent's thread; a Director call answers board questions from the
 * board and sends everything else to the Director agent's own thread.
 */
export function VoiceConversationControl({ target }: { target: Target | null }) {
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
  } | null>(null);
  const [voiceProvider, setVoiceProvider] = useState<"local" | "elevenlabs" | "openai" | "gemini">(
    "local",
  );
  const userPickedProvider = useRef(false);
  const totalCharacters = useRef(0);
  const [key, setKey] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [autoResume, setAutoResume] = useState(false);
  const totalSeconds = useRef(0);
  const [transcript, setTranscript] = useState("");
  const [state, setState] = useState<VoiceConnectionState>({
    phase: "ended",
    message: "",
    seconds: 0,
    muted: false,
  });
  const selected = callTarget ?? target;
  const toDirector = selected?.kind === "director";
  const directorThreadId =
    directorThread && directorThread.environmentId === selected?.environmentId
      ? directorThread.threadId
      : null;
  const conversationThreadId = toDirector ? directorThreadId : (selected?.threadId ?? null);
  const callName = toDirector ? (directorThread?.name ?? "Director") : selected?.name;
  const configured =
    configuration && configuration.environmentId === selected?.environmentId
      ? voiceProvider === "local"
        ? configuration.localConfigured
        : voiceProvider === "elevenlabs"
          ? configuration.elevenLabsConfigured
          : voiceProvider === "gemini"
            ? configuration.geminiConfigured
            : configuration.configured
      : null;
  const detail = useEnvironmentThread(selected?.environmentId ?? null, conversationThreadId);
  const projection = Option.getOrNull(detail.data);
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
  const session = useRef("");
  const savedDialogue = useRef({ recipient: "", text: "" });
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
  const localTranscribe = useAtomCommand(commands.localTranscribe, {
    reportFailure: false,
    reportDefect: false,
  });
  const localSpeak = useAtomCommand(commands.localSpeak, {
    reportFailure: false,
    reportDefect: false,
  });
  /** A request the voice refused (spending, deleting, client sends, secrets): finish it here. */
  const navigate = useNavigate();
  const [screenCard, setScreenCard] = useState<{ title: string; detail: string } | null>(null);
  const [agenda, setAgenda] = useState<readonly VoiceDirectorAgendaItem[]>([]);
  const [screenActions, setScreenActions] = useState<readonly VoiceDirectorScreenAction[]>([]);
  const [awaitingYes, setAwaitingYes] = useState(false);

  const executeScreenAction = (action: VoiceDirectorScreenAction, envId?: string | null) => {
    const resolvedEnvId = envId ?? selected?.environmentId ?? null;
    const resolvedThreadId = action.threadId ?? directorThreadId ?? null;
    switch (action.kind) {
      case "open_provider_auth":
        void navigate({ to: "/settings/providers" });
        return;
      case "open_sign_in":
      case "open_visual":
        if (action.url) {
          window.open(action.url, "_blank", "noopener,noreferrer");
        }
        if (resolvedEnvId && resolvedThreadId) {
          void navigate({
            to: "/$environmentId/$threadId",
            params: { environmentId: resolvedEnvId, threadId: resolvedThreadId },
          });
        }
        return;
      case "open_thread":
        if (resolvedEnvId && resolvedThreadId) {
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
        void navigate({ to: "/" });
        return;
    }
  };
  const noticeBoard = useRef<ReturnType<typeof createDirectorNoticeObserver> | null>(null);
  const dispatch = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  const interrupt = useAtomCommand(threadEnvironment.interruptTurn, { reportFailure: false });
  const active =
    state.phase === "connected" || state.phase === "connecting" || state.phase === "closing";
  const board = useEnvironmentQuery(
    toDirector && active && selected
      ? serverEnvironment.directorBoardLive({ environmentId: selected.environmentId, input: {} })
      : null,
  ).data;
  // While a Director call is live, finished work and new questions are mentioned at the next pause.
  useEffect(() => {
    if (state.phase !== "connected" || !board) return;
    if (!noticeBoard.current) {
      noticeBoard.current = createDirectorNoticeObserver(board);
      return;
    }
    for (const notice of noticeBoard.current(board))
      connection.current?.append(`Board update: ${notice}`, true);
  }, [board, state.phase]);
  // The Director's avatar shows it speaking while a call to it is connected.
  const liveDirectorEnvironment =
    toDirector && state.phase === "connected" ? (selected?.environmentId ?? null) : null;
  useEffect(() => {
    setDirectorCallLive(liveDirectorEnvironment);
    return () => setDirectorCallLive(null);
  }, [liveDirectorEnvironment]);
  useEffect(
    () => () => {
      session.current = "";
      connection.current?.dispose();
    },
    [],
  );
  useEffect(() => {
    const show = (event: Event) => {
      const requested = (event as CustomEvent<VoiceTarget>).detail;
      if (!active) {
        setCallTarget(requested);
        setError("");
      } else if (!sameVoiceTarget(requested, callTarget))
        setError("End this call before calling another agent.");
      setOpen(true);
    };
    window.addEventListener(OPEN_VOICE_CONVERSATION, show);
    return () => window.removeEventListener(OPEN_VOICE_CONVERSATION, show);
  }, [active, callTarget]);
  const selectedEnvironmentId = selected?.environmentId;
  useEffect(() => {
    if (!open || !selectedEnvironmentId) return;
    let cancelled = false;
    void status({ environmentId: selectedEnvironmentId, input: {} }).then((result) => {
      if (cancelled) return;
      if (result._tag === "Success") {
        setConfiguration({
          environmentId: selectedEnvironmentId,
          configured: result.value.configured,
          elevenLabsConfigured: result.value.elevenLabsConfigured,
          geminiConfigured: result.value.geminiConfigured,
          localConfigured: result.value.localConfigured,
        });
        if (!userPickedProvider.current && !result.value.localConfigured) {
          if (result.value.geminiConfigured) setVoiceProvider("gemini");
          else if (result.value.elevenLabsConfigured) setVoiceProvider("elevenlabs");
          else if (result.value.configured) setVoiceProvider("openai");
        }
      } else setError("Voice is unavailable on this machine. Update its server or reconnect.");
    });
    return () => {
      cancelled = true;
    };
  }, [open, selectedEnvironmentId, status]);

  useEffect(() => {
    if (state.phase !== "connected" || !projection) return;
    if (!observeWork.current) {
      observeWork.current = createVoiceWorkObserver(projection, {
        speakProgress: voiceProvider === "elevenlabs" || voiceProvider === "local",
      });
      return;
    }
    for (const update of observeWork.current(projection)) {
      connection.current?.append(update.text, update.speak);
    }
  }, [projection, state.phase, voiceProvider]);

  const start = async () => {
    if (!selected || !audio.current || active || (!toDirector && !projection)) return;
    const recipient = selected;
    const recipientKey = `${recipient.environmentId}/${recipient.kind ?? "thread"}/${recipient.threadId ?? ""}/${voiceProvider}`;
    const generation = randomUUID();
    let threadId = recipient.threadId ?? null;
    let name = recipient.name;
    let openingBriefing = "";
    if (recipient.kind === "director") {
      const opened = await directorTurn({
        environmentId: recipient.environmentId,
        input: { callId: generation, action: "start" },
      });
      if (opened._tag === "Failure") {
        setError(
          "Could not reach the Director. Check that calling the Director is switched on in Settings.",
        );
        return;
      }
      threadId = opened.value.directorThreadId;
      name = opened.value.directorName;
      openingBriefing = opened.value.speech.trim();
      setAgenda(opened.value.agenda ?? []);
      setScreenActions(opened.value.actions ?? []);
      setDirectorThread({ environmentId: recipient.environmentId, threadId, name });
    } else {
      setAgenda([]);
      setScreenActions([]);
    }
    if (savedDialogue.current.recipient !== recipientKey) {
      totalSeconds.current = 0;
      totalCharacters.current = 0;
    }
    const priorDialogue =
      savedDialogue.current.recipient === recipientKey ? savedDialogue.current.text : "";
    setCallTarget(recipient);
    setError("");
    setTranscript("");
    session.current = generation;
    // A Director call may start before the Director's thread has loaded; the effect below then
    // takes its first copy as the baseline, so only replies after this point are spoken.
    if (!autoResume)
      observeWork.current =
        projection && projection.thread.id === threadId
          ? createVoiceWorkObserver(projection, {
              speakProgress: voiceProvider === "elevenlabs" || voiceProvider === "local",
            })
          : null;
    const submit = (delegationId: string, context: string) => {
      const current = latest.current;
      if (session.current !== generation) return;
      if (!current || threadId === null || current.thread.id !== threadId) {
        connection.current?.append(
          threadId === null
            ? "I can answer questions about the board on this call. To ask the Director for anything else, choose an agent to plan for it in the Agents tab."
            : "I could not open the Director's conversation. Please check it on screen.",
          true,
          delegationId,
        );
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
        connection.current?.append(
          result._tag === "Success"
            ? "The request was accepted by the agent. It may be running or queued. This is not a completed result."
            : "I could not confirm that the request started. Please check the thread before trying again.",
          result._tag !== "Success",
          delegationId,
        );
      });
    };
    // Director calls use only the board service so unsupported speech cannot bypass confirmation.
    const heard = (delegationId: string, context: string, speech: string) => {
      if (recipient.kind !== "director") return submit(delegationId, context);
      void directorTurn({
        environmentId: recipient.environmentId,
        input: { callId: generation, action: "utterance", text: speech.slice(-4000) },
      }).then((result) => {
        if (session.current !== generation) return;
        if (result._tag === "Failure")
          connection.current?.append(
            "I could not reach the board just now. Please check the Agents tab.",
            true,
            delegationId,
          );
        else if (result.value.handled) {
          setAwaitingYes(result.value.pending);
          if (result.value.agenda) setAgenda(result.value.agenda);
          if (result.value.actions) setScreenActions(result.value.actions);
          if (result.value.screen) {
            setScreenCard(result.value.screen);
            setOpen(true);
          }
          const autoAction = result.value.actions?.find((entry) => entry.autoOpen);
          if (autoAction) {
            executeScreenAction(autoAction, recipient.environmentId);
          }
          connection.current?.append(result.value.speech, true, delegationId);
        } else {
          if (result.value.agenda) setAgenda(result.value.agenda);
          if (result.value.actions) setScreenActions(result.value.actions);
          connection.current?.append(
            result.value.speech.trim() ||
              "Tell me what you want to check or open on screen, like sign-ins, visuals, or open decisions.",
            true,
            delegationId,
          );
        }
      });
    };
    const protocol = createVoiceConversationProtocol(heard);
    const previousSeconds = totalSeconds.current;
    const previousCharacters = totalCharacters.current;
    let saved = false;
    const onState = (next: VoiceConnectionState) => {
      if (session.current !== generation) return;
      // Save the call's transcript and summary on the Director's timeline once it ends.
      if (
        recipient.kind === "director" &&
        !saved &&
        (next.phase === "ended" || next.phase === "error")
      ) {
        saved = true;
        setAwaitingYes(false);
        void directorTurn({
          environmentId: recipient.environmentId,
          input: {
            callId: generation,
            action: "end",
            transcript: (voiceProvider === "local" ||
            voiceProvider === "elevenlabs" ||
            voiceProvider === "gemini"
              ? elevenTranscript
              : protocol.transcript()
            ).slice(-20000),
          },
        });
      }
      totalSeconds.current = previousSeconds + next.seconds;
      totalCharacters.current = previousCharacters + (next.characters ?? 0);
      setState({ ...next, seconds: totalSeconds.current, characters: totalCharacters.current });
    };
    const onExpired = () => {
      if (session.current === generation) setAutoResume(true);
    };
    let elevenTranscript = priorDialogue;
    noticeBoard.current = null;
    setScreenCard(null);
    setAwaitingYes(false);
    const live =
      voiceProvider === "local"
        ? createLocalVoiceConnection({
            muted: autoResume && state.muted,
            onState,
            transcribe: async (audioBase64, sampleRate) => {
              const result = await localTranscribe({
                environmentId: recipient.environmentId,
                input: { audioBase64, sampleRate },
              });
              if (result._tag === "Failure")
                throw new Error("Could not transcribe speech with local Faster-Whisper.");
              return result.value.text;
            },
            speak: async (text) => {
              const result = await localSpeak({
                environmentId: recipient.environmentId,
                input: { text },
              });
              if (result._tag === "Failure")
                throw new Error("Could not synthesize speech with local Kokoro TTS.");
              return result.value;
            },
            onUtterance: (id, text) => heard(id, `New user speech:\n${text}`, text),
            onTranscript: (role, text) => {
              if (session.current !== generation) return;
              elevenTranscript = `${elevenTranscript}\n${role}: ${text}`.slice(-8000);
              setTranscript(elevenTranscript);
              savedDialogue.current = { recipient: recipientKey, text: elevenTranscript };
            },
          })
        : voiceProvider === "gemini"
          ? createGeminiLiveConnection({
              agentName: name,
              target: recipient.kind === "director" ? "director" : "thread",
              muted: autoResume && state.muted,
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
                void heard(randomUUID(), `New user speech:\n${text}`, text);
              },
              onAssistantTranscript: (text) => {
                if (session.current !== generation) return;
                elevenTranscript = `${elevenTranscript}\n${name}: ${text}`.slice(-8000);
                setTranscript(elevenTranscript);
                savedDialogue.current = { recipient: recipientKey, text: elevenTranscript };
              },
            })
          : voiceProvider === "elevenlabs"
            ? createElevenConnection({
                muted: autoResume && state.muted,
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
                },
              })
            : createLiveConnection({
                muted: autoResume && state.muted,
                onExpired: () => {
                  if (session.current === generation) setAutoResume(true);
                },
                audio: audio.current,
                negotiate: async (sdp) => {
                  const result = await create({
                    environmentId: recipient.environmentId,
                    input: {
                      sdp,
                      agentName: name,
                      target: recipient.kind === "director" ? "director" : "thread",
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
                      recipient.kind === "director"
                        ? `You are on a call with the owner as the Director, ${name}. Recent Director conversation, for context only:\n${recent ?? "No previous messages."}`
                        : `Current agent: ${name}. Recent work, for context only:\n${recent ?? "No previous messages."}`,
                    );
                  }
                },
              });
    connection.current?.dispose();
    connection.current = live;
    await live.start();
    if (session.current === generation && openingBriefing) {
      live.append(openingBriefing, true);
    }
  };
  const resumeExpired = useEffectEvent(() => {
    void start();
  });
  useEffect(() => {
    if (!autoResume || active) return;
    setAutoResume(false);
    resumeExpired();
  }, [autoResume, active]);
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
  const stopWork = async () => {
    if (!selected || selected.kind === "director") return;
    setBusy(true);
    const result = await interrupt({
      environmentId: selected.environmentId,
      input: { threadId: selected.threadId },
    });
    setBusy(false);
    connection.current?.append(
      result._tag === "Success"
        ? "A stop request was accepted. Wait for the run status before confirming it stopped."
        : "Could not confirm that work stopped. Check the agent conversation.",
      true,
    );
  };
  if (!target && !callTarget) return null;
  return (
    <div data-voice-conversation="">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <button
              type="button"
              aria-label={active ? `Call with ${callName}` : "Talk to your agent"}
            />
          }
        >
          <Phone size={15} />
          {active ? "In call" : "Talk"}
        </PopoverTrigger>
        <PopoverPopup width="lg" align="end">
          <section data-voice-conversation-panel="" aria-label="Agent voice conversation">
            <header>
              <strong>{callName}</strong>
              <button
                type="button"
                aria-label="Minimize voice panel"
                onClick={() => setOpen(false)}
              >
                <X size={16} />
              </button>
            </header>
            <label htmlFor="voice-provider">Voice provider</label>
            <select
              id="voice-provider"
              value={voiceProvider}
              disabled={active || busy}
              onChange={(event) => {
                userPickedProvider.current = true;
                setVoiceProvider(
                  event.target.value as "local" | "elevenlabs" | "openai" | "gemini",
                );
                setKey("");
                setError("");
                setTranscript("");
                totalSeconds.current = 0;
                totalCharacters.current = 0;
                setState({ phase: "ended", message: "", seconds: 0, muted: false });
              }}
            >
              <option value="local">Local Voice (Kokoro GPU + Whisper · Free)</option>
              <option value="gemini">Gemini Live (2.5 Flash Native Audio)</option>
              <option value="elevenlabs">ElevenLabs V4 Turbo</option>
              <option value="openai">GPT-Live-1</option>
            </select>
            <p>
              {toDirector
                ? "Ask what is running, what is blocked, or how any piece of work is going."
                : "Talk while your agent works."}{" "}
              Speaking interrupts playback; stopping work is a separate action.{" "}
              {voiceProvider === "local"
                ? "Audio stays private on this machine."
                : `Audio is sent to ${
                    voiceProvider === "elevenlabs"
                      ? "ElevenLabs"
                      : voiceProvider === "gemini"
                        ? "Google Gemini Live"
                        : "OpenAI"
                  }.`}
            </p>
            <p data-voice-price="">
              {voiceProvider === "local"
                ? "Kokoro GPU speech + Faster-Whisper listening · $0/min · runs locally on this machine."
                : voiceProvider === "elevenlabs"
                  ? "V4 Turbo speech + Scribe realtime listening + your existing agent. Standard rates: $0.04/1,000 spoken characters and $0.39/hour listening; plan pricing and promotions vary. Muting keeps the connection open and billed."
                  : voiceProvider === "gemini"
                    ? "Gemini 2.5 Flash Native Audio Live API · ephemeral session token + spoken approvals. Muting keeps the connection open and billed."
                    : "GPT-Live-1 · $0.05/min + agent usage. Muting keeps the connection open and billed."}
            </p>
            {error && <p role="alert">{error}</p>}
            {configured === false && voiceProvider === "local" && (
              <p role="alert">
                Local voice services (Kokoro TTS on :8880 and Faster-Whisper STT on :11440) were not
                detected on this machine. Start them or choose another voice provider.
              </p>
            )}
            {configured === false && voiceProvider !== "local" && toDirector && (
              <p role="alert">{NO_VOICE_KEY_MESSAGE}</p>
            )}
            {configured === false && voiceProvider !== "local" && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void save(key);
                }}
              >
                <label htmlFor="voice-api-key">
                  {voiceProvider === "elevenlabs"
                    ? "ElevenLabs"
                    : voiceProvider === "gemini"
                      ? "Gemini"
                      : "OpenAI"}{" "}
                  API key
                </label>
                <input
                  id="voice-api-key"
                  type="password"
                  autoComplete="off"
                  value={key}
                  onChange={(e) => setKey(e.target.value)}
                  placeholder="Saved securely on this machine"
                />
                <button type="submit" disabled={busy || !key.trim()}>
                  Connect Voice
                </button>
              </form>
            )}
            <p role="status">
              {awaitingYes && active ? "Waiting for your spoken yes. " : ""}
              {state.message}
            </p>
            {screenCard && (
              <section data-voice-screen-card="" aria-label={screenCard.title}>
                <strong>{screenCard.title}</strong>
                <p>{screenCard.detail}</p>
                <p>Finish this directly on screen while the call stays live.</p>
                <button type="button" onClick={() => setScreenCard(null)}>
                  Dismiss
                </button>
              </section>
            )}
            {toDirector && active && screenActions.length > 0 && (
              <section data-voice-screen-actions="" aria-label="Open on screen">
                <strong>Open on screen</strong>
                <div>
                  {screenActions.map((action) => (
                    <button
                      key={`${action.kind}:${action.label}:${action.itemId ?? action.threadId ?? action.url ?? ""}`}
                      type="button"
                      onClick={() => executeScreenAction(action)}
                    >
                      <span>{action.label}</span>
                      <ExternalLink size={13} />
                    </button>
                  ))}
                </div>
              </section>
            )}
            {toDirector && active && agenda.length > 0 && (
              <section data-voice-agenda="" aria-label="Open agenda">
                <strong>Open agenda ({agenda.length})</strong>
                <ul>
                  {agenda.slice(0, 5).map((item) => (
                    <li key={item.id}>
                      <div>
                        <span>{item.title}</span>
                        {item.detail && <small>{item.detail}</small>}
                      </div>
                      <button type="button" onClick={() => executeScreenAction(item.action)}>
                        Open
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}
            {state.seconds > 0 && (
              <p data-voice-price="">
                {Math.floor(state.seconds / 60)}:
                {String(Math.floor(state.seconds % 60)).padStart(2, "0")}
                {voiceProvider === "local"
                  ? " · Local voice ($0)"
                  : voiceProvider === "elevenlabs"
                    ? ` · ${(state.characters ?? 0).toLocaleString()} characters sent for speech`
                    : ` · Voice approximately $${((state.seconds / 60) * 0.05).toFixed(2)}`}
              </p>
            )}
            <div data-voice-conversation-actions="">
              {!active && configured && (
                <button
                  type="button"
                  disabled={!toDirector && (!projection || detail.status !== "live")}
                  onClick={() => void start()}
                >
                  <Phone size={15} />
                  {state.seconds ? "Resume Conversation" : "Start Conversation"}
                </button>
              )}
              {active && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      const call = connection.current;
                      const playback =
                        call && "resumeAudio" in call ? call.resumeAudio() : audio.current?.play();
                      void playback?.catch(() =>
                        setError(
                          "Audio playback is blocked. Check your browser’s sound permission.",
                        ),
                      );
                    }}
                  >
                    Play Audio
                  </button>
                  <button
                    type="button"
                    disabled={state.phase !== "connected"}
                    onClick={() => connection.current?.mute(!state.muted)}
                  >
                    {state.muted ? <MicOff size={15} /> : <Mic size={15} />}
                    {state.muted ? "Unmute" : "Mute"}
                  </button>
                  <button
                    type="button"
                    disabled={state.phase === "closing"}
                    onClick={() => connection.current?.end()}
                  >
                    <PhoneOff size={15} />
                    End Call
                  </button>
                  {!toDirector && (
                    <button type="button" disabled={busy} onClick={() => void stopWork()}>
                      Stop Agent Work
                    </button>
                  )}
                </>
              )}
            </div>
            {transcript && (
              <details>
                <summary>Conversation Transcript</summary>
                <pre>{transcript}</pre>
              </details>
            )}
            {configured && !active && voiceProvider !== "local" && (
              <button type="button" disabled={busy} onClick={() => void save("")}>
                Disconnect Voice Key
              </button>
            )}
            {callTarget && !active && (
              <button
                type="button"
                onClick={() => {
                  setCallTarget(null);
                  setOpen(false);
                }}
              >
                Done
              </button>
            )}
          </section>
        </PopoverPopup>
      </Popover>
      <audio ref={audio} hidden />
    </div>
  );
}
