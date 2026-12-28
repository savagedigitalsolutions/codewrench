import { formatDirectorTimingReport } from "./directorTiming";
import type { VoiceTranscriber } from "@t3tools/client-runtime/voice-input";
import type { DirectorSpeechModule, PhoneCallEvent } from "./directorStream";
import type {
  DirectorBoard,
  EnvironmentId,
  ThreadId,
  VoiceDirectorReply,
  VoiceDirectorStreamEvent,
  VoiceDirectorStreamInput,
  VoiceSoundStarted,
} from "@t3tools/contracts";
import { VoiceConversationError } from "@t3tools/contracts";
import { makeBoard, makeItem } from "@t3tools/shared/director2Fixtures";
import { act, useEffect } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  MobileDirectorCallProvider,
  useMobileDirectorCall,
  type MobileDirectorCallContextValue,
} from "./MobileDirectorCallProvider";

type StreamRequest = VoiceDirectorStreamInput & {
  signal: AbortSignal;
  onEvent: (event: VoiceDirectorStreamEvent) => void;
};

const native = vi.hoisted(() => ({
  navigation: { navigate: vi.fn() },
  app: {
    currentState: "active",
    listeners: new Set<(state: string) => void>(),
    addEventListener(_event: string, listener: (state: string) => void) {
      native.app.listeners.add(listener);
      return { remove: () => native.app.listeners.delete(listener) };
    },
  },
  board: null as DirectorBoard | null,
  configs: new Map<string, unknown>(),
  bridge: null as DirectorSpeechModule | null,
  transcriber: null as VoiceTranscriber | null,
  recorder: {
    prepareToRecordAsync: vi.fn(async () => {}),
    record: vi.fn(),
    stop: vi.fn(async () => {}),
    uri: "file:///speech.m4a",
    currentTime: 0,
    getStatus: vi.fn(() => ({ isRecording: true, durationMillis: 0, metering: -80 })),
  },
  permission: vi.fn(async () => ({ granted: true })),
  uuid: vi.fn(() => "call"),
  activate: vi.fn(async (_enabled: boolean) => {}),
  mode: vi.fn(async () => {}),
  delete: vi.fn(),
  play: vi.fn(),
  listen: vi.fn<(_event: string, listener: (event: { didJustFinish: boolean }) => void) => void>(),
  pause: vi.fn(),
  remove: vi.fn(),
  unsubscribe: vi.fn(),
  voices: vi.fn(
    async () => [] as { name: string; identifier: string; language: string; quality: string }[],
  ),
  speak: vi.fn(),
  stop: vi.fn(async () => {}),
  hush: vi.fn(async () => {}),
  unhush: vi.fn(async () => {}),
  director: vi.fn(async (_request: { input: { action: string; callId: string } }) => ({
    _tag: "Success",
    value: { handled: true, pending: false, speech: "", agenda: [] },
  })),
  directorStream: vi.fn<(request: { input: StreamRequest }) => Promise<unknown>>(),
  localSpeak: vi.fn(async () => ({ _tag: "Success", value: { audioBase64: "clip" } })),
  turnEnd: vi.fn(async (): Promise<unknown> => ({ _tag: "Failure" })),
  localTranscribe: vi.fn(async () => ({ _tag: "Success", value: { text: "hello" } })),
  soundStarted: vi.fn(async (_request: { input: VoiceSoundStarted }) => ({
    _tag: "Success",
    value: undefined,
  })),
  voiceLock: vi.fn(async (): Promise<unknown> => ({ _tag: "Failure" })),
}));

vi.mock("expo", () => ({ requireOptionalNativeModule: () => native.bridge }));

vi.mock("expo-audio", () => ({
  RecordingPresets: { HIGH_QUALITY: {} },
  requestRecordingPermissionsAsync: native.permission,
  setAudioModeAsync: native.mode,
  setIsAudioActiveAsync: native.activate,
  useAudioRecorder: () => native.recorder,
  createAudioPlayer: () => ({
    addListener: (...args: Parameters<typeof native.listen>) => {
      native.listen(...args);
      return { remove: native.unsubscribe };
    },
    play: native.play,
    pause: native.pause,
    remove: native.remove,
  }),
}));
vi.mock("expo-speech", () => ({
  getAvailableVoicesAsync: native.voices,
  speak: native.speak,
  stop: native.stop,
  pause: native.hush,
  resume: native.unhush,
}));
vi.mock("expo-file-system", () => ({
  Paths: { document: "doc", cache: "cache" },
  File: class {
    uri: string;
    constructor(path: string) {
      this.uri = path;
    }
    write() {}
    delete() {
      native.delete(this.uri);
    }
    async base64() {
      return "recording";
    }
  },
}));
vi.mock("expo-crypto", () => ({ randomUUID: () => native.uuid() }));
vi.mock("expo-haptics", () => ({ impactAsync: vi.fn(), ImpactFeedbackStyle: {} }));
vi.mock("expo-keep-awake", () => ({
  activateKeepAwakeAsync: async () => {},
  deactivateKeepAwake: async () => {},
}));
vi.mock("react-native", () => ({ Platform: { OS: "ios" }, AppState: native.app }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => native.navigation }));
vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  squashAtomCommandFailure: (failure: { cause?: unknown }) => failure.cause,
}));
vi.mock("@t3tools/client-runtime/state/voice-conversation", () => ({
  createVoiceConversationAtoms: () => native,
}));
vi.mock("../../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../../connection/streamingRequest", () => ({ streamingRequest: undefined }));
vi.mock("../../lib/openExternalUrl", () => ({ tryOpenExternalUrl: vi.fn() }));
vi.mock("../../state/entities", () => ({
  useThreadShell: () => null,
  useServerConfigs: () => native.configs,
}));
vi.mock("../../state/threads", () => ({
  threadEnvironment: {},
  useEnvironmentThread: () => ({ status: "connecting", data: { _tag: "None" } }),
}));
vi.mock("../../native/voiceTranscription", () => ({
  getLocalVoiceTranscriber: () => native.transcriber,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: (command: unknown) => command }));
vi.mock("../browser/browserActions", () => ({ openBrowserTab: vi.fn() }));
vi.mock("../cloud/AccountSessionProvider", () => ({
  useAccountSession: () => ({ identity: { name: "Sam" } }),
}));
vi.mock("../director/useDirector", () => ({ useDirectorBoard: () => ({ board: native.board }) }));

const target = { environmentId: "machine" as EnvironmentId, label: "Machine" };
let call: MobileDirectorCallContextValue;
let renderer: ReactTestRenderer;
function Observer() {
  const value = useMobileDirectorCall();
  useEffect(() => {
    call = value;
  }, [value]);
  return null;
}
const advance = (ms = 0) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
beforeEach(async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  native.app.currentState = "active";
  native.board = null;
  native.bridge = null;
  native.recorder.currentTime = 0;
  await act(async () => {
    renderer = create(
      <MobileDirectorCallProvider>
        <Observer />
      </MobileDirectorCallProvider>,
    );
  });
});
afterEach(async () => {
  await act(async () => {
    renderer.unmount();
  });
  vi.useRealTimers();
});

async function open(work = false) {
  await act(async () => {
    void call.startCall(work ? { ...target, workThreadId: "work" as ThreadId } : target);
    await vi.advanceTimersByTimeAsync(0);
  });
}

