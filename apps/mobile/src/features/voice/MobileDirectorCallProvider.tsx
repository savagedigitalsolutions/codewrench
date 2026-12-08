import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { createVoiceConversationAtoms } from "@t3tools/client-runtime/state/voice-conversation";
import { createDirectorNoticeObserver } from "@t3tools/client-runtime/voice-conversation/director-notices";
import {
  ThreadId,
  type EnvironmentId,
  type VoiceDirectorAgendaItem,
  type VoiceDirectorReply,
  type VoiceDirectorScreenAction,
} from "@t3tools/contracts";
import { useNavigation } from "@react-navigation/native";
import {
  RecordingPresets,
  createAudioPlayer,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  setIsAudioActiveAsync,
  useAudioRecorder,
  type AudioPlayer,
} from "expo-audio";
import * as Crypto from "expo-crypto";
import { File, Paths } from "expo-file-system";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import * as Speech from "expo-speech";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { getLocalVoiceTranscriber } from "../../native/voiceTranscription";
import { useAtomCommand } from "../../state/use-atom-command";
import { openBrowserTab } from "../browser/browserActions";
import { useDirectorBoard } from "../director/useDirector";
import { normalizeVoiceInputDecibels } from "../voice-input/voiceInputMetering";
import {
  MobileDirectorCallContext,
  type MobileDirectorCallContextValue,
  type MobileDirectorCallPhase,
  type MobileDirectorTranscriptLine,
} from "./mobileDirectorCallContext";

export {
  MobileDirectorCallContext,
  useMobileDirectorCall,
  type MobileDirectorCallContextValue,
  type MobileDirectorCallPhase,
  type MobileDirectorTranscriptLine,
} from "./mobileDirectorCallContext";

const voiceCommands = createVoiceConversationAtoms(connectionAtomRuntime);

const RECORDING_OPTIONS = {
  ...RecordingPresets.HIGH_QUALITY,
  isMeteringEnabled: true,
};

const VAD_POLL_INTERVAL_MS = 90;
const VAD_SPEECH_THRESHOLD_DB = -36;
const VAD_SILENCE_FINISH_MS = 1400;
const VAD_INITIAL_TIMEOUT_MS = 9000;
const VAD_MAX_TURN_MS = 22000;
const CONNECT_RETRY_ATTEMPTS = 12;
const CONNECT_RETRY_DELAY_MS = 600;

interface ActiveCallRefState {
  readonly callId: string;
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

const KEEP_AWAKE_TAG = "mobile-director-voice-call";

function safeDeleteFile(uri: string | null | undefined) {
  if (!uri) return;
  try {
    new File(uri).delete();
  } catch {
    // Best-effort cleanup of temp audio clip.
  }
}

function formatFailure(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim().length > 0) return err.message;
  if (typeof err === "string" && err.trim().length > 0) return err;
  return fallback;
}