describe("Director call audio", () => {
  it.each([true, false])(
    "activates and speaks before listening, then interrupts once (work=%s)",
    async (work) => {
      await open(work);
      expect(call.phase).toBe("speaking");
      expect(call.lines[0]?.text).toContain(work ? "work on" : "Hey Sam");
      expect(native.activate).toHaveBeenCalledWith(true);
      expect(native.activate).toHaveBeenCalledBefore(native.play);
      expect(native.recorder.record).not.toHaveBeenCalled();
      await act(async () => {
        await Promise.all([call.interruptAndListen(), call.interruptAndListen()]);
      });
      expect(call.phase).toBe("listening");
      expect(native.pause).toHaveBeenCalledOnce();
      expect(native.remove).toHaveBeenCalledOnce();
      expect(native.unsubscribe).toHaveBeenCalledOnce();
      expect(native.recorder.record).toHaveBeenCalledOnce();
      expect(native.speak).not.toHaveBeenCalled();
    },
  );

  it("synthesizes in the selected voice during setup but waits for activation to play", async () => {
    const ready = Promise.withResolvers<void>();
    native.activate.mockReturnValueOnce(ready.promise);
    await act(async () => {
      call.setVoiceId("bf_emma");
      call.setSpeechSpeed(1.15);
    });
    await open();
    expect(native.localSpeak).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ voice: "bf_emma", speed: 1.15 }),
      }),
    );
    expect(native.play).not.toHaveBeenCalled();
    ready.resolve();
    await advance();
    expect(native.play).toHaveBeenCalledOnce();
  });

  it("keeps the chosen voice if the only alternative is basic speech and a clip is just late", async () => {
    const clip = Promise.withResolvers<Awaited<ReturnType<typeof native.localSpeak>>>();
    native.localSpeak.mockReturnValueOnce(clip.promise);
    await open();
    await advance(1300);
    clip.resolve({ _tag: "Success", value: { audioBase64: "heart" } });
    await advance();
    expect(native.play).toHaveBeenCalledOnce();
    expect(native.speak).not.toHaveBeenCalled();
  });

  it("uses the basic voice once at the extended limit, even if a clip arrives later", async () => {
    const clip = Promise.withResolvers<Awaited<ReturnType<typeof native.localSpeak>>>();
    native.localSpeak.mockReturnValueOnce(clip.promise);
    await open();
    await advance(1599);
    expect(native.speak).not.toHaveBeenCalled();
    await advance(1);
    expect(native.speak).toHaveBeenCalledOnce();
    clip.resolve({ _tag: "Success", value: { audioBase64: "late" } });
    await advance();
    expect(native.play).not.toHaveBeenCalled();
  });

  it("keeps a premium iPhone voice through a slow spell, then retries Kokoro", async () => {
    native.voices.mockResolvedValueOnce([
      {
        name: "Samantha",
        identifier: "com.apple.voice.compact.en-US.Samantha",
        language: "en-US",
        quality: "Default",
      },
      {
        name: "Ava",
        identifier: "com.apple.voice.premium.en-US.Ava",
        language: "en-US",
        quality: "Default",
      },
    ]);
    native.localSpeak.mockReturnValueOnce(new Promise(() => {}));
    await act(async () => call.setHandsFree(false));
    await open();
    await advance(1100);
    expect(native.speak).toHaveBeenCalledWith(
      "Hey Sam, how can I help you today?",
      expect.objectContaining({
        voice: "com.apple.voice.premium.en-US.Ava",
        language: "en-US",
        useApplicationAudioSession: true,
      }),
    );
    const followUp = async (afterMs = 0) => {
      native.speak.mock.calls.at(-1)![1].onDone();
      await advance(afterMs);
      native.director.mockResolvedValueOnce({
        _tag: "Success",
        value: { handled: true, pending: false, speech: "Two items are ready.", agenda: [] },
      });
      await act(async () => {
        void call.sendText("What's ready?");
      });
    };
    await followUp();
    expect(native.speak).toHaveBeenCalledTimes(2);
    expect(native.localSpeak).toHaveBeenCalledOnce();
    await followUp(30000);
    expect(native.localSpeak).toHaveBeenCalledTimes(2);
    expect(native.play).toHaveBeenCalledOnce();
    expect(native.voices).toHaveBeenCalledOnce();
  });

  it("previews a new choice immediately and identifies a failed sample", async () => {
    native.voices.mockResolvedValueOnce([
      { name: "Daniel", identifier: "daniel", language: "en-GB", quality: "Enhanced" },
      { name: "Serena", identifier: "serena", language: "en-GB", quality: "Enhanced" },
    ]);
    native.localSpeak.mockRejectedValueOnce(new Error("busy"));
    await open();
    expect(native.speak).toHaveBeenCalledOnce();
    native.localSpeak.mockRejectedValueOnce(new Error("busy"));
    await act(async () => {
      call.setVoiceId("bm_george");
      void call.previewVoice("bm_george", 1.15);
    });
    expect(native.localSpeak).toHaveBeenCalledTimes(2);
    expect(native.speak).toHaveBeenLastCalledWith(
      expect.stringContaining("backup voice"),
      expect.objectContaining({ voice: "daniel", language: "en-GB", rate: 1.15 }),
    );
    expect(native.speak.mock.calls.at(-1)![0]).not.toContain("George");
    await act(async () => {
      void call.previewVoice("bm_george");
    });
    expect(native.play).toHaveBeenCalledOnce();
    expect(native.speak).toHaveBeenCalledTimes(2);
  });

  it("retries the chosen voice sooner on phones with only compact voices", async () => {
    native.voices.mockResolvedValueOnce([
      { name: "Samantha", identifier: "sam", language: "en-US", quality: "Default" },
    ]);
    native.localSpeak.mockRejectedValueOnce(new Error("offline"));
    await act(async () => call.setHandsFree(false));
    await open();
    expect(native.speak).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ voice: "sam" }),
    );
    native.speak.mock.calls[0]![1].onDone();
    await advance(10000);
    native.director.mockResolvedValueOnce({
      _tag: "Success",
      value: { handled: true, pending: false, speech: "Your agenda is clear.", agenda: [] },
    });
    await act(async () => {
      void call.sendText("What's on my agenda?");
    });
    expect(native.play).toHaveBeenCalledOnce();
    expect(native.speak).toHaveBeenCalledOnce();
  });

  it("never waits for discovery or reuses another call's voices", async () => {
    const stale = Promise.withResolvers<Awaited<ReturnType<typeof native.voices>>>();
    native.voices
      .mockReturnValueOnce(stale.promise)
      .mockRejectedValueOnce(new Error("unavailable"));
    native.localSpeak.mockRejectedValueOnce(new Error("offline"));
    await open();
    expect(native.speak).toHaveBeenCalledOnce();
    await act(async () => call.hangUp());
    await open();
    stale.resolve([{ name: "Ava", identifier: "stale", language: "en-US", quality: "Enhanced" }]);
    await advance(1500);
    expect(native.speak).toHaveBeenCalledTimes(2);
    expect(native.speak.mock.calls[1]![1].language).toBe("en-US");
    expect(native.speak.mock.calls[1]![1].voice).toBeUndefined();
  });

  it("silences a pending reply on press-in without opening the mic on a cancelled gesture", async () => {
    const slow = Promise.withResolvers<Awaited<ReturnType<typeof native.localSpeak>>>();
    native.localSpeak.mockReturnValueOnce(slow.promise);
    await open();
    await act(async () => call.stopSpeaking?.());
    slow.resolve({ _tag: "Success", value: { audioBase64: "obsolete" } });
    await advance(2000);
    expect(call.phase).toBe("idle");
    expect(native.permission).not.toHaveBeenCalled();
    expect(native.play).not.toHaveBeenCalled();
    expect(native.speak).not.toHaveBeenCalled();
  });

  it("does not start recording while device speech is still stopping", async () => {
    const stopped = Promise.withResolvers<void>();
    native.stop.mockReturnValueOnce(stopped.promise);
    await open();
    await advance(1500);
    await act(async () => {
      void call.interruptAndListen();
    });
    expect(native.stop).toHaveBeenCalledOnce();
    expect(native.recorder.prepareToRecordAsync).not.toHaveBeenCalled();
    stopped.resolve();
    await advance();
    expect(native.recorder.record).toHaveBeenCalledOnce();
  });

  it("waits for speech completion when native stop rejects", async () => {
    native.stop.mockRejectedValueOnce(new Error("busy"));
    await open();
    await advance(1500);
    await act(async () => {
      void call.interruptAndListen();
    });
    expect(native.recorder.prepareToRecordAsync).not.toHaveBeenCalled();
    native.speak.mock.calls[0]![1].onDone();
    await advance();
    expect(native.recorder.record).toHaveBeenCalledOnce();
  });

  it("cancels an automatic start when hands-free is disabled during preparation", async () => {
    const ready = Promise.withResolvers<void>();
    native.recorder.prepareToRecordAsync.mockReturnValueOnce(ready.promise);
    await open();
    native.listen.mock.calls[0]![1]({ didJustFinish: true });
    await advance(120);
    expect(native.recorder.prepareToRecordAsync).toHaveBeenCalledOnce();
    await act(async () => call.setHandsFree(false));
    ready.resolve();
    await advance();
    expect(call.phase).toBe("idle");
    expect(native.recorder.record).not.toHaveBeenCalled();
    expect(native.recorder.stop).toHaveBeenCalledOnce();
    expect(native.localTranscribe).not.toHaveBeenCalled();
  });

  it("stays idle after a denied microphone request", async () => {
    native.permission.mockResolvedValueOnce({ granted: false });
    await open();
    await act(async () => call.interruptAndListen());
    await advance(2000);
    expect(call.error).toMatch(/permission/i);
    expect(call.phase).toBe("idle");
    expect(native.permission).toHaveBeenCalledOnce();
    expect(native.recorder.record).not.toHaveBeenCalled();
  });

  it.each([false, true])("handles a retake during recognition (pending=%s)", async (pending) => {
    const slow = Promise.withResolvers<Awaited<ReturnType<typeof native.localTranscribe>>>();
    native.localTranscribe.mockReturnValueOnce(slow.promise);
    if (pending)
      native.director.mockResolvedValueOnce({
        _tag: "Success",
        value: { handled: true, pending, speech: "Confirm?", agenda: [] },
      });
    await open();
    await act(async () => call.interruptAndListen());
    await act(async () => {
      void call.toggleListening();
    });
    expect(call.phase).toBe("transcribing");
    await act(async () => call.interruptAndListen());
    expect(call.phase).toBe(pending ? "transcribing" : "listening");
    expect(native.recorder.record).toHaveBeenCalledTimes(pending ? 1 : 2);
    slow.resolve({ _tag: "Success", value: { text: "cancel" } });
    await advance();
    expect(native.director).toHaveBeenCalledTimes(pending ? 2 : 1);
    expect(call.lines.some((line) => line.who === "You")).toBe(pending);
  });

  it.each([false, true])(
    "speaks only current board updates at a silent recycle (stale=%s)",
    async (stale) => {
      const item = makeItem({ title: "Review", state: "running" });
      native.board = makeBoard({ items: [item] });
      await open();
      await act(async () => call.interruptAndListen());
      native.board = makeBoard({ items: [{ ...item, state: "done" }] });
      await act(async () => call.setMinimized(true));
      expect(call.lines.at(-1)?.text).toContain("is done");
      if (stale) {
        native.board = makeBoard({ items: [item] });
        await act(async () => call.setMinimized(false));
      }
      expect(native.recorder.stop).not.toHaveBeenCalled();
      for (let seconds = 1; seconds <= 16; seconds++) {
        native.recorder.currentTime = seconds;
        await advance(1000);
      }
      expect(native.localTranscribe).not.toHaveBeenCalled();
      expect(native.localSpeak).toHaveBeenCalledTimes(stale ? 1 : 2);
      if (!stale) {
        expect(native.recorder.stop.mock.invocationCallOrder[0]).toBeLessThan(
          native.play.mock.invocationCallOrder[1]!,
        );
        expect(call.phase).toBe("speaking");
        native.listen.mock.calls[1]![1]({ didJustFinish: true });
        await advance(120);
      }
      expect(call.phase).toBe("listening");
      expect(native.recorder.record).toHaveBeenCalledTimes(2);
    },
  );

  it("opens the shared browser's live screen and keeps the call going", async () => {
    await open();
    await act(async () =>
      call.executeScreenAction({
        kind: "open_visual",
        label: "Open Shared Browser",
        computerId: "shared-browser",
      }),
    );
    expect(native.navigation.navigate).toHaveBeenCalledExactlyOnceWith("ComputerScreen", {
      environmentId: target.environmentId,
      computerId: "shared-browser",
    });
    expect(call.active).toBe(true);
    expect(call.minimized).toBe(true);
  });

  it("keeps board updates in the transcript during a confirmation", async () => {
    const item = makeItem({ title: "Review", state: "running" });
    native.board = makeBoard({ items: [item] });
    native.director.mockResolvedValueOnce({
      _tag: "Success",
      value: { handled: true, pending: true, speech: "Confirm?", agenda: [] },
    });
    await open();
    await act(async () => call.setHandsFree(false));
    native.listen.mock.calls[0]![1]({ didJustFinish: true });
    await advance();
    native.board = makeBoard({ items: [{ ...item, state: "done" }] });
    await act(async () => call.setMinimized(true));
    expect(call.pending).toBe(true);
    expect(call.lines.at(-1)?.notice).toBe(true);
    expect(native.localSpeak).toHaveBeenCalledOnce();
    expect(native.director).toHaveBeenCalledOnce();
    expect(native.permission).not.toHaveBeenCalled();
  });

  it("drops a return check-in that arrives during a new turn", async () => {
    await open();
    await act(async () => call.setHandsFree(false));
    native.listen.mock.calls[0]![1]({ didJustFinish: true });
    await advance();
    await act(async () => call.setMinimized(true));
    await advance(4000);
    const check = Promise.withResolvers<Awaited<ReturnType<typeof native.director>>>();
    native.director.mockReturnValueOnce(check.promise);
    await act(async () => call.setMinimized(false));
    expect(native.director.mock.calls[1]?.[0].input.action).toBe("check_in");
    await act(async () => call.toggleListening());
    check.resolve({
      _tag: "Success",
      value: { handled: true, pending: false, speech: "Obsolete", agenda: [] },
    });
    await advance();
    expect(call.lines).toHaveLength(1);
    expect(call.phase).toBe("listening");
    expect(native.recorder.stop).not.toHaveBeenCalled();
  });

  it("recovers an ignored native play and interrupts device speech even without onStopped", async () => {
    await open();
    await advance(1500);
    expect(native.speak).toHaveBeenCalledWith(call.lines[0]?.text, expect.anything());
    await act(async () => {
      await call.interruptAndListen();
    });
    expect(native.stop).toHaveBeenCalledOnce();
    expect(call.phase).toBe("listening");
    await act(async () => {
      await call.hangUp();
    });
    expect(native.activate).toHaveBeenLastCalledWith(false);
    expect(native.recorder.stop).toHaveBeenCalledOnce();
    expect(native.delete).toHaveBeenCalledWith(native.recorder.uri);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not turn a released hold into an open mic after permission arrives", async () => {
    const permission = Promise.withResolvers<{ granted: boolean }>();
    native.permission.mockReturnValueOnce(permission.promise);
    await open();
    await act(async () => {
      const starting = call.startHoldToTalk();
      await call.releaseHoldToTalk();
      permission.resolve({ granted: true });
      await starting;
    });
    expect(native.recorder.record).not.toHaveBeenCalled();
    expect(call.phase).toBe("idle");
  });

  it("listens after the greeting and sends one short reply after silence", async () => {
    await open();
    native.listen.mock.calls[0]![1]({ didJustFinish: true });
    await advance(120);
    expect(call.phase).toBe("listening");
    // Three voiced samples, then six 90 ms quiet samples.
    for (let tick = 1; tick <= 9; tick++) {
      native.recorder.currentTime = tick * 0.09;
      native.recorder.getStatus.mockReturnValueOnce({
        isRecording: true,
        durationMillis: tick * 90,
        metering: tick <= 3 ? -20 : -80,
      });
      await advance(90);
      if (tick < 9) expect(native.localTranscribe).not.toHaveBeenCalled();
    }
    expect(native.localTranscribe).toHaveBeenCalledOnce();
    expect(native.director.mock.calls.map(([request]) => request.input.action)).toEqual([
      "start",
      "utterance",
    ]);
    expect(call.lines.filter((line) => line.who === "You").map((line) => line.text)).toEqual([
      "hello",
    ]);
  });

  it("releases the only mic on unmount without transcribing it", async () => {
    await open();
    await act(async () => {
      await call.interruptAndListen();
    });
    await act(async () => {
      renderer.unmount();
    });
    expect(native.recorder.stop).toHaveBeenCalledOnce();
    expect(native.delete).toHaveBeenCalledWith(native.recorder.uri);
    expect(native.activate).toHaveBeenLastCalledWith(false);
    expect(native.localTranscribe).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("restarts a frozen recorder once before surfacing a retry", async () => {
    await open();
    await act(async () => {
      await call.interruptAndListen();
    });
    await advance(1600);
    expect(native.recorder.record).toHaveBeenCalledTimes(2);
    await advance(1600);
    expect(call.phase).toBe("idle");
    expect(call.error).toMatch(/recording stopped/i);
    expect(native.recorder.record).toHaveBeenCalledTimes(2);
    expect(native.localTranscribe).not.toHaveBeenCalled();
  });

  it("rearms after stalled recognition without replaying or dispatching the lost turn", async () => {
    const stalled = Promise.withResolvers<Awaited<ReturnType<typeof native.localTranscribe>>>();
    native.localTranscribe.mockReturnValueOnce(stalled.promise);
    await open();
    await act(async () => {
      await call.interruptAndListen();
    });
    await act(async () => {
      void call.toggleListening();
    });
    await advance(12_000);
    expect(call.phase).toBe("listening");
    expect(native.recorder.record).toHaveBeenCalledTimes(2);
    stalled.resolve({ _tag: "Success", value: { text: "late" } });
    await advance();
    expect(native.director).toHaveBeenCalledOnce();
    expect(native.localTranscribe).toHaveBeenCalledOnce();
  });

  it("finishes abandoned preparation before activating playback on redial", async () => {
    const prepared = Promise.withResolvers<void>();
    native.recorder.prepareToRecordAsync.mockReturnValueOnce(prepared.promise);
    await open();
    await act(async () => {
      void call.interruptAndListen();
    });
    expect(native.recorder.prepareToRecordAsync).toHaveBeenCalledOnce();
    await act(async () => {
      void call.hangUp();
    });
    await open();
    expect(native.play).toHaveBeenCalledOnce();
    prepared.resolve();
    await advance();
    expect(native.recorder.stop).toHaveBeenCalledOnce();
    expect(native.recorder.record).not.toHaveBeenCalled();
    expect(native.play).toHaveBeenCalledTimes(2);
    expect(call.phase).toBe("speaking");
    expect(native.activate).toHaveBeenLastCalledWith(true);
  });

  it("does not open a replacement call after unmount during shutdown", async () => {
    const stopped = Promise.withResolvers<void>();
    native.recorder.stop.mockReturnValueOnce(stopped.promise);
    await open();
    await act(async () => {
      await call.interruptAndListen();
    });
    await act(async () => {
      void call.startCall({ ...target, workThreadId: "second" as ThreadId });
    });
    expect(native.recorder.stop).toHaveBeenCalledOnce();
    await act(async () => {
      renderer.unmount();
    });
    stopped.resolve();
    await advance();
    expect(native.play).toHaveBeenCalledOnce();
    expect(native.localSpeak).toHaveBeenCalledOnce();
    expect(native.activate).toHaveBeenLastCalledWith(false);
  });

  it("discards late recognition after hang-up and never submits it to a new call", async () => {
    const response = Promise.withResolvers<Awaited<ReturnType<typeof native.localTranscribe>>>();
    native.localTranscribe.mockReturnValueOnce(response.promise);
    await open();
    await act(async () => {
      await call.interruptAndListen();
    });
    await act(async () => {
      void call.toggleListening();
    });
    expect(call.phase).toBe("transcribing");
    await act(async () => {
      await call.hangUp();
    });
    await open();
    response.resolve({ _tag: "Success", value: { text: "late" } });
    await advance();
    expect(native.director.mock.calls.map(([request]) => request.input.action)).toEqual([
      "start",
      "end",
      "start",
    ]);
    expect(call.phase).toBe("speaking");
  });
});

function installBridge() {
  const remove = vi.fn();
  const bridge = {
    start: vi.fn<DirectorSpeechModule["start"]>().mockResolvedValue(true),
    cancel: vi.fn<DirectorSpeechModule["cancel"]>().mockResolvedValue(undefined),
    promote: vi.fn<DirectorSpeechModule["promote"]>().mockResolvedValue(undefined),
    finish: vi
      .fn<DirectorSpeechModule["finish"]>()
      .mockResolvedValue({ text: "Who owns it?", uri: "file:///final.wav" }),
    addListener: vi.fn<DirectorSpeechModule["addListener"]>().mockReturnValue({ remove }),
  };
  native.bridge = bridge as unknown as DirectorSpeechModule;
  const sample = async (text: string, db = -21, id = "call") => {
    await advance(90);
    await act(async () => {
      const listener = bridge.addListener.mock.calls.at(-1)?.[1] as
        | ((event: { text: string; db: number; id: string; final: boolean }) => void)
        | undefined;
      listener?.({ text, db, id, final: false });
    });
  };
  return { ...bridge, sample, remove };
}