function isConnectionNotReadyMessage(message: string): boolean {
  return /connect to this machine first/i.test(message);
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function MobileDirectorCallProvider({ children }: { readonly children: ReactNode }) {
  const navigation = useNavigation<any>();
  const directorCommand = useAtomCommand(voiceCommands.director);
  const localTranscribeCommand = useAtomCommand(voiceCommands.localTranscribe);
  const localSpeakCommand = useAtomCommand(voiceCommands.localSpeak);

  const [active, setActive] = useState(false);
  const [minimized, setMinimized] = useState(false);
  const [phase, setPhase] = useState<MobileDirectorCallPhase>("idle");
  const [environmentId, setEnvironmentId] = useState<EnvironmentId | null>(null);
  const [environmentLabel, setEnvironmentLabel] = useState<string | null>(null);
  const [usingLocalVoice, setUsingLocalVoice] = useState(true);
  const [handsFree, setHandsFree] = useState(true);
  const [audioLevel, setAudioLevel] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [screen, setScreen] = useState<VoiceDirectorReply["screen"] | null>(null);
  const [lines, setLines] = useState<ReadonlyArray<MobileDirectorTranscriptLine>>([]);
  const [agenda, setAgenda] = useState<ReadonlyArray<VoiceDirectorAgendaItem>>([]);
  const [actions, setActions] = useState<ReadonlyArray<VoiceDirectorScreenAction>>([]);

  const directorName = "Director";

  const activeCallRef = useRef<ActiveCallRefState | null>(null);
  const handsFreeRef = useRef(handsFree);
  const phaseRef = useRef<MobileDirectorCallPhase>(phase);
  useEffect(() => {
    handsFreeRef.current = handsFree;
  }, [handsFree]);
  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  const playerRef = useRef<AudioPlayer | null>(null);
  const playerClipUriRef = useRef<string | null>(null);
  const speechGenerationRef = useRef(0);
  const vadTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const isRecordingRef = useRef(false);
  const isFinishingRecordingRef = useRef(false);
  const startListeningRef = useRef<() => Promise<void>>(async () => {});

  const recorder = useAudioRecorder(RECORDING_OPTIONS);

  const appendLine = useCallback((who: "You" | "Director", text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    setLines((prev) => [
      ...prev.slice(-60),
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        who,
        text: trimmed,
      },
    ]);
  }, []);

  const clearVadTimer = useCallback(() => {
    if (vadTimerRef.current !== null) {
      clearInterval(vadTimerRef.current);
      vadTimerRef.current = null;
    }
  }, []);

  const stopPlayback = useCallback(() => {
    speechGenerationRef.current += 1;
    try {
      Speech.stop();
    } catch {
      // Ignore speech stop errors.
    }
    const player = playerRef.current;
    playerRef.current = null;
    if (player) {
      try {
        player.pause();
      } catch {
        // Ignore pause errors.
      }
      try {
        player.remove();
      } catch {
        // Ignore player removal errors.
      }
    }
    safeDeleteFile(playerClipUriRef.current);
    playerClipUriRef.current = null;
  }, []);

  const stopRecordingRaw = useCallback(async (): Promise<string | null> => {
    clearVadTimer();
    setAudioLevel(0);
    if (!isRecordingRef.current) return null;
    isRecordingRef.current = false;
    try {
      await recorder.stop();
      return recorder.uri ?? null;
    } catch {
      return null;
    }
  }, [clearVadTimer, recorder]);

  const speakText = useCallback(
    async (text: string, opts?: { readonly resumeListeningAfter?: boolean }): Promise<void> => {
      const trimmed = text.trim();
      const call = activeCallRef.current;
      if (!trimmed || !call) return;

      stopPlayback();
      const generation = speechGenerationRef.current;
      setPhase("speaking");

      try {
        await setAudioModeAsync({
          allowsRecording: false,
          playsInSilentMode: true,
          shouldPlayInBackground: false,
          interruptionMode: "doNotMix",
        });
      } catch {
        // Best-effort playback audio mode.
      }

      let spokeWithLocal = false;
      try {
        const res = await localSpeakCommand({
          environmentId: call.environmentId,
          input: { text: trimmed, format: "wav" },
        });
        if (speechGenerationRef.current !== generation || activeCallRef.current !== call) {
          return;
        }
        if (res._tag === "Success" && res.value.audioBase64) {
          setUsingLocalVoice(true);
          const clipName = `director-tts-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.wav`;
          const clipFile = new File(Paths.cache, clipName);
          clipFile.write(res.value.audioBase64, { encoding: "base64" });
          playerClipUriRef.current = clipFile.uri;

          await new Promise<void>((resolve) => {
            if (speechGenerationRef.current !== generation || activeCallRef.current !== call) {
              resolve();
              return;
            }
            const player = createAudioPlayer({ uri: clipFile.uri }, { updateInterval: 120 });
            playerRef.current = player;
            let settled = false;
            const safetyMs = Math.max(4500, Math.min(45000, trimmed.length * 140));
            const safetyTimer = setTimeout(() => done(), safetyMs);
            const done = () => {
              if (settled) return;
              settled = true;
              clearTimeout(safetyTimer);
              try {
                sub.remove();
              } catch {
                // Ignore.
              }
              if (playerRef.current === player) {
                playerRef.current = null;
              }
              try {
                player.remove();
              } catch {
                // Ignore.
              }
              safeDeleteFile(clipFile.uri);
              if (playerClipUriRef.current === clipFile.uri) {
                playerClipUriRef.current = null;
              }
              resolve();
            };
            const sub = player.addListener("playbackStatusUpdate", (status) => {
              if (status.didJustFinish) {
                done();
              }
            });
            try {
              player.play();
            } catch {
              done();
            }
          });
          spokeWithLocal = true;
        }
      } catch {
        // Fall through to on-device expo-speech fallback.
      }

      if (speechGenerationRef.current !== generation || activeCallRef.current !== call) {
        return;
      }

      if (!spokeWithLocal) {
        setUsingLocalVoice(false);
        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            resolve();
          };
          try {
            Speech.speak(trimmed, {
              rate: 1.0,
              onDone: finish,
              onStopped: finish,
              onError: finish,
            });
          } catch {
            finish();
          }
        });
      }

      if (speechGenerationRef.current !== generation || activeCallRef.current !== call) {
        return;
      }

      if (opts?.resumeListeningAfter !== false && handsFreeRef.current) {
        await startListeningRef.current();
      } else {
        setPhase("idle");
      }
    },
    [localSpeakCommand, stopPlayback],
  );

  const handleBoardNotice = useCallback(
    (summary: string) => {
      appendLine("Director", summary);
      if (phaseRef.current === "idle") {
        void speakText(summary, { resumeListeningAfter: false });
      }
    },
    [appendLine, speakText],
  );

  const executeScreenAction = useCallback(
    async (action: VoiceDirectorScreenAction, options?: { readonly minimize?: boolean }) => {
      const call = activeCallRef.current;
      const targetEnvId = call?.environmentId ?? environmentId;
      if (!targetEnvId) return;

      if (options?.minimize !== false) {
        setMinimized(true);
      }

      try {
        switch (action.kind) {
          case "open_provider_auth":
            navigation.navigate("Providers", { environmentId: targetEnvId });
            return;
          case "open_sign_in":
            if (action.url) {
              if (action.threadId) {
                await openBrowserTab({
                  environmentId: targetEnvId,
                  threadId: ThreadId.make(action.threadId),
                  url: action.url,
                });
                navigation.navigate("ThreadBrowser", {
                  environmentId: targetEnvId,
                  threadId: action.threadId,
                });
              } else {
                await tryOpenExternalUrl(action.url, "provider-auth");
              }
            } else {
              navigation.navigate("Providers", { environmentId: targetEnvId });
            }
            return;
          case "open_visual":
            if (action.threadId) {
              if (action.url) {
                await openBrowserTab({
                  environmentId: targetEnvId,
                  threadId: ThreadId.make(action.threadId),
                  url: action.url,
                });
              }
              navigation.navigate("ThreadBrowser", {
                environmentId: targetEnvId,
                threadId: action.threadId,
              });
            } else if (action.url) {
              await tryOpenExternalUrl(action.url, "markdown-link");
            } else {
              navigation.navigate("Director");
            }
            return;
          case "open_thread":
            if (action.threadId) {
              navigation.navigate("Thread", {
                environmentId: targetEnvId,
                threadId: action.threadId,
              });
            } else {
              navigation.navigate("Director");
            }
            return;
          case "open_item":
            navigation.navigate("Director", {
              focusDecisionKey: action.itemId,
            });
            return;
          case "open_today":
            navigation.navigate("Director");
            return;
          case "open_url":
            if (action.url) {
              await tryOpenExternalUrl(action.url, "pull-request");
            }
            return;
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not open that screen.");
      }
    },
    [environmentId, navigation],
  );

  const applyDirectorReply = useCallback(
    async (
      reply: VoiceDirectorReply,
      opts?: { readonly resumeListeningAfter?: boolean; readonly skipAutoOpen?: boolean },
    ) => {
      setPending(reply.pending);
      setScreen(reply.screen ?? null);
      if (reply.agenda) {
        setAgenda(reply.agenda);
      }
      if (reply.actions) {
        setActions(reply.actions);
      }
      if (reply.speech) {
        appendLine("Director", reply.speech);
      }

      const autoAction = !opts?.skipAutoOpen
        ? reply.actions?.find((item) => item.autoOpen)
        : undefined;
      if (autoAction) {
        void executeScreenAction(autoAction, { minimize: true });
      }

      if (reply.speech) {
        await speakText(reply.speech, {
          resumeListeningAfter: opts?.resumeListeningAfter ?? true,
        });
      } else if (handsFreeRef.current && opts?.resumeListeningAfter !== false) {
        await startListeningRef.current();
      } else {
        setPhase("idle");
      }
    },
    [appendLine, executeScreenAction, speakText],
  );

  const sendDirectorTurn = useCallback(
    async (text: string, displayUserText?: string) => {
      const call = activeCallRef.current;
      if (!call) return;

      stopPlayback();
      await stopRecordingRaw();
      setError(null);
      if (displayUserText) {
        appendLine("You", displayUserText);
      }
      setPhase("thinking");

      const res = await directorCommand({
        environmentId: call.environmentId,
        input: {
          callId: call.callId,
          action: "utterance",
          text,
        },
      });

      if (activeCallRef.current !== call) return;
      if (res._tag === "Failure") {
        setError(formatFailure(squashAtomCommandFailure(res), "Director call request failed."));
        setPhase("idle");
        return;
      }

      await applyDirectorReply(res.value);
    },
    [appendLine, applyDirectorReply, directorCommand, stopPlayback, stopRecordingRaw],
  );

  const finishRecordingAndTranscribe = useCallback(async () => {
    if (isFinishingRecordingRef.current) return;
    const call = activeCallRef.current;
    if (!call || !isRecordingRef.current) return;

    isFinishingRecordingRef.current = true;
    const recordedUri = await stopRecordingRaw();
    if (!recordedUri || activeCallRef.current !== call) {
      isFinishingRecordingRef.current = false;
      if (activeCallRef.current === call) {
        setPhase("idle");
      }
      return;
    }

    setPhase("transcribing");
    let transcript = "";
    try {
      const audioBase64 = await new File(recordedUri).base64();
      if (audioBase64) {
        const transcribed = await localTranscribeCommand({
          environmentId: call.environmentId,
          input: { audioBase64, mimeType: "audio/m4a" },
        });
        if (transcribed._tag === "Success") {
          transcript = transcribed.value.text.trim();
        }
      }

      if (!transcript) {
        const onDevice = getLocalVoiceTranscriber();
        if (onDevice) {
          const controller = new AbortController();
          const prepared = await onDevice.prepare({ signal: controller.signal });
          const fallback = await prepared.transcribe(recordedUri, {
            signal: controller.signal,
          });
          transcript = fallback.trim();
        }
      }
    } catch {
      // Ignore transcription error and return cleanly to idle.
    } finally {
      safeDeleteFile(recordedUri);
      isFinishingRecordingRef.current = false;
    }

    if (activeCallRef.current !== call) return;
    if (!transcript) {
      setPhase("idle");
      return;
    }

    await sendDirectorTurn(transcript, transcript);
  }, [localTranscribeCommand, sendDirectorTurn, stopRecordingRaw]);

  const startListening = useCallback(async () => {
    const call = activeCallRef.current;
    if (!call || isRecordingRef.current) return;

    stopPlayback();
    setError(null);

    try {
      const perm = await requestRecordingPermissionsAsync();
      if (!perm.granted) {
        setError("Microphone permission is needed for live voice calls.");
        setPhase("idle");
        return;
      }
      if (activeCallRef.current !== call) return;

      await setIsAudioActiveAsync(true);
      await setAudioModeAsync({
        allowsRecording: true,
        playsInSilentMode: true,
        shouldPlayInBackground: false,
        interruptionMode: "doNotMix",
      });
      await recorder.prepareToRecordAsync(RECORDING_OPTIONS);
      recorder.record();
      isRecordingRef.current = true;
      setPhase("listening");

      const startedAt = Date.now();
      let heardSpeech = false;
      let lastSpeechAt = startedAt;

      clearVadTimer();
      vadTimerRef.current = setInterval(() => {
        if (!isRecordingRef.current || activeCallRef.current !== call) {
          clearVadTimer();
          return;
        }
        const now = Date.now();
        const status = recorder.getStatus();
        const db = status.metering;
        if (typeof db === "number" && Number.isFinite(db)) {
          setAudioLevel(normalizeVoiceInputDecibels(db));
          if (db >= VAD_SPEECH_THRESHOLD_DB) {
            heardSpeech = true;
            lastSpeechAt = now;
          }
        }
        if (now - startedAt >= VAD_MAX_TURN_MS) {
          void finishRecordingAndTranscribe();
          return;
        }
        if (handsFreeRef.current) {
          if (heardSpeech && now - lastSpeechAt >= VAD_SILENCE_FINISH_MS) {
            void finishRecordingAndTranscribe();
          } else if (!heardSpeech && now - startedAt >= VAD_INITIAL_TIMEOUT_MS) {
            void stopRecordingRaw().then((uri) => {
              safeDeleteFile(uri);
              if (activeCallRef.current === call) {
                setPhase("idle");
              }
            });
          }
        }
      }, VAD_POLL_INTERVAL_MS);
    } catch (err) {
      isRecordingRef.current = false;
      clearVadTimer();
      setAudioLevel(0);
      setError(err instanceof Error ? err.message : "Could not start the microphone.");
      setPhase("idle");
    }
  }, [clearVadTimer, finishRecordingAndTranscribe, recorder, stopPlayback, stopRecordingRaw]);

  useEffect(() => {
    startListeningRef.current = startListening;
  }, [startListening]);

  const hangUp = useCallback(async () => {
    const call = activeCallRef.current;
    activeCallRef.current = null;

    stopPlayback();
    const danglingUri = await stopRecordingRaw();
    safeDeleteFile(danglingUri);
    try {
      deactivateKeepAwake(KEEP_AWAKE_TAG);
    } catch {
      // Ignore keep-awake errors.
    }

    setActive(false);
    setMinimized(false);
    setPhase("idle");
    setPending(false);
    setScreen(null);
    setAudioLevel(0);
    setError(null);

    if (call) {
      void directorCommand({
        environmentId: call.environmentId,
        input: { callId: call.callId, action: "end" },
      });
    }
  }, [directorCommand, stopPlayback, stopRecordingRaw]);

  const openDirectorSession = useCallback(
    async (callState: ActiveCallRefState) => {
      setError(null);
      setPhase("connecting");

      let lastFailure = "Could not reach the Director.";
      for (let attempt = 0; attempt < CONNECT_RETRY_ATTEMPTS; attempt += 1) {
        if (activeCallRef.current !== callState) return;
        const opened = await directorCommand({
          environmentId: callState.environmentId,
          input: { callId: callState.callId, action: "start" },
        });
        if (activeCallRef.current !== callState) return;

        if (opened._tag === "Success") {
          await applyDirectorReply(opened.value, { skipAutoOpen: true });
          return;
        }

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
      setError(lastFailure);
      setPhase("idle");
    },
    [applyDirectorReply, directorCommand],
  );

  const startCall = useCallback(
    async (target: { readonly environmentId: EnvironmentId; readonly label: string }) => {
      if (activeCallRef.current) {
        if (activeCallRef.current.environmentId === target.environmentId) {
          setMinimized(false);
          return;
        }
        await hangUp();
      }

      const callId = Crypto.randomUUID();
      const callState: ActiveCallRefState = {
        callId,
        environmentId: target.environmentId,
        label: target.label,
      };
      activeCallRef.current = callState;

      setActive(true);
      setMinimized(false);
      setEnvironmentId(target.environmentId);
      setEnvironmentLabel(target.label);
      setError(null);
      setPending(false);
      setScreen(null);
      setLines([]);
      setAgenda([]);
      setActions([]);
      setPhase("connecting");

      try {
        await activateKeepAwakeAsync(KEEP_AWAKE_TAG);
      } catch {
        // Best-effort keep-awake during live call.
      }

      await openDirectorSession(callState);
    },
    [hangUp, openDirectorSession],
  );

  const retryCall = useCallback(async () => {
    const existing = activeCallRef.current;
    const targetEnvId = existing?.environmentId ?? environmentId;
    const targetLabel = existing?.label ?? environmentLabel ?? "Director";
    if (!targetEnvId) return;

    stopPlayback();
    const danglingUri = await stopRecordingRaw();
    safeDeleteFile(danglingUri);

    const nextState: ActiveCallRefState = {
      callId: existing?.callId ?? Crypto.randomUUID(),
      environmentId: targetEnvId,
      label: targetLabel,
    };
    activeCallRef.current = nextState;
    setActive(true);
    setMinimized(false);
    await openDirectorSession(nextState);
  }, [environmentId, environmentLabel, openDirectorSession, stopPlayback, stopRecordingRaw]);

  const toggleListening = useCallback(async () => {
    if (!activeCallRef.current) return;
    if (isRecordingRef.current) {
      await finishRecordingAndTranscribe();
    } else {
      await startListening();
    }
  }, [finishRecordingAndTranscribe, startListening]);

  const interruptAndListen = useCallback(async () => {
    if (!activeCallRef.current) return;
    stopPlayback();
    await startListening();
  }, [startListening, stopPlayback]);

  const sendText = useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      await sendDirectorTurn(trimmed, trimmed);
    },
    [sendDirectorTurn],
  );

  const confirmPending = useCallback(async () => {
    await sendDirectorTurn("yes", "Yes, confirm");
  }, [sendDirectorTurn]);

  const cancelPending = useCallback(async () => {
    await sendDirectorTurn("cancel", "Cancel");
  }, [sendDirectorTurn]);

  useEffect(() => {
    return () => {
      activeCallRef.current = null;
      stopPlayback();
      clearVadTimer();
      try {
        deactivateKeepAwake(KEEP_AWAKE_TAG);
      } catch {
        // Ignore.
      }
    };
  }, [clearVadTimer, stopPlayback]);

  const value = useMemo<MobileDirectorCallContextValue>(
    () => ({
      active,
      minimized,
      phase,
      environmentId,
      environmentLabel,
      directorName,
      usingLocalVoice,
      handsFree,
      audioLevel,
      error,
      pending,
      screen,
      lines,
      agenda,
      actions,
      startCall,
      retryCall,
      hangUp,
      setMinimized,
      setHandsFree,
      toggleListening,
      interruptAndListen,
      sendText,
      confirmPending,
      cancelPending,
      executeScreenAction,
    }),
    [
      actions,
      active,
      agenda,
      audioLevel,
      cancelPending,
      confirmPending,
      directorName,
      environmentId,
      environmentLabel,
      error,
      executeScreenAction,
      handsFree,
      hangUp,
      interruptAndListen,
      lines,
      minimized,
      pending,
      phase,
      retryCall,
      screen,
      sendText,
      startCall,
      toggleListening,
      usingLocalVoice,
    ],
  );

  return (
    <MobileDirectorCallContext.Provider value={value}>
      {active && environmentId ? (
        <BoardNoticeWatcher
          key={environmentId}
          environmentId={environmentId}
          onNotice={handleBoardNotice}
        />
      ) : null}
      {children}
    </MobileDirectorCallContext.Provider>
  );
}

function BoardNoticeWatcher({
  environmentId,
  onNotice,
}: {
  readonly environmentId: EnvironmentId;
  readonly onNotice: (summary: string) => void;
}) {
  const { board } = useDirectorBoard(environmentId);
  const observerRef = useRef<ReturnType<typeof createDirectorNoticeObserver> | null>(null);

  useEffect(() => {
    if (!board) return;
    if (!observerRef.current) {
      observerRef.current = createDirectorNoticeObserver(board);
      return;
    }
    const notices = observerRef.current(board);
    if (notices.length > 0) {
      onNotice(notices.join(" "));
    }
  }, [board, onNotice]);

  return null;
}