describe("iPhone Director streaming", () => {
  it("ignores speaker echo and unrelated events, then keeps the start of an interruption", async () => {
    const mic = installBridge();
    await open();
    expect(mic.start).toHaveBeenCalledWith("call", true);
    for (let i = 0; i < 4; i++) await mic.sample("Hey Sam how can I help");
    await mic.sample("Who owns it", -18, "obsolete");
    expect(native.pause).not.toHaveBeenCalled();
    await mic.sample("Who owns it");
    expect(native.pause).not.toHaveBeenCalled();
    await mic.sample("Who owns it");
    await mic.sample("Who owns it");
    expect(native.pause).toHaveBeenCalledOnce();
    expect(native.remove).not.toHaveBeenCalled();
    expect(mic.promote).toHaveBeenCalledOnce();
    expect(mic.start).toHaveBeenCalledOnce();
    expect(call.phase).toBe("listening");
    expect(native.director).toHaveBeenCalledOnce();
    expect(native.recorder.record).not.toHaveBeenCalled();
    await act(async () => call.toggleListening());
    expect(native.remove).not.toHaveBeenCalled();
    expect(mic.finish).toHaveBeenCalledOnce();
    expect(native.localTranscribe).not.toHaveBeenCalled();
    expect(native.director).toHaveBeenCalledTimes(2);
    expect(call.lines.filter((line) => line.who === "You").map((line) => line.text)).toEqual([
      "Who owns it?",
    ]);
  });

  it.each(["Hey Sam who owns it", "Hey Sam how can I help who owns it", "Stop"])(
    "allows interruption but never submits a contaminated or stop-only result (%s)",
    async (text) => {
      const mic = installBridge();
      mic.finish.mockResolvedValueOnce({ text, uri: null });
      await open();
      for (let i = 0; i < 3; i++) await mic.sample(text);
      expect(native.pause).toHaveBeenCalledOnce();
      expect(mic.promote).toHaveBeenCalledOnce();
      await act(async () => call.setHandsFree(false));
      await act(async () => call.toggleListening());
      expect(mic.finish).toHaveBeenCalledOnce();
      expect(native.director).toHaveBeenCalledOnce();
      expect(native.localTranscribe).not.toHaveBeenCalled();
    },
  );

  it("keeps the audio session active through a manual interruption and releases on hangup", async () => {
    const mic = installBridge();
    await open();
    await act(async () => call.interruptAndListen());
    await advance(180);
    expect(mic.start).toHaveBeenLastCalledWith("call", false);
    expect(native.pause).toHaveBeenCalledOnce();
    expect(native.remove).not.toHaveBeenCalled();
    await act(async () => call.hangUp());
    expect(native.remove).toHaveBeenCalledOnce();
    expect(mic.cancel).toHaveBeenCalledTimes(2);
  });

  it("cancels an outstanding speech grant when a call ends", async () => {
    const mic = installBridge();
    const gate = Promise.withResolvers<boolean>();
    await open();
    mic.start.mockReturnValueOnce(gate.promise);
    await act(async () => {
      void call.interruptAndListen();
    });
    expect(mic.start).toHaveBeenLastCalledWith("call", false);
    await act(async () => {
      void call.hangUp();
    });
    expect(mic.cancel).toHaveBeenCalledTimes(2);
    gate.resolve(false);
    await advance();
    expect(native.recorder.record).not.toHaveBeenCalled();
    expect(call.active).toBe(false);
  });

  it("does not reopen the microphone after backgrounding during recognition", async () => {
    const mic = installBridge();
    await open();
    await act(async () => call.interruptAndListen());
    native.app.currentState = "background";
    await advance(1700);
    expect(mic.start).toHaveBeenCalledTimes(2);
    expect(native.recorder.record).not.toHaveBeenCalled();
    expect(call.phase).toBe("idle");
  });

  it("stops monitoring on hands-free off before playback finishes", async () => {
    const mic = installBridge();
    await open();
    await act(async () => call.setHandsFree(false));
    expect(mic.cancel).toHaveBeenCalledOnce();
    expect(mic.remove).toHaveBeenCalledOnce();
    expect(native.pause).not.toHaveBeenCalled();
    native.listen.mock.calls[0]![1]({ didJustFinish: true });
    await advance(150);
    expect(call.phase).toBe("idle");
  });

  it("uses final speech once and measures first playback, excluding the greeting", async () => {
    const mic = installBridge();
    await open();
    native.listen.mock.calls[0]![1]({ didJustFinish: true });
    await advance(120);
    expect(mic.start).toHaveBeenLastCalledWith("call", false);
    native.director.mockResolvedValueOnce({
      _tag: "Success",
      value: { handled: true, pending: false, speech: "Morgan has it.", agenda: [] },
    });
    for (let i = 0; i < 3; i++) await mic.sample("Who");
    for (let i = 0; i < 7; i++) await mic.sample("Who owns", -70);
    expect(mic.finish).toHaveBeenCalledOnce();
    expect(native.localTranscribe).not.toHaveBeenCalled();
    expect(native.delete).toHaveBeenCalledWith("file:///final.wav");
    expect(call.lines.filter((line) => line.who === "You").map((line) => line.text)).toEqual([
      "Who owns it?",
    ]);
    const report = formatDirectorTimingReport();
    const listener = native.listen.mock.calls.at(-1)![1];
    const progress = { didJustFinish: false, currentTime: 0.05 };
    listener(progress);
    listener(progress);
    const first = formatDirectorTimingReport();
    expect(first).not.toBe(report);
    expect(first).toContain("stream, live result, clip");
    expect(first).not.toContain("Morgan");
    listener(progress);
    expect(formatDirectorTimingReport()).toBe(first);
  });

  it("tells the server once when the greeting and each reply started to sound", async () => {
    const mic = installBridge();
    const progress = { didJustFinish: false, currentTime: 0.05 };
    const reports = () =>
      native.soundStarted.mock.calls.map(([request]) => [
        request.input.kind,
        request.input.callId,
        Number.isFinite(request.input.firstAudioMs),
      ]);
    await open();
    expect(reports()).toEqual([]);
    native.listen.mock.calls[0]![1](progress);
    native.listen.mock.calls[0]![1](progress);
    const { callId } = native.director.mock.calls[0]![0].input;
    expect(reports()).toEqual([["greeting", callId, true]]);
    native.listen.mock.calls[0]![1]({ didJustFinish: true });
    await advance(120);
    native.director.mockResolvedValueOnce({
      _tag: "Success",
      value: { handled: true, pending: false, speech: "Morgan has it.", agenda: [] },
    });
    for (let i = 0; i < 3; i++) await mic.sample("Who");
    for (let i = 0; i < 7; i++) await mic.sample("Who owns", -70);
    expect(reports()).toHaveLength(1);
    native.listen.mock.calls.at(-1)![1](progress);
    native.listen.mock.calls.at(-1)![1](progress);
    expect(reports()).toEqual([
      ["greeting", callId, true],
      ["reply", callId, true],
    ]);
  });

  it("ignores late recognition after hangup and cleans up the wav", async () => {
    const mic = installBridge();
    const late = Promise.withResolvers<{ text: string; uri: string }>();
    mic.finish.mockReturnValueOnce(late.promise);
    await open();
    await act(async () => call.interruptAndListen());
    await act(async () => {
      void call.toggleListening();
    });
    await act(async () => {
      void call.hangUp();
    });
    late.resolve({ text: "Do it", uri: "file:///late.wav" });
    await advance();
    expect(native.delete).toHaveBeenCalledWith("file:///late.wav");
    expect(native.director.mock.calls.map(([request]) => request.input.action)).toEqual([
      "start",
      "end",
    ]);
    expect(call.active).toBe(false);
  });

  it("falls back to the server for an empty live result with a valid file", async () => {
    const mic = installBridge();
    mic.finish.mockResolvedValueOnce({ text: "", uri: "file:///final.wav" });
    await open();
    await act(async () => call.interruptAndListen());
    await act(async () => call.toggleListening());
    expect(native.localTranscribe).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          mimeType: "audio/wav",
          audioBase64: "recording",
          callId: native.director.mock.calls[0]![0].input.callId,
          signal: expect.any(AbortSignal),
        },
      }),
    );
    expect(native.director).toHaveBeenCalledTimes(2);
  });

  it("never uses a streaming result to approve an action", async () => {
    const mic = installBridge();
    native.director.mockResolvedValueOnce({
      _tag: "Success",
      value: { handled: true, pending: true, speech: "Confirm?", agenda: [] },
    });
    await open();
    // Only a request for quiet is listened for while the question is read out.
    for (let i = 0; i < 4; i++) await mic.sample("Yes do it");
    expect(call.phase).toBe("speaking");
    await act(async () => call.interruptAndListen());
    expect(mic.cancel).toHaveBeenCalledOnce();
    await act(async () => call.toggleListening());
    expect(mic.finish).not.toHaveBeenCalled();
    expect(native.localTranscribe).toHaveBeenCalledOnce();
    expect(native.recorder.record).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "lets the phone hear an approval by itself only with no voice enrolled (enrolled=%s)",
    async (enrolled) => {
      installBridge();
      const transcribe = vi.fn(async () => "Director, confirm");
      native.transcriber = {
        prepare: async () => ({ transcribe }),
      } as unknown as VoiceTranscriber;
      if (enrolled)
        native.voiceLock.mockResolvedValueOnce({
          _tag: "Success",
          value: { available: true, enrolled: true, on: true, enrolledAt: null },
        });
      native.director.mockResolvedValueOnce({
        _tag: "Success",
        value: { handled: true, pending: true, speech: "Confirm?", agenda: [] },
      });
      native.localTranscribe.mockResolvedValueOnce({ _tag: "Failure", value: { text: "" } });
      await open();
      await act(async () => call.interruptAndListen());
      await act(async () => call.toggleListening());
      native.transcriber = null;
      expect(native.localTranscribe).toHaveBeenCalledOnce();
      expect(transcribe).toHaveBeenCalledTimes(enrolled ? 0 : 1);
      expect(native.director).toHaveBeenCalledTimes(enrolled ? 1 : 2);
    },
  );

  it("uses only the recorder when voice processing is unavailable", async () => {
    const mic = installBridge();
    mic.start.mockRejectedValueOnce(new Error("no AEC")).mockResolvedValue(false);
    await open();
    await act(async () => call.interruptAndListen());
    expect(mic.remove).toHaveBeenCalledTimes(2);
    expect(native.recorder.record).toHaveBeenCalledOnce();
  });

  it("recovers once on a native stall without losing an active recording", async () => {
    const mic = installBridge();
    await open();
    await act(async () => call.interruptAndListen());
    await advance(1600);
    expect(mic.cancel).toHaveBeenCalledTimes(2);
    expect(native.recorder.record).toHaveBeenCalledOnce();
    expect(native.localTranscribe).not.toHaveBeenCalled();
  });
});

describe("natural conversation", () => {
  const reply = (patch: Partial<VoiceDirectorReply> = {}): VoiceDirectorReply => ({
    handled: true,
    speech: "Two items need you.",
    tool: null,
    screen: null,
    pending: false,
    directorThreadId: null,
    directorName: "Director",
    ...patch,
  });
  const requests: { input: StreamRequest; end: () => void }[] = [];
  const last = () => requests.at(-1)!;
  const send = (...events: VoiceDirectorStreamEvent[]) =>
    act(async () => {
      for (const event of events) last().input.onEvent(event);
      await vi.advanceTimersByTimeAsync(0);
    });
  const spoken = (index: number, text: string): VoiceDirectorStreamEvent[] => [
    { type: "sentence", index, text, filler: false },
    {
      type: "audio",
      index,
      audioBase64: "A".repeat(128_000),
      sampleRate: 24_000,
      mimeType: "audio/wav",
    },
    { type: "spoken", index, spoken: true },
  ];
  const end = () =>
    act(async () => {
      last().input.onEvent({ type: "done" });
      last().end();
      await vi.advanceTimersByTimeAsync(0);
    });
  /** The most recent clip played to its end, plus the pause before listening again. */
  const playedOut = async () => {
    await act(async () => native.listen.mock.calls.at(-1)![1]({ didJustFinish: true }));
    await advance(120);
  };
  const audible = () =>
    act(async () => {
      const started = { didJustFinish: false, currentTime: 0.06 };
      native.listen.mock.calls.at(-1)![1](started);
    });
  const said = () => call.lines.map((line) => `${line.who}: ${line.text}`);

  beforeEach(async () => {
    requests.length = 0;
    native.configs = new Map([
      ["machine", { settings: { director2: { voiceDirectorConversation: true } } }],
    ]);
    native.directorStream.mockImplementation(
      ({ input }) =>
        new Promise((resolve) => {
          requests.push({ input, end: () => resolve({ _tag: "Success", value: null }) });
          if (input.turn.action !== "start") return;
          input.onEvent({ type: "reply", reply: reply({ speech: "Hey, Director here." }) });
          resolve({ _tag: "Success", value: null });
        }),
    );
    await act(async () => {
      renderer.update(
        <MobileDirectorCallProvider>
          <Observer />
        </MobileDirectorCallProvider>,
      );
    });
  });
  afterEach(() => {
    native.configs = new Map();
  });

  it("plays each sentence as it arrives and never asks the old endpoints", async () => {
    installBridge();
    await open();
    await playedOut();
    await act(async () => void call.sendText("What needs me?"));
    expect(last().input.turn).toMatchObject({ action: "utterance", text: "What needs me?" });
    native.play.mockClear();
    await send(...spoken(0, "Two items need you."));
    expect(call.phase).toBe("speaking");
    expect(native.play).toHaveBeenCalledOnce();

    await send({ type: "reply", reply: reply() });
    await end();
    expect(said().at(-1)).toBe("Director: Two items need you.");
    await playedOut();
    expect(call.phase).toBe("listening");
    expect(native.director).not.toHaveBeenCalled();
    expect(native.speak).not.toHaveBeenCalled();
  });

  it("stops the sound and the server when talked over, and keeps only what was heard", async () => {
    const mic = installBridge();
    await open();
    await playedOut();
    await act(async () => void call.sendText("What needs me?"));
    await send(...spoken(0, "The booking page is waiting for you."));
    await audible();
    native.pause.mockClear();
    for (let i = 0; i < 3; i++) await mic.sample("Who owns it");

    expect(native.pause).toHaveBeenCalledOnce();
    expect(last().input.signal.aborted).toBe(true);
    expect(call.phase).toBe("listening");
    const line = said().at(-1)!;
    expect(line).toMatch(/^Director: The.*…$/);
    expect(line).not.toContain("for you");

    await act(async () => void call.toggleListening());
    await advance();
    expect(last().input.turn).toMatchObject({ text: "Who owns it?" });
    expect(`Director: ${last().input.turn.heard}…`).toBe(line);
  });

  it("listens while the answer is thought up, and joins a sentence that goes on", async () => {
    const mic = installBridge();
    await open();
    await playedOut();
    mic.finish.mockResolvedValueOnce({ text: "What is waiting", uri: "file:///one.wav" });
    for (let i = 0; i < 3; i++) await mic.sample("What is waiting");
    await act(async () => void call.toggleListening());
    await advance();
    expect(last().input.turn).toMatchObject({ text: "What is waiting" });
    expect(last().input.turn).not.toHaveProperty("continues");
    expect(call.phase).toBe("thinking");
    const first = last();

    mic.finish.mockResolvedValueOnce({ text: "for me today?", uri: "file:///two.wav" });
    for (let i = 0; i < 3; i++) await mic.sample("for me today");
    expect(first.input.signal.aborted).toBe(true);
    expect(call.phase).toBe("listening");
    await act(async () => void call.toggleListening());
    await advance();
    expect(last()).not.toBe(first);
    expect(last().input.turn).toMatchObject({
      text: "for me today?",
      continues: "What is waiting",
      heard: "",
    });
    expect(said().join("\n")).not.toContain("still sending");
  });

  it("lets nothing in the room end a turn that may carry out a change", async () => {
    const mic = installBridge();
    await open();
    await playedOut();
    const question = reply({ pending: true, pendingToken: "one", speech: "Pause the export?" });
    const noise = async () => {
      const turn = last();
      for (let i = 0; i < 4; i++) await mic.sample("somebody else in the room");
      expect(turn.input.signal.aborted).toBe(false);
      expect(last()).toBe(turn);
      expect(call.phase).toBe("thinking");
    };
    const answered = async (value = reply()) => {
      await send(...spoken(0, value.speech), { type: "reply", reply: value });
      await end();
      await playedOut();
    };

    // Even with nothing waiting on screen, the server may know of something that does.
    await act(async () => void call.sendText("Director, confirm"));
    await noise();
    await answered(question);
    await act(async () => void call.sendText("Director, confirm"));
    await noise();
    await answered(question);
    await act(async () => void call.confirmPending());
    await advance();
    expect(last().input.turn).toMatchObject({ tapped: "one" });
    await noise();
    await answered(question);
    // Whatever is said to a question may answer it.
    await act(async () => void call.sendText("Yes, pause it"));
    await noise();
    await answered(reply({ speech: "Done. I paused the export." }));

    // An ordinary question can be talked into again.
    await act(async () => void call.sendText("What is waiting"));
    const plain = last();
    for (let i = 0; i < 3; i++) await mic.sample("for me today");
    expect(plain.input.signal.aborted).toBe(true);
  });

  const speaks = async (mic: ReturnType<typeof installBridge>, ms: number, text: string) => {
    for (let at = 0; at < ms; at += 90) await mic.sample(text);
  };
  const sendsWhatWasSaid = async () => {
    await act(async () => void call.toggleListening());
    await advance();
  };
  const SORRY = "Director: Sorry, I missed that. Once more, please.";
  const sorries = () => said().filter((line) => line === SORRY).length;

  describe("calling off what was said", () => {
    it("stops the server and listens, and what is said next stands alone", async () => {
      const mic = installBridge();
      await open();
      await playedOut();
      expect(call.canCancel).toBe(false);
      await act(async () => void call.sendText("Pause the export"));
      expect(call).toMatchObject({ phase: "thinking", canCancel: true });
      const first = last();
      native.play.mockClear();
      const starts = mic.start.mock.calls.length;
      await act(async () => call.interruptAndListen());
      await advance();
      expect(first.input.signal.aborted).toBe(true);
      expect(call).toMatchObject({ phase: "listening", canCancel: false, error: null });
      expect(mic.start.mock.calls.length).toBeGreaterThan(starts);
      expect(said().join()).not.toMatch(/cancel/iu);

      // Whatever still arrives for it is neither said nor written down.
      const before = said();
      await act(async () => {
        for (const event of spoken(0, "Paused.")) first.input.onEvent(event);
        first.end();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(native.play).not.toHaveBeenCalled();
      expect(said()).toEqual(before);
      expect(call.phase).toBe("listening");

      mic.finish.mockResolvedValueOnce({ text: "What is waiting?", uri: null });
      await speaks(mic, 400, "What is waiting");
      await sendsWhatWasSaid();
      expect(last()).not.toBe(first);
      expect(last().input.turn).toMatchObject({ text: "What is waiting?" });
      expect(last().input.turn).not.toHaveProperty("continues");
    });

    it("reads a question again when a confirmation follows a turn that was called off", async () => {
      installBridge();
      await open();
      await playedOut();
      await act(async () => void call.sendText("Pause the export"));
      await act(async () => call.interruptAndListen());
      await advance();
      await act(async () => void call.sendText("Director, confirm"));
      await advance();
      expect(last().input.turn.text).not.toMatch(/confirm/iu);
    });

    it("still only interrupts once the answer can be heard", async () => {
      installBridge();
      await open();
      await playedOut();
      await act(async () => void call.sendText("What needs me?"));
      await send(...spoken(0, "The booking page is waiting for you."));
      await audible();
      await advance(900);
      expect(call.phase).toBe("speaking");
      await act(async () => call.interruptAndListen());
      await advance();
      expect(last().input.signal.aborted).toBe(true);
      expect(call.phase).toBe("listening");
      expect(said().at(-1)).toMatch(/^Director: The/u);
    });

    it("leaves the call closed when it is hung up at the same moment", async () => {
      const mic = installBridge();
      await open();
      await playedOut();
      await act(async () => void call.sendText("What needs me?"));
      const starts = mic.start.mock.calls.length;
      await act(async () => {
        const tapped = call.interruptAndListen();
        await call.hangUp();
        await tapped;
      });
      await advance(500);
      expect(call.active).toBe(false);
      expect(mic.cancel.mock.calls.length).toBeGreaterThanOrEqual(
        mic.start.mock.calls.length - starts,
      );
      await act(async () => call.interruptAndListen());
      expect(call.phase).toBe("idle");
    });

    it("keeps a waiting question when an answer to it is called off", async () => {
      installBridge();
      await open();
      await playedOut();
      const question = reply({ pending: true, pendingToken: "one", speech: "Pause the export?" });
      await act(async () => void call.sendText("Pause the export"));
      await send(...spoken(0, question.speech), { type: "reply", reply: question });
      await end();
      await playedOut();
      await act(async () => void call.sendText("Director, confirm"));
      await act(async () => call.interruptAndListen());
      await advance();
      expect(call.pending).toBe(true);
      expect(call.phase).toBe("listening");
    });
  });

  describe("asking for quiet", () => {
    it("starts afresh after a stop while the answer is thought up", async () => {
      const mic = installBridge();
      await open();
      await playedOut();
      mic.finish.mockResolvedValueOnce({ text: "Pause the export", uri: null });
      await speaks(mic, 400, "Pause the export");
      await sendsWhatWasSaid();
      const first = last();
      expect(first.input.turn).toMatchObject({ text: "Pause the export" });
      await speaks(mic, 400, "Stop");
      expect(first.input.signal.aborted).toBe(true);
      const lines = said().length;
      mic.finish.mockResolvedValueOnce({ text: "Stop.", uri: null });
      await sendsWhatWasSaid();
      await advance(500);
      expect(last()).toBe(first);
      expect(said()).toHaveLength(lines);

      mic.finish.mockResolvedValueOnce({ text: "What is waiting?", uri: null });
      await speaks(mic, 400, "What is waiting");
      await sendsWhatWasSaid();
      expect(last().input.turn).toMatchObject({ text: "What is waiting?" });
      expect(last().input.turn).not.toHaveProperty("continues");
    });

    it("starts afresh after a stop that is in no transcript", async () => {
      const mic = installBridge();
      await open();
      await playedOut();
      mic.finish.mockResolvedValueOnce({ text: "Pause the export", uri: null });
      await speaks(mic, 400, "Pause the export");
      await sendsWhatWasSaid();
      const first = last();
      await speaks(mic, 400, "Stop");
      mic.finish.mockResolvedValueOnce({ text: "", uri: null });
      await sendsWhatWasSaid();
      await advance(500);
      expect(last()).toBe(first);

      mic.finish.mockResolvedValueOnce({ text: "What is waiting?", uri: null });
      await speaks(mic, 400, "What is waiting");
      await sendsWhatWasSaid();
      expect(last().input.turn).toMatchObject({ text: "What is waiting?" });
      expect(last().input.turn).not.toHaveProperty("continues");
    });

    it("silences a waiting question without answering it", async () => {
      const mic = installBridge();
      await open();
      await playedOut();
      const question = reply({ pending: true, pendingToken: "one", speech: "Restart the build?" });
      await act(async () => void call.sendText("Restart the build"));
      await send(...spoken(0, question.speech), { type: "reply", reply: question });
      await audible();
      const asked = last();
      await speaks(mic, 1_000, "Yes do it");
      expect(call.phase).toBe("speaking");
      native.pause.mockClear();
      await speaks(mic, 400, "Stop");
      expect(native.pause).toHaveBeenCalled();
      expect(call.phase).toBe("listening");
      native.localTranscribe.mockResolvedValueOnce({ _tag: "Success", value: { text: "Stop." } });
      await sendsWhatWasSaid();
      await advance(500);
      expect(last()).toBe(asked);
      expect(call.pending).toBe(true);
      expect(call.error).toBeNull();
      expect(sorries()).toBe(0);
    });

    it("never takes a confirmation for a question that was not read to its end", async () => {
      const mic = installBridge();
      await open();
      await playedOut();
      const question = reply({ pending: true, pendingToken: "one", speech: "Restart the build?" });
      await act(async () => void call.sendText("Restart the build"));
      await send(...spoken(0, question.speech), { type: "reply", reply: question });
      await audible();
      const asked = last();
      await speaks(mic, 400, "Stop");
      native.localTranscribe.mockResolvedValueOnce({
        _tag: "Success",
        value: { text: "Stop. Director, confirm." },
      });
      await sendsWhatWasSaid();
      await advance(500);
      expect(last()).not.toBe(asked);
      expect(last().input.turn.text).not.toMatch(/confirm|stop/iu);
    });
  });

  describe("words over the Director that do not get through", () => {
    const answering = async (text = "The booking page is waiting for you.") => {
      await act(async () => void call.sendText("What needs me?"));
      await send(...spoken(0, text), { type: "reply", reply: reply({ speech: text }) });
      await end();
      await audible();
    };
    /** Mixed with the Director's own words, so nobody can tell whose they are. */
    const talksOver = async (mic: ReturnType<typeof installBridge>, ms: number) => {
      const text = "The booking page who owns that one";
      mic.finish.mockResolvedValueOnce({ text, uri: null });
      await speaks(mic, ms, text);
      expect(call.phase).toBe("listening");
      await sendsWhatWasSaid();
      await advance(300);
    };

    it("asks for them once, and again only after such words did get an answer", async () => {
      const mic = installBridge();
      await open();
      await playedOut();
      await answering();
      const turns = requests.length;
      await talksOver(mic, 2_000);
      expect(sorries()).toBe(1);
      expect(requests).toHaveLength(turns);
      await playedOut();
      expect(call.phase).toBe("listening");

      await answering();
      await talksOver(mic, 2_000);
      expect(sorries()).toBe(1);

      // An ordinary answer proves nothing.
      await answering();
      await talksOver(mic, 2_000);
      expect(sorries()).toBe(1);

      await answering();
      mic.finish.mockResolvedValueOnce({ text: "Who owns it?", uri: null });
      await speaks(mic, 600, "Who owns it");
      await sendsWhatWasSaid();
      expect(last().input.turn).toMatchObject({ text: "Who owns it?" });
      expect(last().input.turn).not.toHaveProperty("overReply");
      await send(...spoken(0, "Morgan has it."), {
        type: "reply",
        reply: reply({ speech: "Morgan has it." }),
      });
      await end();
      await playedOut();
      await answering();
      await talksOver(mic, 2_000);
      expect(sorries()).toBe(2);
    });

    it("says nothing about a cough", async () => {
      const mic = installBridge();
      await open();
      await playedOut();
      await answering();
      await talksOver(mic, 400);
      expect(sorries()).toBe(0);
      expect(call.phase).toBe("listening");
    });

    it("does not ask its own loudspeaker to say it again", async () => {
      const mic = installBridge();
      await open();
      await playedOut();
      await answering();
      // Heard wrong at first, and in the end just one word off.
      await speaks(mic, 2_000, "The looking cage is waiting for you");
      expect(call.phase).toBe("listening");
      mic.finish.mockResolvedValueOnce({ text: "The booking cage is waiting for you", uri: null });
      const turns = requests.length;
      await sendsWhatWasSaid();
      await advance(300);
      expect(sorries()).toBe(0);
      expect(requests).toHaveLength(turns);
      expect(call.phase).toBe("listening");
    });

    it("asks too when the server took them for an echo", async () => {
      const mic = installBridge();
      await open();
      await playedOut();
      for (const times of [1, 1]) {
        mic.finish.mockResolvedValueOnce({ text: "Who owns it?", uri: null });
        await speaks(mic, 2_000, "Who owns it");
        await sendsWhatWasSaid();
        await send({ type: "reply", reply: reply({ speech: "", echo: true }) });
        await end();
        await advance(300);
        expect(sorries()).toBe(times);
        if (call.phase === "speaking") await playedOut();
        expect(call.phase).toBe("listening");
      }
      // What was typed was never spoken.
      await act(async () => void call.sendText("What needs me?"));
      await send({ type: "reply", reply: reply({ speech: "", echo: true }) });
      await end();
      expect(sorries()).toBe(1);
    });
  });

  it("shows that words were left alone, until something else is said", async () => {
    installBridge();
    await open();
    await playedOut();
    const lines = said().length;
    await act(async () => void call.sendText("Can you pass me the salt?"));
    await send({ type: "reply", reply: reply({ speech: "", ignored: true }) });
    await end();
    expect(call.voiceNote).toBe("ignored");
    expect(call.error).toBeNull();
    expect(said()).toHaveLength(lines + 1);

    await act(async () => void call.sendText("Is anything blocked?"));
    expect(call.voiceNote).toBeNull();
  });

  it("shows the words as they are spoken, then the final ones, and drops talk not meant for it", async () => {
    const mic = installBridge();
    await open();
    await playedOut();
    expect(call.liveWords).toBeNull();
    await mic.sample("Did you");
    await mic.sample("Did you see the game");
    await mic.sample("Did you see the game");
    expect(call).toMatchObject({ phase: "listening", liveWords: "Did you see the game" });
    // Nothing is sent, or kept as a line, while it is only being said.
    const before = said();
    expect(requests).toHaveLength(1);

    mic.finish.mockResolvedValueOnce({ text: "Did you see the game last night?", uri: null });
    await act(async () => void call.toggleListening());
    await advance();
    expect(call).toMatchObject({ phase: "thinking", liveWords: null });
    expect(said()).toEqual([...before, "You: Did you see the game last night?"]);

    await send({ type: "reply", reply: reply({ speech: "", ignored: true }) });
    await end();
    expect(call.voiceNote).toBe("ignored");
    expect(said()).toEqual(before);
    await act(async () => call.hangUp());
    expect(JSON.stringify(native.director.mock.calls)).not.toContain("the game");
  });

  it("clears the live words when nothing comes of them", async () => {
    const mic = installBridge();
    await open();
    await playedOut();
    for (let i = 0; i < 2; i++) await mic.sample("Who owns it");
    expect(call.liveWords).toBe("Who owns it");
    await act(async () => call.hangUp());
    expect(call.liveWords).toBeNull();
  });

  it("clears the live words when they turn out to be nothing", async () => {
    const mic = installBridge();
    await open();
    await playedOut();
    for (let i = 0; i < 2; i++) await mic.sample("Who owns it");
    expect(call.liveWords).toBe("Who owns it");
    const before = said();
    mic.finish.mockResolvedValueOnce({ text: "", uri: "file:///one.wav" });
    native.localTranscribe.mockResolvedValueOnce({ _tag: "Success", value: { text: "" } });
    await act(async () => void call.toggleListening());
    await advance(1000);
    expect(call.liveWords).toBeNull();
    expect(said()).toEqual(before);
    expect(requests).toHaveLength(1);
  });

  it("names a step only when the server or the turn itself says which one it is", async () => {
    installBridge();
    await open();
    await playedOut();
    await act(async () => void call.sendText("What needs me?"));
    expect(call).toMatchObject({ phase: "thinking", callStep: null });
    await send({ type: "sentence", index: 0, text: "Let me look.", filler: true });
    expect(call.callStep).toBe("lookup");
    await send({ type: "spoken", index: 0, spoken: false });
    const question = reply({ pending: true, pendingToken: "one", speech: "Pause the export?" });
    await send(...spoken(1, question.speech), { type: "reply", reply: question });
    expect(call.callStep).toBeNull();
    await end();
    await playedOut();
    await act(async () => void call.confirmPending());
    await advance();
    expect(call).toMatchObject({ phase: "thinking", callStep: "confirm" });
  });

  it("shows all of an answer whose connection was lost, and says the rest of it once", async () => {
    installBridge();
    await open();
    await playedOut();
    await act(async () => void call.sendText("What needs me?"));
    const speech = "Two items need you. Morgan has the first one.";
    await send(...spoken(0, "Two items need you."), { type: "reply", reply: reply({ speech }) });
    await act(async () => {
      last().end();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(said().at(-1)).toBe(`Director: ${speech}`);
    native.localSpeak.mockClear();
    await playedOut();
    const again = () =>
      native.localSpeak.mock.calls.map(([each]: unknown[]) => JSON.stringify(each));
    expect(again()).toHaveLength(1);
    expect(again()[0]).toContain("Morgan has the first one.");
    expect(again()[0]).not.toContain("Two items");
    await playedOut();
    expect(call.phase).toBe("listening");
    await advance(2000);
    expect(again()).toHaveLength(1);
    expect(requests).toHaveLength(2);
  });

  it("approves only a question that was read out, or a button under all of it", async () => {
    installBridge();
    await open();
    await playedOut();
    const question = reply({ pending: true, speech: "Pause the export?" });
    const ask = async (text: string) => {
      await act(async () => void call.sendText(text));
      await send({ type: "reply", reply: question }, ...spoken(0, "Pause the export?"));
    };

    await ask("Pause the export");
    await act(async () => void call.interruptAndListen());
    await advance(200);
    await ask("Director, confirm");
    expect(last().input.turn.text).toBe("repeat that");
    await end();
    await playedOut();
    await ask("Director, confirm");
    expect(last().input.turn.text).toBe("Director, confirm");

    await end();
    // Without the server's token the button cannot say which question it is under.
    await act(async () => void call.confirmPending());
    await advance();
    expect(last().input.turn.text).toBe("repeat that");
    expect(last().input.turn).not.toHaveProperty("tapped");
  });

  it.each(["cancel", "no, cancel that", "yes", "What does it do?", "Pause the board instead"])(
    "sends %j as it was said after a question that was cut off",
    async (text) => {
      installBridge();
      await open();
      await playedOut();
      await act(async () => void call.sendText("Pause the export"));
      const question = reply({ pending: true, pendingToken: "one", speech: "Pause the export?" });
      await send({ type: "reply", reply: question }, ...spoken(0, "Pause the export?"));
      await act(async () => void call.interruptAndListen());
      await advance(200);
      await act(async () => void call.sendText(text));
      await advance();
      expect(last().input.turn).toMatchObject({ text, heard: "" });
      expect(last().input.turn).not.toHaveProperty("tapped");
    },
  );

  it("has the question repeated when the turn before the confirmation was lost", async () => {
    installBridge();
    await open();
    await playedOut();
    await act(async () => void call.sendText("Pause the export"));
    await act(async () => {
      last().end();
      await vi.advanceTimersByTimeAsync(0);
    });
    await playedOut();
    expect(call.error).toBe("Director couldn't answer that turn.");
    await act(async () => void call.sendText("Director, confirm"));
    await advance();
    expect(last().input.turn.text).toBe("repeat that");
    expect(last().input.turn).toHaveProperty("heard");
  });

  it("answers the question on screen from its button, though none of it was heard", async () => {
    installBridge();
    await open();
    await playedOut();
    const question = reply({ pending: true, pendingToken: "one", speech: "Pause the export?" });
    await act(async () => void call.sendText("Pause the export"));
    // No voice at all: the question arrives as text only.
    await send({ type: "reply", reply: question });
    expect(said().at(-1)).toBe("Director: Pause the export?");
    await end();
    await act(async () => void call.confirmPending());
    await advance();
    expect(last().input.turn).toMatchObject({ text: "Director, confirm", tapped: "one" });
    expect(last().input.turn).not.toHaveProperty("heard");

    // A spoken or typed yes to the same unheard question only has it read out again.
    await send({ type: "reply", reply: { ...question, pendingToken: "two" } });
    await end();
    await act(async () => void call.sendText("Director, confirm"));
    await advance();
    expect(last().input.turn.text).toBe("repeat that");
    expect(last().input.turn).not.toHaveProperty("tapped");
  });

  it("does not answer a question the Director has said something after", async () => {
    installBridge();
    const item = makeItem({ title: "Review", state: "running" });
    native.board = makeBoard({ items: [item] });
    await open();
    await playedOut();
    const question = reply({ pending: true, pendingToken: "one", speech: "Pause the export?" });
    await act(async () => void call.sendText("Pause the export"));
    await send({ type: "reply", reply: question });
    await end();
    native.board = makeBoard({ items: [{ ...item, state: "done" }] });
    await act(async () => call.setMinimized(true));
    expect(call.lines.at(-1)?.notice).toBe(true);
    await act(async () => void call.confirmPending());
    await advance();
    expect(last().input.turn.text).toBe("repeat that");
    expect(last().input.turn).not.toHaveProperty("tapped");
  });
});

describe("the natural voice, with Natural Conversation off", () => {
  const answers = (speech: string, patch: object = {}) =>
    native.director.mockResolvedValueOnce({
      _tag: "Success",
      value: { handled: true, pending: false, speech, agenda: [], ...patch },
    });
  const asked = () =>
    (
      native.localSpeak.mock.calls as unknown as [{ input: { text: string; reply?: string } }][]
    ).map(([request]) => request.input);
  const turns = () =>
    (
      native.director.mock.calls as unknown as [{ input: { text?: string; tapped?: string } }][]
    ).map(([request]) => request.input);
  const say = (text: string) =>
    act(async () => {
      void call.sendText(text);
      await vi.advanceTimersByTimeAsync(0);
    });
  const clip = (status: object) =>
    act(async () => {
      native.listen.mock.calls.at(-1)![1](status as { didJustFinish: boolean });
      await vi.advanceTimersByTimeAsync(0);
    });
  const ended = () => clip({ didJustFinish: true });
  const brokeOff = async () => {
    await clip({ didJustFinish: false, currentTime: 0.1 });
    await clip({ didJustFinish: false, playbackState: "failed" });
  };
  const start = async (natural: boolean) => {
    native.configs = new Map([
      ["machine", { settings: { director2: { voiceDirectorNaturalVoice: natural } } }],
    ]);
    await act(async () => {
      renderer.update(
        <MobileDirectorCallProvider>
          <Observer />
        </MobileDirectorCallProvider>,
      );
    });
    await act(async () => call.setHandsFree(false));
    await open();
    await ended();
    native.localSpeak.mockClear();
    native.play.mockClear();
  };
  const TWO = "Two albums went out this morning. The booking page is still waiting for you.";
  const question = { pending: true, pendingToken: "one" };
  afterEach(() => {
    native.configs = new Map();
  });

  it("names every sentence of a reply alike, and the next reply differently", async () => {
    let id = 0;
    native.uuid.mockImplementation(() => `id-${id++}`);
    await start(true);
    answers(TWO);
    await say("What changed?");
    await ended();
    await ended();
    answers("Nothing else.");
    await say("Anything else?");
    const [first, second, third] = asked();
    expect(first!.reply).toMatch(/^id-/);
    expect(second!.reply).toBe(first!.reply);
    expect(third!.reply).toMatch(/^id-/);
    expect(third!.reply).not.toBe(first!.reply);
    native.uuid.mockImplementation(() => "call");
  });

  it("sends no name, and keeps the old limits, while the switch is off", async () => {
    await start(false);
    native.localSpeak.mockReturnValueOnce(new Promise(() => {}));
    answers(TWO);
    await say("What changed?");
    expect(asked()[0]).not.toHaveProperty("reply");
    await advance(1600);
    expect(native.speak).toHaveBeenCalledOnce();
    expect(call.voiceNote).toBeNull();
  });

  it("waits six seconds for a first word, then reads all of it on the device and says so", async () => {
    await start(true);
    native.localSpeak.mockReturnValueOnce(new Promise(() => {}));
    answers(TWO);
    await say("What changed?");
    await advance(5900);
    expect(native.speak).not.toHaveBeenCalled();
    await advance(700);
    expect(native.speak).toHaveBeenCalledExactlyOnceWith(TWO, expect.anything());
    expect(call.voiceNote).toBe("device");
    await act(async () => native.speak.mock.calls[0]![1].onDone());

    // The next reply tries the server again at once.
    answers("Nothing else.");
    await say("Anything else?");
    expect(native.play).toHaveBeenCalledOnce();
    expect(call.voiceNote).toBeNull();
  });

  it("stops and leaves the words on screen when a later sentence fails", async () => {
    await start(true);
    native.localSpeak
      .mockResolvedValueOnce({ _tag: "Success", value: { audioBase64: "clip" } })
      .mockResolvedValueOnce({ _tag: "Failure", value: { audioBase64: "" } });
    answers(TWO);
    await say("What changed?");
    await ended();
    expect(native.play).toHaveBeenCalledOnce();
    expect(native.speak).not.toHaveBeenCalled();
    expect(asked()).toHaveLength(2);
    expect(call.voiceNote).toBe("text");
    expect(call.lines.at(-1)?.text).toBe(TWO);
    expect(call.phase).toBe("idle");
  });

  it.each([true, false])(
    "takes a spoken confirmation only after the whole question was played (natural=%s)",
    async (natural) => {
      await start(natural);
      answers("Pause the export?", question);
      await say("Pause the export");
      await brokeOff();
      answers("Pause the export?", question);
      await say("Director, confirm");
      expect(turns().at(-1)!.text).toBe("repeat that");
      await ended();
      answers("Paused.");
      await say("Director, confirm");
      expect(turns().at(-1)!.text).toBe("Director, confirm");
      expect(turns().at(-1)).not.toHaveProperty("tapped");
    },
  );

  it.each([true, false])(
    "takes no confirmation after a reply that left the question out (natural=%s)",
    async (natural) => {
      await start(natural);
      answers("Pause the export?", question);
      await say("Pause the export");
      await brokeOff();
      answers("The export moves the albums.", { pending: true });
      await say("What does it do?");
      await ended();
      answers("Pause the export?", question);
      await say("Director, confirm");
      expect(turns().at(-1)!.text).toBe("repeat that");
      await ended();
      answers("Paused.");
      await say("Director, confirm");
      expect(turns().at(-1)!.text).toBe("Director, confirm");
    },
  );

  it("sends a confirmation as it was said when nothing waits", async () => {
    await start(false);
    answers("Nothing needs you.");
    await say("What needs me?");
    await brokeOff();
    answers("There is nothing to confirm.");
    await say("Director, confirm");
    expect(turns().at(-1)!.text).toBe("Director, confirm");
  });

  it("has the question repeated when the turn before the confirmation was lost", async () => {
    await start(false);
    native.director.mockResolvedValueOnce({ _tag: "Failure" } as never);
    await say("Pause the export");
    answers("Pause the export?", question);
    await say("Director, confirm");
    expect(turns().at(-1)!.text).toBe("repeat that");
  });

  it.each([
    ["provider", "device"],
    ["invalid_input", "text"],
    ["disabled", "text"],
  ] as const)("when the first words fail with %s, the reply goes to %s", async (reason, note) => {
    await start(true);
    native.localSpeak.mockResolvedValueOnce({
      _tag: "Failure",
      cause: new VoiceConversationError({ reason }),
    } as never);
    answers(TWO);
    await say("What changed?");
    expect(call.voiceNote).toBe(note);
    expect(native.speak).toHaveBeenCalledTimes(note === "device" ? 1 : 0);
    expect(native.play).not.toHaveBeenCalled();
    expect(call.lines.at(-1)?.text).toBe(TWO);
  });

  it("answers the question on screen from its button", async () => {
    await start(false);
    answers("Pause the export?", question);
    await say("Pause the export");
    await brokeOff();
    answers("Paused.");
    await act(async () => {
      void call.confirmPending();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(turns().at(-1)).toMatchObject({ text: "Director, confirm", tapped: "one" });

    // An older server sends no token, so the button only has the question repeated.
    answers("Pause the export?", { pending: true });
    await say("Pause the export");
    answers("Pause the export?", { pending: true });
    await act(async () => {
      void call.confirmPending();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(turns().at(-1)!.text).toBe("repeat that");
    expect(turns().at(-1)).not.toHaveProperty("tapped");
  });
});

describe("iPhone phone calls", () => {
  type Spoken = { action: string; text?: string };
  const asked = () =>
    native.director.mock.calls.map(([request]) => (request.input as Spoken).text).filter(Boolean);
  const answerNext = (speech: string, pending = false) =>
    native.director.mockResolvedValueOnce({
      _tag: "Success",
      value: { handled: true, pending, speech, agenda: [] },
    });
  const useSwitch = async (on: boolean, conversation = false, voiceTurnRetry = false) => {
    const director2 = { voiceDirectorHandsFree: on, voiceDirectorConversation: conversation };
    const environment = { capabilities: { voiceTurnRetry } };
    native.configs = new Map([["machine", { settings: { director2 }, environment }]]);
    await act(async () => {
      renderer.update(
        <MobileDirectorCallProvider>
          <Observer />
        </MobileDirectorCallProvider>,
      );
    });
  };
  function installPhone() {
    const mic = installBridge();
    const listeners = new Set<(event: PhoneCallEvent) => void>();
    const phone = {
      beginCall: vi.fn<NonNullable<DirectorSpeechModule["beginCall"]>>(async () => ({
        started: true,
      })),
      endCall: vi.fn(async (_id: string) => {}),
      setCallMuted: vi.fn(async (_id: string, _muted: boolean) => {}),
      answerPing: vi.fn(async (_id: string) => {}),
      queueAudio: vi.fn(async (_id: string, _utterance: string) => true),
      endAudio: vi.fn(async (_id: string, _utterance: string) => {}),
      stopAudio: vi.fn(async (_id: string, _utterances: readonly string[]) => {}),
      setInAppCall: vi.fn(async (_active: boolean) => {}),
    };
    const speech = native.bridge!;
    const addListener = speech.addListener as unknown as (
      event: string,
      listener: (event: never) => void,
    ) => { remove(): void };
    native.bridge = {
      ...speech,
      ...phone,
      addListener: (event: string, listener: (event: never) => void) => {
        if (event !== "onCall") return addListener(event, listener);
        listeners.add(listener as (event: PhoneCallEvent) => void);
        return { remove: () => listeners.delete(listener as (event: PhoneCallEvent) => void) };
      },
    } as DirectorSpeechModule;
    const emit = (...events: PhoneCallEvent[]) =>
      act(async () => {
        for (const event of events) for (const listener of listeners) listener(event);
        await vi.advanceTimersByTimeAsync(0);
      });
    const playback = (state: "started" | "ended" | "stopped" | "failed") =>
      emit({ type: "playback", utterance: phone.queueAudio.mock.calls.at(-1)![1], state });
    /** What is being said is heard to its end, and the Director listens again. */
    const playedOut = async () => {
      await playback("started");
      await playback("ended");
      await advance(200);
    };
    /** Nobody says anything, as in a pocket. */
    const quiet = async (minutes: number, until = () => false) => {
      for (let second = 0; second < minutes * 60 && !until(); second++) {
        await advance(910);
        await mic.sample("", -70);
      }
    };
    return { ...mic, ...phone, emit, playback, playedOut, quiet };
  }
  const lock = () => {
    native.app.currentState = "background";
  };
  const appState = (state: string) =>
    act(async () => {
      native.app.currentState = state;
      for (const listener of native.app.listeners) listener(state);
      await vi.advanceTimersByTimeAsync(0);
    });
  const unlock = () => appState("active");

  beforeEach(() => useSwitch(true));
  afterEach(() => {
    native.configs = new Map();
  });

  it("goes on behind the lock screen, without Expo's audio session", async () => {
    const phone = installPhone();
    await open();
    expect(phone.beginCall).toHaveBeenCalledExactlyOnceWith("call");
    expect(call).toMatchObject({ phoneCall: true, muted: false, phase: "speaking" });
    lock();
    await phone.playedOut();
    expect(call.phase).toBe("listening");

    answerNext("Morgan has it.");
    for (let i = 0; i < 3; i++) await phone.sample("Who");
    for (let i = 0; i < 9; i++) await phone.sample("Who owns", -70);
    expect(asked()).toEqual(["Who owns it?"]);
    expect(call.phase).toBe("speaking");
    await phone.playedOut();
    expect(call.phase).toBe("listening");

    expect(native.mode).not.toHaveBeenCalled();
    expect(native.activate).not.toHaveBeenCalled();
    expect(native.play).not.toHaveBeenCalled();
    expect(native.recorder.record).not.toHaveBeenCalled();
  });

  describe("a ring that was answered on the phone", () => {
    const onConnected = vi.fn();
    const join = () =>
      act(async () => {
        void call.startCall({ ...target, topicId: "topic", ring: { id: "ring", onConnected } });
        await vi.advanceTimersByTimeAsync(0);
      });
    beforeEach(() => useSwitch(false));

    it("is joined as that same phone call, with hands-free off, and carries its topic", async () => {
      const phone = installPhone();
      lock();
      await join();
      expect(phone.beginCall).toHaveBeenCalledExactlyOnceWith("ring");
      expect(call).toMatchObject({ active: true, phoneCall: true });
      expect(native.director.mock.calls[0]![0].input).toMatchObject({
        action: "start",
        topicId: "topic",
      });
      expect(onConnected).toHaveBeenCalledOnce();
    });

    it.each(["permission", "phone"])(
      "never becomes a call in the app when it cannot be joined (%s)",
      async (reason) => {
        const phone = installPhone();
        if (reason === "permission") native.permission.mockResolvedValueOnce({ granted: false });
        else phone.beginCall.mockResolvedValueOnce({ started: false, reason: "failed" });
        lock();
        await join();
        expect(call).toMatchObject({ active: false, phoneCall: false });
        expect(onConnected).not.toHaveBeenCalled();
        expect(native.activate).not.toHaveBeenCalledWith(true);
        expect(native.play).not.toHaveBeenCalled();
      },
    );

    it("replaces a call that was open in the app", async () => {
      await open();
      expect(call).toMatchObject({ active: true, phoneCall: false });
      const phone = installPhone();
      await join();
      expect(phone.beginCall).toHaveBeenCalledExactlyOnceWith("ring");
      expect(call).toMatchObject({ active: true, phoneCall: true });
    });
  });

  it("ends at once when hung up from the lock screen, a headset or the car", async () => {
    const phone = installPhone();
    answerNext("Confirm?", true);
    await open();
    await phone.playedOut();
    expect(call.phase).toBe("listening");
    lock();
    await phone.emit({ type: "ended", id: "call", by: "phone" });
    expect(call).toMatchObject({ active: false, phoneCall: false, phase: "idle" });
    expect(phone.cancel).toHaveBeenCalled();
    expect(phone.finish).not.toHaveBeenCalled();
    expect(asked()).toEqual([]);
    const starts = phone.start.mock.calls.length;
    await advance(5000);
    expect(phone.start).toHaveBeenCalledTimes(starts);
  });

  it("ends the phone call from the app, also while iOS is still connecting it", async () => {
    const phone = installPhone();
    await open();
    await act(async () => call.hangUp());
    expect(phone.endCall).toHaveBeenCalledWith("call");

    phone.endCall.mockClear();
    const connecting = Promise.withResolvers<{ started: boolean }>();
    phone.beginCall.mockReturnValueOnce(connecting.promise);
    phone.queueAudio.mockClear();
    await open();
    await act(async () => call.hangUp());
    expect(phone.endCall).toHaveBeenCalledWith("call");
    connecting.resolve({ started: true });
    await advance(1000);
    expect(phone.queueAudio).not.toHaveBeenCalled();
    expect(call).toMatchObject({ active: false, phoneCall: false });
  });

  it("drops what was being said on mute, answers nothing with it, and listens again", async () => {
    const phone = installPhone();
    answerNext("Pause the export?", true);
    await open();
    await phone.playedOut();
    await phone.sample("yes");
    const cancelled = phone.cancel.mock.calls.length;
    await phone.emit({ type: "muted", id: "call", muted: true });
    expect(call).toMatchObject({ muted: true, phase: "idle", pending: true });
    expect(phone.cancel.mock.calls.length).toBeGreaterThan(cancelled);
    await advance(20 * 60_000);
    expect(call.active).toBe(true);
    const starts = phone.start.mock.calls.length;
    await phone.emit({ type: "muted", id: "call", muted: false });
    expect(phone.start).toHaveBeenCalledTimes(starts + 1);
    expect(call).toMatchObject({ muted: false, phase: "listening", pending: true });
    expect(phone.finish).not.toHaveBeenCalled();
    expect(asked()).toEqual([]);

    await act(async () => call.toggleMute!());
    expect(phone.setCallMuted).toHaveBeenLastCalledWith("call", true);
  });

  it("stops talking for an ordinary call and picks up again after it", async () => {
    const phone = installPhone();
    await open();
    await phone.playback("started");
    await phone.emit({ type: "audio", id: "call", on: false });
    expect(phone.stopAudio).toHaveBeenCalled();
    expect(call).toMatchObject({ active: true, phase: "idle" });
    const starts = phone.start.mock.calls.length;
    await advance(15 * 60_000);
    expect(phone.start).toHaveBeenCalledTimes(starts);
    expect(call.active).toBe(true);
    await phone.emit({ type: "audio", id: "call", on: true });
    expect(call.phase).toBe("speaking");
    await phone.playedOut();
    expect(call.phase).toBe("listening");
  });

  it("takes a spoken yes only after the question was played to its end", async () => {
    const phone = installPhone();
    await open();
    await phone.playedOut();
    lock();
    answerNext("Pause the export?", true);
    await act(async () => void call.sendText("Pause the export"));
    await phone.playback("started");
    await phone.playback("failed");
    await advance(200);
    answerNext("Pause the export?", true);
    await act(async () => void call.sendText("Director, confirm"));
    expect(asked().at(-1)).toBe("repeat that");
    await phone.playedOut();
    await act(async () => void call.sendText("Director, confirm"));
    expect(asked().at(-1)).toBe("Director, confirm");
  });

  /** A call in which the Director has just begun to read out a question. */
  const beingAsked = async (conversation: boolean) => {
    await useSwitch(true, conversation);
    const question: VoiceDirectorReply = {
      handled: true,
      speech: "Pause the export?",
      tool: null,
      screen: null,
      pending: true,
      directorThreadId: null,
      directorName: "Director",
    };
    const turns: string[] = [];
    native.directorStream.mockImplementation(async ({ input }) => {
      if (input.turn.action === "utterance") {
        turns.push(input.turn.text ?? "");
        input.onEvent({ type: "sentence", index: 0, text: question.speech, filler: false });
        const audio = { audioBase64: "A".repeat(64_000), sampleRate: 24_000 };
        input.onEvent({ type: "audio", index: 0, ...audio, mimeType: "audio/wav" });
        input.onEvent({ type: "spoken", index: 0, spoken: true });
        input.onEvent({ type: "reply", reply: question });
        input.onEvent({ type: "done" });
      } else input.onEvent({ type: "reply", reply: { ...question, pending: false } });
      return { _tag: "Success", value: null };
    });
    const phone = installPhone();
    /** The server's next answer is the question again. */
    const next = () => {
      if (!conversation) answerNext(question.speech, true);
    };
    await open();
    await phone.playedOut();
    lock();
    next();
    await act(async () => void call.sendText("Pause the export"));
    await advance();
    await phone.playback("started");
    return { phone, next, sent: () => (conversation ? turns : asked()) };
  };

  it.each([
    [false, true],
    [false, false],
    [true, true],
    [true, false],
  ])(
    "plays a half-heard question again after another call, before a yes to it counts (conversation=%s, heard=%s)",
    async (conversation, heard) => {
      const { phone, next, sent } = await beingAsked(conversation);
      const say = async () => {
        await phone.sample("Director");
        for (let i = 0; i < 3; i++) await phone.sample("Director confirm");
        for (let i = 0; i < 40 && call.phase === "listening"; i++)
          await phone.sample("Director confirm", -70);
        await advance();
      };
      await phone.emit({ type: "audio", id: "call", on: false });
      expect(call).toMatchObject({ onHold: true, phase: "idle" });
      await phone.emit({ type: "audio", id: "call", on: true });
      expect(call.onHold).toBe(false);
      expect(call.phase).toBe("speaking");
      if (!heard) {
        // Talked over again: it was never heard to its end.
        await act(async () => void call.interruptAndListen());
        await advance(200);
      } else await phone.playedOut();
      expect(call).toMatchObject({ phase: "listening", pending: true });

      native.localTranscribe.mockResolvedValue({
        _tag: "Success",
        value: { text: "Director, confirm" },
      });
      next();
      await say();
      // The approval is transcribed by the server, not by the live words of the iPhone.
      expect(native.localTranscribe).toHaveBeenCalledOnce();
      expect(sent()).toEqual(["Pause the export", heard ? "Director, confirm" : "repeat that"]);
      if (heard) return;

      await phone.playedOut();
      next();
      await say();
      expect(sent().at(-1)).toBe("Director, confirm");
    },
  );

  it.each([true, false])(
    "repeats a question that the iPhone's own voice played again, before a yes (conversation=%s)",
    async (conversation) => {
      const { phone, next, sent } = await beingAsked(conversation);
      await phone.emit({ type: "audio", id: "call", on: false });
      native.speak.mockClear();
      native.localSpeak.mockRejectedValueOnce(new Error("busy"));
      await phone.emit({ type: "audio", id: "call", on: true });
      await advance(2000);
      expect(native.speak.mock.calls.map(([text]) => text)).toEqual([
        "I'm back. Pause the export?",
      ]);
      await act(async () => native.speak.mock.calls.at(-1)![1].onDone());
      await advance(200);
      expect(call).toMatchObject({ phase: "listening", pending: true });
      next();
      await act(async () => void call.sendText("Director, confirm"));
      expect(sent()).toEqual(["Pause the export", "repeat that"]);
    },
  );

  it.each([true, false])(
    "repeats a question whose second playing was cut by another call too (conversation=%s)",
    async (conversation) => {
      const { phone, next, sent } = await beingAsked(conversation);
      await phone.emit({ type: "audio", id: "call", on: false });
      await phone.emit({ type: "audio", id: "call", on: true });
      await phone.playback("started");
      await phone.emit({ type: "audio", id: "call", on: false });
      native.localSpeak.mockClear();
      await phone.emit({ type: "audio", id: "call", on: true });
      // It is not played a third time.
      expect(native.localSpeak.mock.calls).toMatchObject([[{ input: { text: "I'm back." } }]]);
      await phone.playedOut();
      expect(call).toMatchObject({ phase: "listening", pending: true });
      next();
      await act(async () => void call.sendText("Director, confirm"));
      expect(sent()).toEqual(["Pause the export", "repeat that"]);
    },
  );

  describe("an answer that another call or app cut off", () => {
    const speech = "Morgan has it. It is due on Friday.";
    let stream: { input: StreamRequest; end: () => void; drop: () => void };
    let questions = 0;
    const answer: VoiceDirectorReply = {
      handled: true,
      speech,
      tool: null,
      screen: null,
      pending: false,
      directorThreadId: null,
      directorName: "Director",
    };
    const send = (...events: VoiceDirectorStreamEvent[]) =>
      act(async () => {
        for (const event of events) stream.input.onEvent(event);
        await vi.advanceTimersByTimeAsync(0);
      });
    const sentence = (index: number, text: string): VoiceDirectorStreamEvent[] => [
      { type: "sentence", index, text, filler: false },
      {
        type: "audio",
        index,
        audioBase64: "A".repeat(64_000),
        sampleRate: 24_000,
        mimeType: "audio/wav",
      },
      { type: "spoken", index, spoken: true },
    ];
    const done = () =>
      act(async () => {
        stream.input.onEvent({ type: "done" });
        stream.end();
        await vi.advanceTimersByTimeAsync(0);
      });
    /** What the server was asked to turn into speech, apart from the stream. */
    const spokenAgain = () =>
      native.localSpeak.mock.calls.map(
        ([request]: unknown[]) => (request as { input: { text: string } }).input.text,
      );
    const hold = (phone: ReturnType<typeof installPhone>, on: boolean) =>
      phone.emit({ type: "audio", id: "call", on: !on });
    const start = async (phoneCall = true, voiceTurnRetry = false) => {
      await useSwitch(phoneCall, true, voiceTurnRetry);
      questions = 0;
      native.directorStream.mockImplementation(({ input }) => {
        if (input.turn.action === "start") {
          input.onEvent({ type: "reply", reply: { ...answer, speech: "Hey." } });
          return Promise.resolve({ _tag: "Success", value: null });
        }
        questions++;
        return new Promise((resolve) => {
          stream = {
            input,
            end: () => resolve({ _tag: "Success", value: null }),
            drop: () => resolve({ _tag: "Failure", cause: new Error("Network request failed") }),
          };
        });
      });
      const phone = installPhone();
      await open();
      if (phoneCall) await phone.playedOut();
      else {
        await act(async () => native.listen.mock.calls.at(-1)![1]({ didJustFinish: true }));
        await advance(200);
      }
      native.localSpeak.mockClear();
      await act(async () => void call.sendText("Who owns it"));
      return phone;
    };

    it("is played once after the call, and nothing is asked again", async () => {
      const phone = await start();
      await send(...sentence(0, "Morgan has it."));
      await phone.playback("started");
      await hold(phone, true);
      expect(call).toMatchObject({ onHold: true, phase: "idle" });
      // The rest of it arrives while the other call is going on.
      await send(...sentence(1, "It is due on Friday."), { type: "reply", reply: answer });
      await done();
      expect(call.lines.at(-1)?.text).toBe(speech);
      await advance(60_000);
      expect(spokenAgain()).toEqual([]);
      await hold(phone, false);
      expect(spokenAgain().join(" ")).toBe(`I'm back. ${speech}`);
      await phone.playedOut();
      expect(call.phase).toBe("listening");

      native.localSpeak.mockClear();
      await hold(phone, true);
      await hold(phone, false);
      expect(spokenAgain().join(" ")).toBe("I'm back.");
      expect(questions).toBe(1);
    });

    it("is still fetched when the server restarts during the other call, and said after it", async () => {
      const phone = await start(true, true);
      const { turnId } = stream.input.turn;
      expect(turnId).toBeTruthy();
      await hold(phone, true);
      await act(async () => stream.drop());
      await advance(600);
      expect(questions).toBe(2);
      expect(stream.input.turn.turnId).toBe(turnId);
      expect(phone.queueAudio).toHaveBeenCalledOnce();
      await send(...sentence(0, speech), { type: "reply", reply: answer });
      await done();
      expect(spokenAgain()).toEqual([]);
      await hold(phone, false);
      expect(spokenAgain().join(" ")).toBe(`I'm back. ${speech}`);
      expect(call.reconnecting).toBe(false);
      expect(questions).toBe(2);
    });

    it("is not fetched any more after a hang-up from the lock screen", async () => {
      const phone = await start(true, true);
      lock();
      await act(async () => stream.drop());
      expect(call.reconnecting).toBe(true);
      const starts = phone.start.mock.calls.length;
      await phone.emit({ type: "ended", id: "call", by: "phone" });
      expect(call).toMatchObject({ active: false, phase: "idle", reconnecting: false });
      await advance(60_000);
      expect(questions).toBe(1);
      expect(phone.start).toHaveBeenCalledTimes(starts);
      expect(phone.queueAudio).toHaveBeenCalledOnce();
      expect(spokenAgain()).toEqual([]);
    });

    it("waits for an answer that is still being written when the call is over", async () => {
      const phone = await start();
      await send(...sentence(0, "Morgan has it."));
      await phone.playback("started");
      await hold(phone, true);
      await hold(phone, false);
      expect(call.phase).toBe("thinking");
      await send(...sentence(1, "It is due on Friday."), { type: "reply", reply: answer });
      await done();
      expect(spokenAgain().join(" ")).toBe(`I'm back. ${speech}`);
      expect(questions).toBe(1);
    });

    it("is played after a call that began while it was thought up", async () => {
      const phone = await start();
      await hold(phone, true);
      await send(...sentence(0, speech), { type: "reply", reply: answer });
      await done();
      expect(spokenAgain()).toEqual([]);
      await hold(phone, false);
      expect(spokenAgain().join(" ")).toBe(`I'm back. ${speech}`);
      expect(questions).toBe(1);
    });

    it("is not played again when it was heard to its end", async () => {
      const phone = await start();
      await send(...sentence(0, speech), { type: "reply", reply: answer });
      await done();
      await phone.playedOut();
      expect(call.phase).toBe("listening");
      await hold(phone, true);
      await hold(phone, false);
      expect(spokenAgain().join(" ")).toBe("I'm back.");
    });

    it("is not kept when another call comes just before the Director listens again", async () => {
      const phone = await start();
      await send(...sentence(0, speech), { type: "reply", reply: answer });
      await done();
      await phone.playback("started");
      await phone.playback("ended");
      expect(call.phase).toBe("speaking");
      await hold(phone, true);
      await advance(5000);
      await hold(phone, false);
      expect(spokenAgain().join(" ")).toBe("I'm back.");
      await phone.playedOut();
      expect(call.phase).toBe("listening");
      expect(questions).toBe(1);
    });

    it("is repeated before a yes, when the connection was lost before the whole question", async () => {
      const phone = await start();
      const question = { ...answer, speech: "The export is slow. Pause it?", pending: true };
      await send(...sentence(0, "The export is slow."), { type: "reply", reply: question });
      await act(async () => stream.end());
      await phone.playedOut();
      expect(spokenAgain()).toEqual(["Pause it?"]);
      await phone.playedOut();
      expect(call).toMatchObject({ phase: "listening", pending: true });
      await act(async () => void call.sendText("Director, confirm"));
      expect(stream.input.turn).toMatchObject({ text: "repeat that", unheard: true });
    });

    it("is not taken for whole because an answer given up before it ends late", async () => {
      const phone = await start();
      await send(...sentence(0, "Let me see."));
      await phone.playback("started");
      const first = stream;
      await act(async () => void call.sendText("Who owns it now?"));
      await advance();
      expect(first.input.signal.aborted).toBe(true);
      await send(...sentence(0, "Morgan has it."), { type: "reply", reply: answer });
      first.input.onEvent({ type: "done" });
      await act(async () => stream.end());
      await phone.playedOut();
      expect(spokenAgain()).toEqual(["It is due on Friday."]);
    });

    it("tells the Director how far it got, also when the second playing was talked over", async () => {
      const phone = await start();
      const long =
        "Morgan has it and will finish the last part. It is due on Friday afternoon. Then the export can start again.";
      await send(...sentence(0, long), { type: "reply", reply: { ...answer, speech: long } });
      await done();
      await phone.playback("started");
      await hold(phone, true);
      await hold(phone, false);
      await phone.playback("started");
      await phone.playback("ended");
      await phone.playback("started");
      await act(async () => void call.interruptAndListen());
      await advance(200);
      await act(async () => void call.sendText("Who else?"));
      // Only the sentences played to their end count.
      expect(stream.input.turn.heard).toBe("Morgan has it and will finish the last part.");
    });

    it.each([
      ["a notification was looked at", ["inactive", "active"], "while it was said"],
      ["the app was left", ["background", "active"], "before it was said"],
      ["the app was left", ["background", "active"], "while it was said"],
    ])(
      "is not played again when the voice failed later (%s, %s, %s)",
      async (_why, states, when) => {
        await start(false);
        const leave = async () => {
          for (const state of states) await appState(state);
        };
        if (when === "before it was said") await leave();
        await send(...sentence(0, "Morgan has it."));
        await act(async () =>
          native.listen.mock.calls.at(-1)![1]({ didJustFinish: false, currentTime: 0.06 } as never),
        );
        if (when === "while it was said") await leave();
        // That sentence was heard to its end all the same.
        await act(async () => native.listen.mock.calls.at(-1)![1]({ didJustFinish: true }));
        const [text] = sentence(1, "It is due on Friday.");
        await send(
          text!,
          { type: "spoken", index: 1, spoken: false },
          { type: "reply", reply: answer },
        );
        await done();
        await advance(200);
        expect(spokenAgain()).toEqual([]);
        expect(call).toMatchObject({ phase: "listening", voiceNote: "text" });
      },
    );

    it.each([
      ["inactive", 1],
      ["background", 2],
    ])(
      "without Natural Conversation, %s while it broke off: played %s time(s)",
      async (state, times) => {
        await useSwitch(false);
        installPhone();
        await open();
        await act(async () => native.listen.mock.calls.at(-1)![1]({ didJustFinish: true }));
        await advance(200);
        native.localSpeak.mockClear();
        answerNext(speech);
        await act(async () => void call.sendText("Who owns it"));
        await advance();
        await act(async () =>
          native.listen.mock.calls.at(-1)![1]({ didJustFinish: false, currentTime: 0.06 } as never),
        );
        await appState(state);
        await advance(60_000);
        await unlock();
        await advance();
        expect(spokenAgain()).toEqual(Array.from({ length: times }, () => speech));
      },
    );

    it("is dropped once the person asks something else", async () => {
      const phone = await start();
      await send(...sentence(0, "Morgan has it."));
      await phone.playback("started");
      await hold(phone, true);
      const first = stream;
      await act(async () => void call.sendText("What is next?"));
      await advance();
      expect(first.input.signal.aborted).toBe(true);
      expect(stream).not.toBe(first);
      await send(...sentence(0, "Nothing else."), {
        type: "reply",
        reply: { ...answer, speech: "Nothing else." },
      });
      await done();
      await hold(phone, false);
      expect(spokenAgain().join(" ")).toBe("I'm back. Nothing else.");
      expect(questions).toBe(2);
    });

    it("is played once more when the app was left in the middle of it", async () => {
      await start(false);
      await send(...sentence(0, speech), { type: "reply", reply: answer });
      await done();
      const started = { didJustFinish: false, currentTime: 0.06 };
      await act(async () => native.listen.mock.calls.at(-1)![1](started));
      await appState("background");
      await advance(60_000);
      native.play.mockClear();
      await unlock();
      await advance();
      expect(spokenAgain().join(" ")).toBe(speech);
      expect(native.play).toHaveBeenCalledOnce();
      await act(async () => native.listen.mock.calls.at(-1)![1]({ didJustFinish: true }));
      await advance(200);
      await appState("background");
      await unlock();
      await advance(1000);
      expect(spokenAgain().join(" ")).toBe(speech);
      expect(questions).toBe(1);
    });
  });

  it.each(["no clip arrives", "the clip will not play"])(
    "has a question read by the iPhone's own voice repeated before a yes, when %s",
    async (how) => {
      const phone = installPhone();
      await open();
      await phone.playedOut();
      lock();
      const deviceSaid = () => native.speak.mock.calls.map(([text]) => text);
      const deviceDone = async () => {
        await act(async () => native.speak.mock.calls.at(-1)![1].onDone());
        await advance(200);
      };
      const question = "Pause the export?";
      answerNext(question, true);
      if (how === "the clip will not play") {
        await act(async () => void call.sendText("Pause the export"));
        await phone.playback("failed");
      } else {
        native.localSpeak.mockRejectedValueOnce(new Error("busy"));
        await act(async () => void call.sendText("Pause the export"));
      }
      await advance(2000);
      expect(deviceSaid()).toEqual([question]);
      await deviceDone();
      expect(call.phase).toBe("listening");
      answerNext(question, true);
      await act(async () => void call.sendText("Director, confirm"));
      expect(asked().at(-1)).toBe("repeat that");
    },
  );

  it.each([true, false])("says where the rest of a broken-off notice is (phone=%s)", async (on) => {
    await useSwitch(on, true);
    native.directorStream.mockImplementation(async ({ input }) => {
      const greeting = { handled: true, speech: "Hey, Director here.", tool: null, screen: null };
      const director = { pending: false, directorThreadId: null, directorName: "Director" };
      input.onEvent({ type: "reply", reply: { ...greeting, ...director } });
      return { _tag: "Success", value: null };
    });
    const phone = installPhone();
    await open();
    if (on) {
      await phone.playback("started");
      await phone.playback("failed");
    } else {
      const started = { didJustFinish: false, currentTime: 0.06 };
      await act(async () => native.listen.mock.calls.at(-1)![1](started));
      await advance(60_000);
    }
    await advance();
    const rest = native.speak.mock.calls.map(([text]) => text);
    expect(rest).toEqual(on ? ["I can't say the rest right now. It's on your screen."] : []);
    if (!on) return;
    await act(async () => native.speak.mock.calls[0]![1].onDone());
    await advance(200);
    expect(call.phase).toBe("listening");
  });

  it("tries a session call again after the phone call that kept it from starting", async () => {
    const phone = installPhone();
    phone.beginCall.mockResolvedValueOnce({ started: false, reason: "busy" });
    await open(true);
    expect(call.error).toContain("Finish your phone call first");
    await act(async () => {
      void call.retryCall();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(call).toMatchObject({ error: null, phoneCall: true });
    expect(call.lines.at(-1)?.text).toContain("work on");
  });

  it("listens for an interruption again after unmuting while the Director talks", async () => {
    const phone = installPhone();
    await open();
    await phone.playback("started");
    const monitors = () => phone.start.mock.calls.filter(([, monitor]) => monitor).length;
    expect(monitors()).toBe(1);
    await phone.emit({ type: "muted", id: "call", muted: true });
    expect(call.phase).toBe("speaking");
    expect(phone.cancel).toHaveBeenCalled();
    await phone.emit({ type: "muted", id: "call", muted: false });
    expect(call.phase).toBe("speaking");
    expect(monitors()).toBe(2);
    answerNext("Morgan has it.");
    for (let i = 0; i < 4; i++) await phone.sample("Who owns it");
    expect(call.phase).toBe("listening");
  });

  it.each(["muted", "on hold"])("hangs up half an hour after it was %s", async (why) => {
    const phone = installPhone();
    await open();
    await phone.playedOut();
    const close = (closed: boolean) =>
      phone.emit(
        why === "muted"
          ? { type: "muted", id: "call", muted: closed }
          : { type: "audio", id: "call", on: !closed },
      );
    await close(true);
    await advance(25 * 60_000);
    // The ten minutes of listening go on where they were.
    await close(false);
    if (why === "on hold") await phone.playedOut();
    await phone.quiet(1);
    expect(call.active).toBe(true);
    await close(true);
    await advance(29 * 60_000);
    expect(call.active).toBe(true);
    await advance(2 * 60_000);
    expect(call.active).toBe(false);
    expect(phone.endCall).toHaveBeenCalledWith("call");
  });

  it("does not take a mute for somebody speaking", async () => {
    const phone = installPhone();
    await open();
    await phone.playedOut();
    const spoken = phone.queueAudio.mock.calls.length;
    for (let minute = 0; minute < 9; minute++) {
      await phone.emit({ type: "muted", id: "call", muted: true });
      await phone.emit({ type: "muted", id: "call", muted: false });
      await phone.quiet(1);
    }
    expect(phone.queueAudio).toHaveBeenCalledTimes(spoken);
    await phone.quiet(2, () => phone.queueAudio.mock.calls.length > spoken);
    expect(call.lines.at(-1)?.text).toContain("been quiet");
  });

  it("neither talks nor listens in the background without a phone call", async () => {
    installPhone();
    await useSwitch(false);
    await open();
    await act(async () => native.listen.mock.calls.at(-1)![1]({ didJustFinish: true }));
    await advance(200);
    const answer = Promise.withResolvers<Awaited<ReturnType<typeof native.director>>>();
    native.director.mockReturnValueOnce(answer.promise);
    await act(async () => void call.sendText("Who owns it"));
    native.play.mockClear();
    await appState("background");
    const starts = vi.mocked(native.bridge!.start).mock.calls.length;
    const value = { handled: true, pending: false, speech: "Morgan has it.", agenda: [] };
    answer.resolve({ _tag: "Success", value });
    await advance(5000);
    expect(native.play).not.toHaveBeenCalled();
    expect(native.speak).not.toHaveBeenCalled();
    expect(vi.mocked(native.bridge!.start).mock.calls).toHaveLength(starts);
    expect(native.recorder.record).not.toHaveBeenCalled();
    await unlock();
    expect(native.play).toHaveBeenCalledOnce();
    // The device's voice was not speaking, so there was nothing of it to pause.
    expect(native.hush).not.toHaveBeenCalled();
    expect(native.unhush).not.toHaveBeenCalled();
  });

  it("holds a sentence that is ready only after the app was left", async () => {
    installPhone();
    await useSwitch(false);
    const clip = Promise.withResolvers<Awaited<ReturnType<typeof native.localSpeak>>>();
    native.localSpeak.mockReturnValueOnce(clip.promise);
    await open();
    await appState("background");
    clip.resolve({ _tag: "Success", value: { audioBase64: "clip" } });
    await advance(5000);
    expect(native.play).not.toHaveBeenCalled();
    await unlock();
    expect(native.play).toHaveBeenCalledOnce();
  });

  it("goes on talking in the background in a phone call", async () => {
    installPhone();
    await open();
    await appState("background");
    expect(native.hush).not.toHaveBeenCalled();
    expect(call.phase).toBe("speaking");
  });

  it.each([true, false])(
    "lets the device's voice go on only in a phone call: %s",
    async (phone) => {
      installPhone();
      await useSwitch(phone);
      native.localSpeak.mockRejectedValueOnce(new Error("offline"));
      await open();
      expect(native.speak).toHaveBeenCalledOnce();
      await appState("background");
      expect(native.hush).toHaveBeenCalledTimes(phone ? 0 : 1);
      await unlock();
      expect(native.unhush).toHaveBeenCalledTimes(phone ? 0 : 1);
      expect(native.stop).not.toHaveBeenCalled();
    },
  );

  it("asks nobody whether a turn is over outside a phone call", async () => {
    const phone = installPhone();
    await useSwitch(false, true);
    native.directorStream.mockImplementation(async ({ input }) => {
      const reply = { handled: true, speech: "Hey.", tool: null, screen: null, pending: false };
      if (input.turn.action === "start")
        input.onEvent({
          type: "reply",
          reply: { ...reply, directorThreadId: null, directorName: "Director" },
        });
      return { _tag: "Success", value: null };
    });
    native.bridge = {
      ...native.bridge!,
      snapshot: async () => ({ audioBase64: "AAAA", sampleRate: 16_000 }),
    } as DirectorSpeechModule;
    const talk = async () => {
      for (let i = 0; i < 4; i++) await phone.sample("Who owns it");
      for (let i = 0; i < 9; i++) await phone.sample("Who owns it", -70);
    };
    await open();
    await act(async () => native.listen.mock.calls.at(-1)![1]({ didJustFinish: true }));
    await advance(200);
    expect(call.phase).toBe("listening");
    await talk();
    expect(native.turnEnd).not.toHaveBeenCalled();
    await act(async () => call.hangUp());

    await useSwitch(true, true);
    await open();
    await phone.playedOut();
    expect(call.phase).toBe("listening");
    await talk();
    expect(native.turnEnd).toHaveBeenCalled();
  });

  describe("with one enrolled voice", () => {
    const enrolled = { available: true, enrolled: true, on: true, enrolledAt: null };
    const heard = { scored: true, complete: true, silenceMs: 350 };
    const start = async (lock: object = enrolled) => {
      const phone = installPhone();
      native.bridge = {
        ...native.bridge!,
        snapshot: async () => ({ audioBase64: "AAAA", sampleRate: 16_000 }),
      } as DirectorSpeechModule;
      native.voiceLock.mockResolvedValueOnce({ _tag: "Success", value: lock });
      native.directorStream.mockImplementation(async ({ input }) => {
        const reply = { handled: true, speech: "Hey.", tool: null, screen: null, pending: false };
        if (input.turn.action === "start")
          input.onEvent({
            type: "reply",
            reply: { ...reply, directorThreadId: null, directorName: "Director" },
          });
        return { _tag: "Success", value: null };
      });
      await useSwitch(true, true);
      await open();
      return phone;
    };
    const says = (value: object) =>
      native.turnEnd.mockResolvedValue({ _tag: "Success", value: { ...heard, ...value } });
    afterEach(() => void native.turnEnd.mockResolvedValue({ _tag: "Failure" }));

    it("does not stop for someone else, and stops for the enrolled person", async () => {
      const phone = await start();
      says({ text: "", speaker: "other" });
      for (let i = 0; i < 20; i++) await phone.sample("Who owns it");
      expect(call.phase).toBe("speaking");
      says({ text: "Who owns it", speaker: "owner", clear: true });
      for (let i = 0; i < 12; i++) await phone.sample("Who owns it");
      expect(call.phase).toBe("listening");
    });

    it("ends the turn while others go on talking, with the words the server kept", async () => {
      const phone = await start();
      await phone.playedOut();
      expect(call.phase).toBe("listening");
      says({ text: "What is next?", speaker: "owner", clear: true, quietMs: 1_200 });
      for (let i = 0; i < 16; i++) await phone.sample("What is next and the game tonight");
      const turns = native.directorStream.mock.calls.map(([{ input }]) => input.turn);
      expect(turns.at(-1)).toMatchObject({ action: "utterance", text: "What is next?" });
      expect(native.localTranscribe).not.toHaveBeenCalled();
    });

    it("keeps the microphone closed when a muted turn is called off", async () => {
      const phone = await start();
      await phone.playedOut();
      let signal: AbortSignal | undefined;
      native.directorStream.mockImplementation(({ input }) => {
        signal = input.signal;
        return new Promise(() => {});
      });
      await act(async () => void call.sendText("What needs me?"));
      await advance();
      await phone.emit({ type: "muted", id: "call", muted: true });
      expect(call).toMatchObject({ phase: "thinking", muted: true, canCancel: true });
      const starts = phone.start.mock.calls.length;
      await act(async () => call.interruptAndListen());
      await advance(1_000);
      expect(signal?.aborted).toBe(true);
      expect(phone.start).toHaveBeenCalledTimes(starts);
      expect(call).toMatchObject({ phase: "idle", muted: true });
      await phone.emit({ type: "muted", id: "call", muted: false });
      await advance(1_000);
      expect(call.phase).toBe("listening");
    });

    it("listens behind the lock screen after a turn was called off", async () => {
      const phone = await start();
      await phone.playedOut();
      native.directorStream.mockImplementation(() => new Promise(() => {}));
      await act(async () => void call.sendText("What needs me?"));
      await advance();
      lock();
      await act(async () => call.interruptAndListen());
      await advance(200);
      expect(call.phase).toBe("listening");
    });

    it("does not wait for the phone's own words when the server has them", async () => {
      const phone = await start();
      await phone.playedOut();
      phone.finish.mockReturnValue(new Promise(() => {}));
      says({ text: "What is next?", speaker: "owner", clear: true });
      phone.cancel.mockClear();
      for (let i = 0; i < 6; i++) await phone.sample("What is next");
      for (let i = 0; i < 20; i++) await phone.sample("What is next", -70);
      const turns = native.directorStream.mock.calls.map(([{ input }]) => input.turn);
      expect(turns.at(-1)).toMatchObject({ action: "utterance", text: "What is next?" });
      expect(phone.cancel).toHaveBeenCalled();
      expect(phone.finish).not.toHaveBeenCalled();
      expect(native.localTranscribe).not.toHaveBeenCalled();
    });

    it("takes the server's words when they come while the phone is still writing", async () => {
      const phone = await start();
      await phone.playedOut();
      let answer = (_: unknown) => {};
      native.turnEnd.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      phone.finish.mockImplementationOnce(async () => {
        const value = { ...heard, text: "What is next?", speaker: "owner", clear: true };
        answer({ _tag: "Success", value });
        await vi.advanceTimersByTimeAsync(0);
        return { text: "What is text", uri: "file:///call.wav" };
      });
      for (let i = 0; i < 6; i++) await phone.sample("What is next");
      for (let i = 0; i < 30; i++) await phone.sample("What is next", -70);
      const turns = native.directorStream.mock.calls.map(([{ input }]) => input.turn);
      expect(turns.at(-1)).toMatchObject({ action: "utterance", text: "What is next?" });
      expect(native.localTranscribe).not.toHaveBeenCalled();
    });

    it("waits for the phone when it heard quiet words after the pause", async () => {
      const phone = await start({ ...enrolled, enrolled: false, on: false });
      await phone.playedOut();
      says({ text: "What is next?" });
      const words = "What is next for the Miller wedding";
      phone.finish.mockResolvedValueOnce({ text: words, uri: null });
      for (let i = 0; i < 6; i++) await phone.sample("What is next");
      for (let i = 0; i < 30; i++) await phone.sample(words, -70);
      expect(phone.finish).toHaveBeenCalled();
      const turns = native.directorStream.mock.calls.map(([{ input }]) => input.turn);
      expect(turns.at(-1)).toMatchObject({ action: "utterance", text: words });
    });

    it("falls silent for a stranger's stop, and sends nothing", async () => {
      const phone = await start();
      const turns = native.directorStream.mock.calls.length;
      says({ text: "", speaker: "other", stop: true });
      native.localTranscribe.mockResolvedValueOnce({ _tag: "Success", value: { text: "" } });
      for (let i = 0; i < 12; i++) await phone.sample("Quiet you");
      expect(call.phase).toBe("listening");
      for (let i = 0; i < 30; i++) await phone.sample("Quiet you", -70);
      await advance(500);
      expect(native.directorStream.mock.calls).toHaveLength(turns);
      expect(call.lines.map((line) => line.text).join()).not.toContain("Sorry");
      expect(call.error).toBeNull();
      expect(call.phase).toBe("listening");
    });

    it("stays silent after a stranger's stop that the server then fails to write out", async () => {
      const phone = await start();
      const turns = native.directorStream.mock.calls.length;
      says({ text: "", speaker: "other", stop: true });
      phone.finish.mockResolvedValueOnce({ text: "", uri: "file:///call.wav" });
      native.localTranscribe.mockResolvedValueOnce({ _tag: "Failure", value: { text: "" } });
      const lines = call.lines.length;
      for (let i = 0; i < 12; i++) await phone.sample("Quiet you");
      for (let i = 0; i < 30; i++) await phone.sample("Quiet you", -70);
      await advance(500);
      expect(native.localTranscribe).toHaveBeenCalled();
      expect(native.directorStream.mock.calls).toHaveLength(turns);
      expect(call.lines).toHaveLength(lines);
      expect(call.error).toBeNull();
      expect(call.phase).toBe("listening");
    });

    it("falls back to the phone's own words when the server cannot listen", async () => {
      const phone = await start();
      await phone.playedOut();
      native.localTranscribe.mockResolvedValueOnce({ _tag: "Failure", value: { text: "" } });
      for (let i = 0; i < 4; i++) await phone.sample("What is next");
      for (let i = 0; i < 30; i++) await phone.sample("What is next", -70);
      // What the phone's own recognizer settled on when it stopped.
      const turns = native.directorStream.mock.calls.map(([{ input }]) => input.turn);
      expect(turns.at(-1)).toMatchObject({ action: "utterance", text: "Who owns it?" });
    });

    it("falls back to the phone's own words when the server hangs", async () => {
      const phone = await start();
      await phone.playedOut();
      native.localTranscribe.mockReturnValueOnce(new Promise(() => {}));
      for (let i = 0; i < 4; i++) await phone.sample("What is next");
      for (let i = 0; i < 30; i++) await phone.sample("What is next", -70);
      expect(call.phase).toBe("transcribing");
      await advance(12_000);
      const turns = native.directorStream.mock.calls.map(([{ input }]) => input.turn);
      expect(turns.at(-1)).toMatchObject({ action: "utterance", text: "Who owns it?" });
    });

    it("never sends the words the phone wrote down itself", async () => {
      const phone = await start();
      await phone.playedOut();
      native.localTranscribe.mockResolvedValueOnce({ _tag: "Success", value: { text: "" } });
      const before = native.directorStream.mock.calls.length;
      for (let i = 0; i < 4; i++) await phone.sample("Did you see the game");
      for (let i = 0; i < 30; i++) await phone.sample("Did you see the game", -70);
      expect(native.localTranscribe).toHaveBeenCalledOnce();
      expect(native.directorStream.mock.calls).toHaveLength(before);
      expect(call.phase).toBe("listening");
    });
  });

  it("keeps the confirm button off while the phone is locked", async () => {
    const phone = installPhone();
    answerNext("Pause the export?", true);
    await open();
    await phone.playedOut();
    lock();
    await act(async () => call.confirmPending());
    expect(asked()).toEqual([]);
    await unlock();
    await act(async () => call.confirmPending());
    expect(asked()).toHaveLength(1);
  });

  it("answers iOS's check that the app still runs, and hangs up after a long silence", async () => {
    const phone = installPhone();
    await open();
    await phone.emit({ type: "ping", id: "call" });
    expect(phone.answerPing).toHaveBeenCalledWith("call");
    await phone.playedOut();
    await phone.quiet(11, () => phone.queueAudio.mock.calls.length > 1);
    expect(call.lines.at(-1)?.text).toContain("been quiet");
    await phone.playedOut();
    expect(call.active).toBe(false);
    expect(phone.endCall).toHaveBeenCalledWith("call");
  });

  it.each(["switch off", "older app"])("keeps today's call with the %s", async (why) => {
    const phone = installPhone();
    if (why === "switch off") await useSwitch(false);
    else native.bridge = { ...native.bridge!, beginCall: undefined };
    await open();
    expect(phone.beginCall).not.toHaveBeenCalled();
    expect(phone.queueAudio).not.toHaveBeenCalled();
    expect(native.play).toHaveBeenCalledOnce();
    expect(call.phoneCall).toBe(false);
  });

  it("tells the phone while a call is open in the app, so that a ring counts it as busy", async () => {
    const phone = installPhone();
    await useSwitch(false);
    await open();
    expect(phone.beginCall).not.toHaveBeenCalled();
    expect(phone.setInAppCall.mock.calls).toEqual([[true]]);
    await act(async () => call.hangUp());
    expect(phone.setInAppCall.mock.calls).toEqual([[true], [false]]);
  });

  it("keeps the call in the app when iOS refuses it, and waits when the phone is in use", async () => {
    const phone = installPhone();
    phone.beginCall.mockResolvedValueOnce({ started: false, reason: "callkit-1" });
    await open();
    expect(call.lines[0]?.text).toContain("only while the app stays open");
    expect(native.play).toHaveBeenCalledOnce();
    await act(async () => call.hangUp());

    phone.beginCall.mockResolvedValueOnce({ started: false, reason: "busy" });
    await open();
    expect(call.error).toContain("Finish your phone call first");
    expect(native.play).toHaveBeenCalledOnce();
    await act(async () => {
      void call.retryCall();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(call).toMatchObject({ error: null, phoneCall: true, phase: "speaking" });
  });
});

describe("a server that is away for a moment", () => {
  type Turn = StreamRequest["turn"];
  type Outcome = "dropped" | "refused" | "held" | VoiceDirectorReply;
  const failure = (tag?: string) => ({
    _tag: "Failure",
    cause: Object.assign(new Error("Network request failed"), tag ? { _tag: tag } : {}),
  });
  const answer: VoiceDirectorReply = {
    handled: true,
    speech: "Morgan has it.",
    tool: null,
    screen: null,
    pending: false,
    directorThreadId: null,
    directorName: "Director",
  };
  const question = { ...answer, speech: "Pause the export?", pending: true };
  /** What becomes of the next turns. They are answered when nothing else is said here. */
  let outcomes: Outcome[] = [];
  let turns: Turn[] = [];
  let ends: Turn[] = [];
  let letGo: (() => void)[] = [];

  const outcomeOf = async (turn: Turn) => {
    turns.push(turn);
    let outcome = outcomes.shift() ?? answer;
    if (outcome === "held") {
      await new Promise<void>((resolve) => letGo.push(resolve));
      outcome = answer;
    }
    if (outcome === "dropped") return failure();
    if (outcome === "refused") return failure("EnvironmentHttpForbiddenError");
    return outcome;
  };
  const start = async (conversation: boolean, voiceTurnRetry = true) => {
    native.configs = new Map([
      [
        "machine",
        {
          settings: { director2: { voiceDirectorConversation: conversation } },
          environment: { capabilities: voiceTurnRetry ? { voiceTurnRetry } : {} },
        },
      ],
    ]);
    native.directorStream.mockImplementation(async ({ input }) => {
      let reply: VoiceDirectorReply = { ...answer, speech: "Hey." };
      if (input.turn.action !== "start") {
        const outcome = await outcomeOf(input.turn);
        if ("_tag" in outcome) return outcome;
        reply = outcome;
        const audio = { audioBase64: "A".repeat(64_000), sampleRate: 24_000 };
        input.onEvent({ type: "sentence", index: 0, text: reply.speech, filler: false });
        input.onEvent({ type: "audio", index: 0, ...audio, mimeType: "audio/wav" });
        input.onEvent({ type: "spoken", index: 0, spoken: true });
      }
      input.onEvent({ type: "reply", reply });
      input.onEvent({ type: "done" });
      return { _tag: "Success", value: null };
    });
    native.director.mockImplementation((async ({ input }: { input: Turn }) => {
      if (input.action === "start") return { _tag: "Success", value: { ...answer, agenda: [] } };
      if (input.action === "end") {
        ends.push(input);
        return ends.length < 3 ? failure() : { _tag: "Success", value: answer };
      }
      const outcome = await outcomeOf(input);
      return "_tag" in outcome ? outcome : { _tag: "Success", value: outcome };
    }) as unknown as typeof native.director);
    await act(async () => {
      renderer.update(
        <MobileDirectorCallProvider>
          <Observer />
        </MobileDirectorCallProvider>,
      );
    });
    await open();
    await playedOut();
  };
  const playedOut = async () => {
    await act(async () => native.listen.mock.calls.at(-1)![1]({ didJustFinish: true }));
    await advance(200);
  };
  const say = (text: string) => act(async () => void call.sendText(text));
  const told = (text: string) => call.lines.filter((line) => line.text === text).length;

  beforeEach(() => {
    outcomes = [];
    turns = [];
    ends = [];
    letGo = [];
    let ids = 0;
    native.uuid.mockImplementation(() => `id-${++ids}`);
  });
  afterEach(() => {
    native.configs = new Map();
    native.uuid.mockReset().mockReturnValue("call");
    native.director.mockReset().mockResolvedValue({
      _tag: "Success",
      value: { handled: true, pending: false, speech: "", agenda: [] },
    } as never);
  });

  describe("and a turn that is called off", () => {
    it.each([true, false])("is not sent again (the server knows turns: %s)", async (known) => {
      await start(true, known);
      outcomes = known ? ["dropped", "dropped", "dropped"] : ["held"];
      await say("Pause the export");
      await advance(300);
      const sent = turns.length;
      expect(call).toMatchObject({ phase: "thinking", canCancel: true });
      await act(async () => call.interruptAndListen());
      expect(call).toMatchObject({ phase: "listening", error: null, reconnecting: false });
      // An older server may answer all the same.
      await act(async () => letGo[0]?.());
      await advance(5_000);
      expect(turns).toHaveLength(sent);
      expect(told("Morgan has it.")).toBe(0);
      outcomes = [];
      await say("What is waiting?");
      await advance(300);
      expect(turns).toHaveLength(sent + 1);
      expect(turns.at(-1)).toMatchObject({ text: "What is waiting?" });
      expect(turns.at(-1)).not.toHaveProperty("continues");
      expect(turns.at(-1)).not.toHaveProperty("againAfterMs");
      if (known) expect(turns.at(-1)!.turnId).not.toBe(turns[0]!.turnId);
      expect(told("Morgan has it.")).toBe(1);
    });

    it("can't be called off without Natural Conversation", async () => {
      await start(false);
      outcomes = ["held"];
      await say("Pause the export");
      expect(call).toMatchObject({ phase: "thinking", canCancel: false });
      await act(async () => call.interruptAndListen());
      expect(call.phase).toBe("thinking");
      await act(async () => letGo[0]!());
      await advance(100);
      expect(told("Morgan has it.")).toBe(1);
    });
  });

  describe.each([
    ["Natural Conversation", true],
    ["the plain call", false],
  ])("in %s", (_name, conversation) => {
    it("sends the same turn again until it is answered, and says so meanwhile", async () => {
      await start(conversation);
      outcomes = ["dropped", "dropped"];
      await say("Who owns it?");
      expect(turns).toHaveLength(1);
      expect(call).toMatchObject({ reconnecting: true, phase: "thinking", error: null });
      await advance(500);
      expect(turns).toHaveLength(2);
      expect(call.reconnecting).toBe(true);
      await advance(1000);
      expect(call).toMatchObject({ reconnecting: false, phase: "speaking", error: null });

      // One name for all three, so the server carries out one order.
      expect(turns).toHaveLength(3);
      expect(turns[0]!.turnId).toBeTruthy();
      expect(new Set(turns.map((turn) => turn.turnId)).size).toBe(1);
      expect(new Set(turns.map((turn) => turn.callId)).size).toBe(1);
      expect(turns[0]).not.toHaveProperty("againAfterMs");
      expect(turns[1]!.againAfterMs).toBeGreaterThanOrEqual(500);
      expect(turns[2]!.againAfterMs).toBeGreaterThanOrEqual(1500);
      expect(told("Who owns it?")).toBe(1);
      expect(told("Morgan has it.")).toBe(1);

      await playedOut();
      await say("What is next?");
      expect(turns).toHaveLength(4);
      expect(turns[3]!.turnId).not.toBe(turns[0]!.turnId);
      expect(turns[3]!.callId).toBe(turns[0]!.callId);
      expect(turns[3]).not.toHaveProperty("againAfterMs");
    });

    it("does not repeat what the server refused", async () => {
      await start(conversation);
      outcomes = ["refused"];
      await say("Who owns it?");
      expect(call.reconnecting).toBe(false);
      await advance(60_000);
      expect(turns).toHaveLength(1);
    });

    it("sends a turn once, without a name, to an older server", async () => {
      await start(conversation, false);
      outcomes = ["dropped"];
      await say("Who owns it?");
      expect(call.reconnecting).toBe(false);
      await advance(60_000);
      expect(turns).toHaveLength(1);
      expect(turns[0]).not.toHaveProperty("turnId");
      expect(turns[0]).not.toHaveProperty("againAfterMs");
    });

    it.each(["between two tries", "during one"])(
      "stops for good when hung up %s, and still tells the server",
      async (when) => {
        await start(conversation);
        outcomes = ["dropped", "held"];
        await say("Who owns it?");
        if (when === "during one") await advance(500);
        const sent = turns.length;
        native.play.mockClear();
        native.speak.mockClear();
        native.localSpeak.mockClear();
        native.recorder.record.mockClear();
        await act(async () => void call.hangUp());
        // It does not wait for the server.
        expect(call).toMatchObject({ active: false, phase: "idle", reconnecting: false });
        for (const release of letGo) release();
        await advance(60_000);
        expect(turns).toHaveLength(sent);
        expect(call).toMatchObject({ active: false, phase: "idle", reconnecting: false });
        expect(native.play).not.toHaveBeenCalled();
        expect(native.speak).not.toHaveBeenCalled();
        expect(native.localSpeak).not.toHaveBeenCalled();
        expect(native.recorder.record).not.toHaveBeenCalled();
        expect(native.activate).toHaveBeenLastCalledWith(false);
        expect(ends).toHaveLength(3);
        expect(new Set(ends.map((turn) => turn.callId))).toEqual(new Set([turns[0]!.callId]));
      },
    );

    it("gives up after a while, and Try Again names the same turn", async () => {
      await start(conversation);
      outcomes = Array.from({ length: 40 }, () => "dropped" as const);
      await say("Pause the export");
      await advance(60_000);
      expect(call.reconnecting).toBe(false);
      expect(call.phase).not.toBe("thinking");
      const given = turns.length;
      expect(given).toBeGreaterThan(5);
      expect(given).toBeLessThan(40);
      await advance(60_000);
      expect(turns).toHaveLength(given);

      outcomes = [];
      await act(async () => void call.retryCall());
      await advance();
      expect(turns).toHaveLength(given + 1);
      expect(turns.at(-1)).toMatchObject({
        text: "Pause the export",
        turnId: turns[0]!.turnId,
        callId: turns[0]!.callId,
      });
      // The server may have done it without anybody hearing of it, and has to be told.
      expect(turns.at(-1)!.againAfterMs).toBeGreaterThanOrEqual(120_000);
      expect(told("Morgan has it.")).toBe(1);
    });

    it("leaves a yes from before a restart unanswered when the server asks again", async () => {
      await start(conversation);
      outcomes = [question];
      await say("Pause the export");
      await playedOut();
      outcomes = ["dropped", question];
      await say("Director, confirm");
      await advance(500);
      expect(turns.map((turn) => turn.text)).toEqual([
        "Pause the export",
        "Director, confirm",
        "Director, confirm",
      ]);
      await playedOut();
      await advance(5000);
      expect(call.pending).toBe(true);
      expect(turns).toHaveLength(3);
    });

    it("leaves nothing running when the app goes to the background meanwhile", async () => {
      await start(conversation);
      outcomes = ["dropped", "held"];
      await say("Who owns it?");
      native.recorder.record.mockClear();
      native.play.mockClear();
      await act(async () => {
        native.app.currentState = "background";
        for (const listener of native.app.listeners) listener("background");
        await vi.advanceTimersByTimeAsync(0);
      });
      await advance(500);
      for (const release of letGo) release();
      await advance(60_000);
      expect(call).toMatchObject({ active: true, reconnecting: false });
      expect(call.phase).not.toBe("thinking");
      expect(native.play).not.toHaveBeenCalled();
      expect(native.recorder.record).not.toHaveBeenCalled();
      expect(new Set(turns.map((turn) => turn.turnId)).size).toBe(1);
    });
  });

  it.each([true, false])(
    "after a first sentence was played, says the answer or that it gave up (back=%s)",
    async (back) => {
      installBridge();
      await start(true);
      await say("Anything new?");
      await playedOut();
      expect(call.phase).toBe("listening");
      turns = [];
      const before = told(answer.speech);
      native.directorStream.mockImplementation(async ({ input }) => {
        turns.push(input.turn);
        const audio = { audioBase64: "A".repeat(64_000), sampleRate: 24_000 };
        const sentence = (index: number, text: string, filler: boolean) => {
          input.onEvent({ type: "sentence", index, text, filler });
          input.onEvent({ type: "audio", index, ...audio, mimeType: "audio/wav" });
          input.onEvent({ type: "spoken", index, spoken: true });
        };
        if (turns.length === 1) sentence(0, "Let me look.", true);
        if (turns.length === 1 || !back) return failure();
        sentence(0, answer.speech, false);
        input.onEvent({ type: "reply", reply: answer });
        input.onEvent({ type: "done" });
        return { _tag: "Success", value: null };
      });
      native.play.mockClear();
      await say("Who owns it?");
      expect(native.play).toHaveBeenCalledOnce();
      await playedOut();
      await advance(back ? 600 : 60_000);
      expect(call.reconnecting).toBe(false);
      if (back) {
        expect(native.play).toHaveBeenCalledTimes(2);
        expect(told(answer.speech)).toBe(before + 1);
        await playedOut();
        expect(call.phase).toBe("listening");
      } else {
        expect(call.phase).not.toBe("thinking");
        expect(call.lines.at(-1)?.text).toContain("could not reach the board");
      }
      expect(told("Let me look.")).toBe(0);
    },
  );

  it("keeps the recording and has it written down once the server is back", async () => {
    await start(true);
    native.localTranscribe.mockClear();
    native.localTranscribe
      .mockResolvedValueOnce(failure() as never)
      .mockResolvedValueOnce(failure() as never)
      .mockResolvedValueOnce({ _tag: "Success", value: { text: "Who owns it?" } });
    native.delete.mockClear();
    await act(async () => void call.toggleListening());
    await advance();
    expect(call).toMatchObject({ phase: "transcribing", reconnecting: true });
    expect(native.delete).not.toHaveBeenCalled();
    await advance(1500);
    const sent = (
      native.localTranscribe.mock.calls as unknown as [{ input: { audioBase64: string } }][]
    ).map(([request]) => request.input.audioBase64);
    expect(sent).toEqual(["recording", "recording", "recording"]);
    expect(call.reconnecting).toBe(false);
    expect(turns.map((turn) => turn.text)).toEqual(["Who owns it?"]);
    expect(native.delete).toHaveBeenCalled();
  });

  it("drops the recording when hung up before it was written down", async () => {
    await start(true);
    native.localTranscribe.mockClear();
    native.localTranscribe.mockResolvedValueOnce(failure() as never);
    await act(async () => void call.toggleListening());
    await advance();
    expect(call.reconnecting).toBe(true);
    await act(async () => void call.hangUp());
    await advance(60_000);
    expect(native.localTranscribe).toHaveBeenCalledOnce();
    expect(turns).toEqual([]);
    expect(call).toMatchObject({ active: false, phase: "idle", reconnecting: false });
  });

  it("tells an older server too that the call is over, as often as it takes", async () => {
    await start(true, false);
    await act(async () => void call.hangUp());
    expect(call.active).toBe(false);
    await advance(60_000);
    expect(ends).toHaveLength(3);
  });
});
