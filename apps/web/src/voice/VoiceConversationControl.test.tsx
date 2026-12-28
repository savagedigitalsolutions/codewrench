// @vitest-environment jsdom
import { EnvironmentId, ThreadId, type VoiceDirectorTurn } from "@t3tools/contracts";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import type { createDirectorTalk } from "@t3tools/client-runtime/voice-conversation/director-talk";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { act, type PropsWithChildren, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { createLocalVoiceConnection } from "./localConnection";
import { callDirector, openVoiceConversation } from "./voiceActions";
import { VoiceConversationControl } from "./VoiceConversationControl";

type TalkRequest = Parameters<typeof createDirectorTalk>[0]["request"];
type LocalOptions = Parameters<typeof createLocalVoiceConnection>[0];
const mocks = vi.hoisted(() => ({
  phase: null as EnvironmentConnectionPhase | null,
  openComputer: vi.fn(),
  director: vi.fn<({ input }: { input: VoiceDirectorTurn }) => Promise<unknown>>(),
  directorStream:
    vi.fn<(request: { input: Parameters<TalkRequest>[0] }) => ReturnType<TalkRequest>>(),
  configs: new Map<string, unknown>(),
  status: vi.fn(),
  local: vi.fn<(options: LocalOptions) => unknown>(),
  paid: vi.fn(),
  append: vi.fn(),
  cancelPending: vi.fn(),
  voiceLock: vi.fn(async () => ({ _tag: "Failure" })),
  dispatch: vi.fn(),
  saveSettings: vi.fn(),
}));
vi.mock("../components/computers/openComputerLiveView", () => ({
  openComputerLiveView: mocks.openComputer,
}));
vi.mock("./voiceKeyStatus", () => ({ voiceCommands: mocks }));
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: (command: unknown) => command }));
vi.mock("./localConnection", () => ({ createLocalVoiceConnection: mocks.local }));
vi.mock("./geminiLiveConnection", () => ({ createGeminiLiveConnection: mocks.paid }));
vi.mock("./elevenConnection", () => ({ createElevenConnection: mocks.paid }));
vi.mock("./liveConnection", () => ({ createLiveConnection: mocks.paid }));
vi.mock("../state/threads", () => ({
  threadEnvironment: { startTurn: mocks.dispatch },
  useEnvironmentThread: () => ({
    data: Option.some({ thread: { id: "thread" }, messages: [], activities: [] }),
    status: "live",
  }),
}));
vi.mock("@t3tools/client-runtime/voice-conversation/work-updates", () => ({
  createVoiceWorkObserver: () => () => [],
}));
vi.mock("../state/entities", () => ({
  useThreadShell: () => null,
  useServerConfigs: () => mocks.configs,
}));
vi.mock("./useEnvironmentConnectionPhase", () => ({
  useEnvironmentConnectionPhase: () => mocks.phase,
}));
vi.mock("../state/server", () => ({
  serverEnvironment: { directorBoardLive: () => null, updateSettings: mocks.saveSettings },
}));
vi.mock("../state/query", () => ({ useEnvironmentQuery: () => ({}) }));
vi.mock("../cloud/accountSessionContext", () => ({ useAccountSession: () => ({}) }));
vi.mock("../components/workbench/useWorkbenchStartTurn", () => ({
  useWorkbenchStartTurn: () => mocks.dispatch,
}));
vi.mock("../components/workbench/workbenchPreferences", () => ({ useWorkbenchPreferences: {} }));
vi.mock("../components/workbench/workbenchStore", () => ({ useWorkbenchStore: {} }));
vi.mock("../previewStateStore", () => ({ readThreadPreviewState: vi.fn() }));
vi.mock("../rightPanelStore", () => ({ useRightPanelStore: {} }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("./DirectorVoiceOrb", () => ({
  DirectorVoiceOrb: () => null,
  DirectorMiniEqualizer: () => null,
}));
vi.mock("../components/ui/tooltip", () => ({
  Tooltip: ({ children }: PropsWithChildren) => children,
  TooltipTrigger: ({ render }: { render: ReactElement }) => render,
  TooltipPopup: () => null,
}));
vi.mock("../components/ui/popover", () => ({
  Popover: ({ children }: PropsWithChildren) => children,
  PopoverTrigger: () => null,
  PopoverPopup: ({ children }: PropsWithChildren) => children,
}));

const env = EnvironmentId.make("environment");
const success = (speech: string) => ({
  _tag: "Success",
  value: {
    directorThreadId: null,
    directorName: "Director",
    handled: true,
    pending: false,
    speech,
  },
});
const providers = {
  configured: true,
  geminiConfigured: true,
  elevenLabsConfigured: true,
  localConfigured: true,
};
const state = { phase: "connected", message: "", seconds: 0, muted: false } as const;
let root: ReturnType<typeof createRoot>;
const click = async (selector: string) =>
  act(async () => document.querySelector<HTMLButtonElement>(selector)!.click());
const end = () => click("[data-voice-end-btn]");
const open = async (initialPrompt?: string) =>
  act(async () =>
    callDirector(env, { autoStart: true, ...(initialPrompt ? { initialPrompt } : {}) }),
  );
const actions = () => mocks.director.mock.calls.map(([{ input }]) => input.action);
function pendingReply() {
  let resolve!: (value: unknown) => void;
  const result = new Promise<unknown>((done) => {
    resolve = done;
  });
  mocks.director.mockReturnValueOnce(result);
  return async () =>
    act(async () =>
      resolve({
        ...success("Obsolete"),
        value: {
          ...success("Obsolete").value,
          pending: true,
          actions: [
            { kind: "open_url", label: "Obsolete", url: "https://example.invalid", autoOpen: true },
          ],
        },
      }),
    );
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("open", vi.fn());
  HTMLElement.prototype.scrollIntoView = vi.fn();
  mocks.status.mockResolvedValue({ _tag: "Success", value: providers });
  mocks.director.mockImplementation(async ({ input }) =>
    success(input.action === "start" ? "Welcome" : "Answer"),
  );
  mocks.local.mockImplementation((options) => ({
    start: async () => options.onState(state),
    end: () => options.onState({ ...state, phase: "ended" }),
    dispose: vi.fn(),
    interrupt: vi.fn(),
    cancelPending: mocks.cancelPending,
    append: mocks.append,
  }));
  mocks.paid.mockReturnValue({ start: vi.fn(), dispose: vi.fn() });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<VoiceConversationControl target={null} />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  mocks.configs.clear();
  mocks.phase = null;
});

it("keeps chat provider selection separate and sends offline Director text without audio or agent dispatch", async () => {
  mocks.status.mockResolvedValue({
    _tag: "Success",
    value: { ...providers, localConfigured: false },
  });
  await act(async () =>
    openVoiceConversation({
      environmentId: env,
      threadId: ThreadId.make("thread"),
      name: "Thread",
    }),
  );
  await click("[data-voice-primary-cta]");
  expect(mocks.paid).toHaveBeenCalledOnce();
  mocks.paid.mockClear();
  await open();
  expect(document.querySelector<HTMLInputElement>("input[type=text]")?.disabled).toBe(false);
  await click("[data-voice-chip]");
  expect(actions()).toEqual(["start", "utterance"]);
  expect(mocks.director.mock.calls[0]?.[0].input.localSpeech).toBe(false);
  expect(document.body.textContent).toContain("Answer");
  expect(mocks.paid).not.toHaveBeenCalled();
  expect(mocks.local).not.toHaveBeenCalled();
  expect(mocks.dispatch).not.toHaveBeenCalled();
  await end();
  expect(actions().at(-1)).toBe("end");
});

it("keeps the initial prompt when local microphone setup fails", async () => {
  mocks.local.mockImplementationOnce((options) => ({
    start: async () => options.onState({ ...state, phase: "error", message: "Mic unavailable" }),
  }));
  await open("Open my board");
  expect(document.body.textContent).toContain("Microphone Not Working");
  expect(document.body.textContent).not.toContain("Mic unavailable");
  expect(mocks.director.mock.calls[1]?.[0].input.text).toBe("Open my board");
  expect(mocks.paid).not.toHaveBeenCalled();
  await end();
});

it("closes a late start after hangup without opening the microphone or presenting a greeting", async () => {
  const finish = pendingReply();
  await open();
  await end();
  await finish();
  expect(actions()).toEqual(["start", "end"]);
  expect(mocks.local).not.toHaveBeenCalled();
  expect(document.body.textContent).not.toContain("Obsolete");
});

const pageHide = (persisted: boolean) =>
  act(async () => {
    window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted }));
  });

it("hangs up once when the tab closes, even if its connection never says goodbye", async () => {
  const dispose = vi.fn();
  mocks.local.mockImplementationOnce((options) => ({
    start: async () => options.onState(state),
    end: vi.fn(),
    dispose,
    interrupt: vi.fn(),
    cancelPending: mocks.cancelPending,
    append: mocks.append,
  }));
  await open();
  await pageHide(false);
  await pageHide(false);
  expect(actions()).toEqual(["start", "end"]);
  expect(dispose).toHaveBeenCalled();
});

it("hangs up a call the tab closes on before it has opened", async () => {
  pendingReply();
  await open();
  await pageHide(false);
  expect(actions()).toEqual(["start", "end"]);
});

it("keeps the call when the page is only hidden or may come back", async () => {
  await open();
  await pageHide(true);
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(actions()).toEqual(["start"]);
  await end();
  expect(actions()).toEqual(["start", "end"]);
});

it("shows the live shared browser when a reply opens it, and stays on the call", async () => {
  await open();
  const local = mocks.local.mock.calls[0]![0];
  const reply = success("Opening the shared browser.");
  mocks.director.mockResolvedValueOnce({
    ...reply,
    value: {
      ...reply.value,
      actions: [
        {
          kind: "open_visual",
          label: "Open Shared Browser",
          computerId: "shared-browser",
          autoOpen: true,
        },
      ],
    },
  });
  await act(async () => local.onUtterance("first", "Director, open the shared browser"));
  expect(mocks.openComputer).toHaveBeenCalledExactlyOnceWith(env, "shared-browser");
  expect(window.open).not.toHaveBeenCalled();
  expect(mocks.append).toHaveBeenCalledWith(
    "Opening the shared browser.",
    true,
    expect.any(String),
  );
});

it("discards interrupted replies before rendering, navigating, confirmation or speech", async () => {
  await open();
  const local = mocks.local.mock.calls[0]![0];
  const finish = pendingReply();
  await act(async () => local.onUtterance("first", "Open a link"));
  await act(async () => local.onSpeechStart?.());
  await finish();
  expect(document.body.textContent).not.toContain("Obsolete");
  expect(window.open).not.toHaveBeenCalled();
  expect(mocks.append).not.toHaveBeenCalled();
  expect(local.useDeviceSpeech?.()).toBe(true);
  await click("[data-voice-chip]");
  expect(mocks.cancelPending).toHaveBeenCalledOnce();
  expect(mocks.append).toHaveBeenCalledWith("Answer", true, expect.any(String));
});

it("requires a fresh readback after a typed interruption, then accepts spoken confirmation", async () => {
  await open();
  const local = mocks.local.mock.calls[0]![0];
  const proposal = success("Pause the board?");
  proposal.value.pending = true;
  mocks.director.mockResolvedValueOnce(proposal).mockResolvedValueOnce(proposal);
  await act(async () => local.onUtterance("first", "Pause the board"));
  await open("Director, confirm");
  expect(mocks.director.mock.calls.at(-1)?.[0].input.text).toBe("repeat that");
  expect(mocks.cancelPending).toHaveBeenCalledOnce();
  mocks.append.mock.calls.at(-1)![3]();
  await act(async () => local.onSpeechStart?.());
  await act(async () => local.onUtterance("third", "Director, confirm"));
  expect(mocks.director.mock.calls.at(-1)?.[0].input.text).toBe("Director, confirm");
});

it("requires a new text proposal after audio failure and accepts its typed confirmation", async () => {
  await open();
  const local = mocks.local.mock.calls[0]![0];
  const proposal = success("Pause the board?");
  proposal.value.pending = true;
  mocks.director.mockResolvedValueOnce(proposal).mockResolvedValueOnce(proposal);
  await open("Pause the board");
  await act(async () => local.onState({ ...state, phase: "error", message: "Playback failed" }));
  mocks.append.mock.calls.at(-1)![3]();
  await open("Director, confirm");
  expect(mocks.director.mock.calls.at(-1)?.[0].input.text).toBe("repeat that");
  expect(document.body.textContent).toContain("Pause the board?");
  await open("Director, confirm");
  expect(mocks.director.mock.calls.at(-1)?.[0].input.text).toBe("Director, confirm");
});

it("never says it is listening when the server is gone or the sound failed", async () => {
  const label = () => document.querySelector("[data-voice-state]")?.textContent;
  await open();
  const local = mocks.local.mock.calls[0]![0];
  expect(label()).toContain("Listening");
  for (const [phase, words] of [
    ["reconnecting", "Reconnecting"],
    ["offline", "You Are Offline"],
    ["error", "Server Not Reachable"],
  ] as const) {
    mocks.phase = phase;
    await act(async () => local.onState({ ...state, userSpeaking: true }));
    await act(async () => root.render(<VoiceConversationControl target={null} />));
    expect(label()).toContain(words);
    expect(document.body.textContent).not.toMatch(/Listening|Hearing You/);
  }
  mocks.phase = "connected";
  await act(async () => local.onState({ ...state, phase: "error", message: "Playback failed" }));
  expect(label()).toContain("Sound Failed");
  expect(document.body.textContent).not.toMatch(/Listening|Hearing You/);
  await open("What needs me?");
  expect(document.body.textContent).toContain("Answer");
  await end();
  expect(actions().at(-1)).toBe("end");
});

describe("when the server cannot be reached for a moment", () => {
  const label = () => document.querySelector("[data-voice-state]")?.textContent;
  const drop = { _tag: "Failure", cause: Cause.fail(new Error("Failed to fetch")) };
  const words = () =>
    mocks.director.mock.calls.map(([{ input }]) => input).filter((i) => i.action === "utterance");
  const say = async (retry: boolean) => {
    mocks.configs.set(env, {
      settings: {},
      environment: { capabilities: { voiceTurnRetry: retry } },
    });
    await open();
    vi.useFakeTimers();
    const local = mocks.local.mock.calls[0]![0];
    await act(async () => local.onUtterance("spoken-words-1", "What needs me?"));
  };
  const later = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
  afterEach(() => vi.useRealTimers());

  it("says Reconnecting and sends the same words with the same ID until they are answered", async () => {
    mocks.director
      .mockResolvedValueOnce(success("Welcome"))
      .mockResolvedValueOnce(drop)
      .mockResolvedValueOnce(drop);
    await say(true);
    expect(label()).toContain("Reconnecting");
    await later(2_000);
    expect(words()).toHaveLength(3);
    expect(new Set(words().map(({ turnId }) => turnId))).toEqual(new Set(["spoken-words-1"]));
    expect(words()[2]?.againAfterMs).toBeGreaterThan(0);
    expect(label()).not.toContain("Reconnecting");
    expect(mocks.append).toHaveBeenCalledExactlyOnceWith("Answer", true, "spoken-words-1");
  });

  it("stops asking at once when the call is hung up", async () => {
    mocks.director.mockResolvedValueOnce(success("Welcome")).mockResolvedValue(drop);
    await say(true);
    await end();
    const sent = words().length;
    await later(60_000);
    expect(words()).toHaveLength(sent);
    expect(mocks.append).not.toHaveBeenCalled();
  });

  it("goes on telling the server that the call was hung up until it hears so", async () => {
    mocks.director.mockResolvedValueOnce(success("Welcome"));
    // Also on a server that would run words twice: hanging up twice does nothing.
    await say(false);
    mocks.director.mockResolvedValueOnce(drop).mockResolvedValueOnce(drop);
    await end();
    await later(60_000);
    const ends = mocks.director.mock.calls
      .map(([{ input }]) => input)
      .filter(({ action }) => action === "end");
    expect(ends).toHaveLength(3);
    expect(new Set(ends.map(({ callId }) => callId)).size).toBe(1);
    expect(ends[2]).toEqual(ends[0]);
  });

  it("asks once only on a server that would run the words twice", async () => {
    mocks.director.mockResolvedValueOnce(success("Welcome")).mockResolvedValueOnce(drop);
    await say(false);
    await later(60_000);
    expect(words()).toHaveLength(1);
    expect(words()[0]).not.toHaveProperty("turnId");
    expect(mocks.append.mock.calls[0]?.[0]).toContain("I could not reach the board");
  });
});

it("shows one screen with one timer and no technical labels", async () => {
  await open();
  await act(async () => mocks.local.mock.calls[0]![0].onState({ ...state, seconds: 65 }));
  expect(document.body.textContent?.match(/1:05/g)).toHaveLength(1);
  expect(document.querySelector("input[type=text]")).not.toBeNull();
  expect(document.querySelector("[role=tab]")).toBeNull();
  expect(document.body.textContent).not.toMatch(
    /GPU|\$0|Raw Transcript|Kokoro|Whisper|\b\d{4,5}\b/,
  );
});

it("starts on a topic once, and keeps a running call when another one is asked for", async () => {
  const callAbout = (topicId: string) =>
    act(async () => callDirector(env, { autoStart: true, topicId }));
  const starts = () =>
    mocks.director.mock.calls
      .map(([{ input }]) => input)
      .filter((input) => input.action === "start")
      .map((input) => input.topicId);
  await callAbout("work:1");
  expect(starts()).toEqual(["work:1"]);
  await callAbout("work:2");
  expect(starts()).toEqual(["work:1"]);
  await end();
  await open();
  expect(starts()).toEqual(["work:1", undefined]);
});

it("ignores a previous session's reply and transcript after redial", async () => {
  await open();
  const local = mocks.local.mock.calls[0]![0];
  const finish = pendingReply();
  await click("[data-voice-chip]");
  await end();
  await open();
  await finish();
  await act(async () => local.onTranscript("User", "Old transcript"));
  expect(document.body.textContent).not.toMatch(/Obsolete|Old transcript/);
  expect(window.open).not.toHaveBeenCalled();
  expect(mocks.append).not.toHaveBeenCalled();
});

it("sends typed text unchanged when voice status fails and restores it on Director failure", async () => {
  mocks.status.mockResolvedValue({ _tag: "Failure" });
  await act(async () => callDirector(env));
  const input = document.querySelector<HTMLInputElement>("input[type=text]")!;
  const text = "open  my board!!";
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  mocks.director.mockResolvedValueOnce({ _tag: "Failure" });
  await click("[data-voice-send-btn]");
  expect(input.value).toBe(text);
  await click("[data-voice-send-btn]");
  expect(mocks.director.mock.calls.at(-1)?.[0].input).toMatchObject({ action: "utterance", text });
  expect(mocks.paid).not.toHaveBeenCalled();
  expect(mocks.local).not.toHaveBeenCalled();
  expect(mocks.dispatch).not.toHaveBeenCalled();
});

it("ignores a late check-in when the next utterance has already answered", async () => {
  await open();
  mocks.director.mockResolvedValueOnce({
    ...success("Here"),
    value: {
      ...success("Here").value,
      actions: [{ kind: "open_url", label: "Open", url: "https://example.invalid" }],
    },
  });
  await click("[data-voice-chip]");
  await click("[data-voice-action-card]");
  const finish = pendingReply();
  await click("[data-voice-checkin-banner] button");
  expect(actions().at(-1)).toBe("check_in");
  // Suggestions wait for the answer; words can always be sent.
  expect(document.querySelector("[data-voice-chip]")).toBeNull();
  await open("What is running?");
  await finish();
  expect(document.body.textContent).not.toContain("Obsolete");
  expect(window.open).toHaveBeenCalledOnce();
  expect(mocks.append).toHaveBeenCalledTimes(2);
});

it("tells the server which question the confirm button is under, and only from that button", async () => {
  mocks.status.mockResolvedValue({
    _tag: "Success",
    value: { ...providers, localConfigured: false },
  });
  mocks.configs.set(env, {
    settings: { director2: { voiceDirectorConversation: true } },
    environment: { capabilities: { voiceTurnRetry: true } },
  });
  const question = {
    ...success("Pause the board?").value,
    tool: null,
    screen: null,
    pending: true,
    pendingToken: "token-1",
    suggestions: ["Director, confirm", "What needs me?"],
  };
  mocks.directorStream.mockImplementation(async ({ input }) => {
    const speech = input.turn.action === "start" ? "Welcome" : question.speech;
    input.onEvent({ type: "sentence", index: 0, text: speech, filler: false });
    input.onEvent({
      type: "reply",
      reply: input.turn.action === "start" ? { ...question, speech, pending: false } : question,
    });
    return { _tag: "Success" };
  });
  const turns = () => mocks.directorStream.mock.calls.map(([{ input }]) => input.turn);
  const chip = async (label: string) =>
    act(async () =>
      [...document.querySelectorAll<HTMLButtonElement>("[data-voice-chip]")]
        .find((button) => button.textContent === label)!
        .click(),
    );
  await open("Pause the board");
  expect(document.body.textContent).toContain("Pause the board?");
  // The replies sit between the conversation and the bar, so a long answer never covers them.
  const replies = document.querySelector("[data-voice-suggestions]");
  expect(document.querySelector("[data-voice-scroll]")?.nextElementSibling).toBe(replies);
  expect(replies?.nextElementSibling).toBe(document.querySelector("[data-voice-bar]"));
  await chip("Director, confirm");
  expect(turns().at(-1)).toMatchObject({ text: "Director, confirm", tapped: "token-1" });
  await chip("What needs me?");
  expect(turns().at(-1)).not.toHaveProperty("tapped");

  // The same words typed are held to what was read out.
  const input = document.querySelector<HTMLInputElement>("input[type=text]")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      input,
      "Director, confirm",
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => input.form!.requestSubmit());
  expect(turns().at(-1)).toMatchObject({ text: "repeat that" });
  expect(turns().at(-1)).not.toHaveProperty("tapped");
  await end();
});

it("shows that words were left alone, until something else is said", async () => {
  mocks.status.mockResolvedValue({
    _tag: "Success",
    value: { ...providers, localConfigured: false },
  });
  mocks.configs.set(env, {
    settings: { director2: { voiceDirectorConversation: true } },
    environment: { capabilities: { voiceTurnRetry: true } },
  });
  const note = "Not answered. Start with “Director” if you meant me.";
  let answer: { speech: string; ignored?: boolean } = { speech: "Welcome" };
  mocks.directorStream.mockImplementation(async ({ input }) => {
    const reply = { ...success("").value, tool: null, screen: null, pending: false, ...answer };
    if (reply.speech)
      input.onEvent({ type: "sentence", index: 0, text: reply.speech, filler: false });
    input.onEvent({ type: "reply", reply });
    return { _tag: "Success" };
  });
  const type = async (text: string) => {
    const input = document.querySelector<HTMLInputElement>("input[type=text]")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => input.form!.requestSubmit());
  };
  await open("Hello");
  expect(document.body.textContent).not.toContain(note);
  answer = { speech: "", ignored: true };
  await type("Can you pass me the salt?");
  expect(document.querySelector("[data-voice-quiet]")?.textContent).toBe(note);
  answer = { speech: "Nothing is blocked." };
  await type("Is anything blocked?");
  expect(document.body.textContent).toContain("Nothing is blocked.");
  expect(document.body.textContent).not.toContain(note);
  await end();
});

describe("a call that answers while it is being spoken to", () => {
  const cuts: ((heard: string) => void)[] = [];
  const call = async () => {
    cuts.length = 0;
    mocks.configs.set(env, {
      settings: { director2: { voiceDirectorConversation: true } },
      environment: { capabilities: { voiceTurnRetry: true } },
    });
    mocks.local.mockImplementation((options) => ({
      start: async () => options.onState(state),
      end: () => options.onState({ ...state, phase: "ended" }),
      dispose: vi.fn(),
      interrupt: vi.fn(),
      cancelPending: () => {
        mocks.cancelPending();
        cuts.at(-1)?.("");
      },
      append: mocks.append,
      openReply: (onCut: (heard: string) => void) => {
        cuts.push(onCut);
        return { sentence: vi.fn(), audio: vi.fn(), spoken: vi.fn(), finish: vi.fn() };
      },
    }));
    mocks.directorStream.mockImplementation(async ({ input }) => {
      const reply = { ...success("Welcome").value, tool: null, screen: null, pending: false };
      input.onEvent({ type: "sentence", index: 0, text: "Welcome", filler: false });
      input.onEvent({ type: "reply", reply });
      input.onEvent({ type: "done" });
      return { _tag: "Success" };
    });
    await open();
    const options = mocks.local.mock.calls.at(-1)![0];
    const say = async (id: string, text: string, speechMs = 1_500, overReply = false) =>
      act(async () =>
        options.onUtterance(id, text, {
          startedAt: Date.now() - speechMs,
          endedAt: Date.now(),
          transcriptAt: Date.now(),
          overReply,
        }),
      );
    return { options, say };
  };
  const orb = () => document.querySelector<HTMLButtonElement>("[data-voice-orb-btn]")!;
  const label = () => document.querySelector("[data-voice-state] strong")?.textContent;

  it("calls off what was just said when the orb is tapped while it thinks", async () => {
    const signals: AbortSignal[] = [];
    const { say } = await call();
    mocks.directorStream.mockImplementation(({ input }) => {
      signals.push(input.signal);
      return new Promise(() => {});
    });
    mocks.append.mockClear();
    await say("one", "Director, pause the export");
    expect(label()).toBe("Thinking");
    expect(orb().getAttribute("aria-label")).toBe("Cancel This Request");
    expect(signals[0]!.aborted).toBe(false);
    await click("[data-voice-orb-btn]");
    expect(signals[0]!.aborted).toBe(true);
    expect(label()).toBe("Listening");
    expect(orb().getAttribute("aria-disabled")).toBe("true");
    expect(mocks.append).not.toHaveBeenCalled();
    // The next words are a request of their own.
    await say("two", "What is waiting?");
    expect(signals).toHaveLength(2);
    expect(mocks.directorStream.mock.calls.at(-1)![0].input.turn).not.toHaveProperty("continues");
    await end();
  });

  it("asks once to say it again when words over a reply were taken for its own", async () => {
    const { say, options } = await call();
    let answer: { speech: string; echo?: boolean } = { speech: "", echo: true };
    mocks.directorStream.mockImplementation(async ({ input }) => {
      const reply = { ...success("").value, tool: null, screen: null, pending: false, ...answer };
      if (reply.speech)
        input.onEvent({ type: "sentence", index: 0, text: reply.speech, filler: false });
      input.onEvent({ type: "reply", reply });
      input.onEvent({ type: "done" });
      return { _tag: "Success" };
    });
    const again = () =>
      mocks.append.mock.calls.filter(
        ([text]) => text === "Sorry, I missed that. Once more, please.",
      ).length;
    await say("one", "two items need you", 400);
    expect(again()).toBe(0);
    await say("two", "two items need you");
    expect(again()).toBe(1);
    await say("three", "two items need you");
    await act(async () => options.onUnclear!(2_000));
    expect(again()).toBe(1);
    answer = { speech: "Nothing is blocked." };
    // On a loudspeaker every answer comes back like this, so an answer alone is no reason.
    await say("four", "Is anything blocked?");
    await act(async () => options.onUnclear!(2_000));
    expect(again()).toBe(1);
    await say("five", "Is anything blocked?", 1_500, true);
    await act(async () => options.onUnclear!(2_000));
    expect(again()).toBe(2);
    await end();
  });
});

describe("what a call on this server still needs", () => {
  const claude = { instanceId: "claude", name: "Claude", model: "small", modelName: "Small" };
  const codex = { instanceId: "codex", name: "Codex", model: "mini", modelName: "Mini" };
  const healthy = { ...providers, localSpeaking: true, localListening: true };
  const serve = (directorModel: object | undefined, rest: object = {}) =>
    mocks.status.mockResolvedValue({
      _tag: "Success",
      value: { ...healthy, ...rest, ...(directorModel ? { directorModel } : {}) },
    });
  const unset = (...choices: object[]) => ({ ready: false, local: false, chosen: null, choices });
  const panel = () => document.querySelector("[data-voice-setup]");
  const inPanel = (label: string) =>
    [...(panel()?.querySelectorAll("button") ?? [])].find((item) => item.textContent === label);
  const press = (label: string) => act(async () => inPanel(label)!.click());
  const startCall = () =>
    document.querySelector<HTMLButtonElement>("[data-voice-bar] [data-voice-primary-cta]")!;

  it("explains itself when no provider can answer, and starts nothing", async () => {
    serve(unset());
    await open("What needs me?");
    expect(panel()?.textContent).toContain("no local model");
    expect(inPanel("Open Providers")).toBeDefined();
    expect(startCall().disabled).toBe(true);
    expect(document.querySelector<HTMLInputElement>("input[type=text]")?.value).toBe(
      "What needs me?",
    );
    expect(mocks.director).not.toHaveBeenCalled();
    expect(mocks.local).not.toHaveBeenCalled();
  });

  it("says where the words go, saves the only provider when asked to, and then answers", async () => {
    serve(unset(claude));
    mocks.saveSettings.mockResolvedValue({ _tag: "Success", value: {} });
    await open();
    expect(panel()?.textContent).toContain(
      "What you say on calls, the board details and notes needed to answer, and what your connected apps answer, go to Claude.",
    );
    expect(mocks.saveSettings).not.toHaveBeenCalled();
    expect(mocks.director).not.toHaveBeenCalled();
    await press("Use Claude");
    expect(mocks.saveSettings).toHaveBeenCalledExactlyOnceWith({
      environmentId: env,
      input: { patch: { directorCallModel: { instanceId: "claude", model: "small" } } },
    });
    expect(panel()).toBeNull();
    await act(async () => startCall().click());
    expect(mocks.local).toHaveBeenCalledOnce();
    expect(actions()).toEqual(["start"]);
    await end();
  });

  it("picks none of several providers by itself, and says so when saving is refused", async () => {
    serve(unset(claude, codex));
    mocks.saveSettings.mockResolvedValue({ _tag: "Failure" });
    await open();
    expect(panel()?.querySelector(":checked")).toBeNull();
    expect((inPanel("Pick a Provider") as HTMLButtonElement).disabled).toBe(true);
    await act(async () => panel()!.querySelectorAll<HTMLInputElement>("input")[1]!.click());
    await press("Use Codex");
    expect(panel()?.querySelector("[role=alert]")?.textContent).toContain("permission");
    expect(startCall().disabled).toBe(true);
  });

  it.each([true, false])("offers no provider next to a local model (ready: %s)", async (ready) => {
    serve({ ready, local: true, chosen: null, choices: [] });
    await open();
    expect(document.querySelector("[data-voice-setup] fieldset, [data-voice-setup] button")).toBe(
      null,
    );
    expect(document.body.textContent).not.toContain("go to");
    expect(mocks.local).toHaveBeenCalledOnce();
    await end();
    expect(panel() === null).toBe(ready);
    await click("[data-voice-options-btn]");
    expect(document.body.textContent).not.toContain("Answered By");
  });

  it("asks again after a call when the picked provider is gone", async () => {
    serve({ ready: true, local: false, chosen: "claude", choices: [claude, codex] });
    await open();
    expect(panel()).toBeNull();
    serve(unset(codex));
    await end();
    expect(inPanel("Use Codex")).toBeDefined();
    expect(mocks.saveSettings).not.toHaveBeenCalled();
  });

  it("changes or drops the picked provider from Call Options", async () => {
    serve({ ready: true, local: false, chosen: "claude", choices: [claude, codex] });
    mocks.saveSettings.mockResolvedValue({ _tag: "Success", value: {} });
    await open();
    await end();
    await click("[data-voice-options-btn]");
    await click("[data-voice-answered-by] button");
    await press("Stop Using Claude");
    expect(mocks.saveSettings.mock.calls[0]![0].input.patch).toEqual({ directorCallModel: null });
    expect(inPanel("Pick a Provider")).toBeDefined();
    expect(startCall().disabled).toBe(true);
  });

  it.each([
    [{ localListening: false }, "This server can’t listen right now"],
    [{ localSpeaking: false }, "This server can’t speak right now"],
    [
      { localListening: false, localSpeaking: false },
      "This server can’t listen or speak right now",
    ],
  ])("names the missing part of %o and links to the guide", async (missing, words) => {
    serve(undefined, { ...missing, localConfigured: false });
    await open();
    expect(document.body.textContent).toContain(words);
    expect(document.querySelector("a[data-voice-text-btn]")?.getAttribute("href")).toContain(
      "director-speech-linux.md",
    );
    expect(mocks.local).not.toHaveBeenCalled();
  });

  describe("on a Mac that can listen by itself", () => {
    beforeEach(() => {
      vi.stubGlobal("desktopBridge", {
        startNativeCallSpeech: vi.fn(),
        getDictationStatus: async () => ({ available: true, appleAvailable: true }),
      });
    });
    const lock = (on: boolean) =>
      mocks.voiceLock.mockResolvedValue({
        _tag: "Success",
        value: { available: false, enrolled: true, on },
      } as never);

    it("listens on the Mac only when the server cannot", async () => {
      lock(false);
      serve(undefined, { localListening: false, localConfigured: false });
      await open();
      expect(mocks.local.mock.calls[0]![0].deviceListens).toBe(true);
      serve(undefined);
      await end();
      mocks.local.mockClear();
      await open();
      expect(mocks.local.mock.calls[0]![0].deviceListens).toBe(false);
      await end();
    });

    it.each(["on", "unknown"])(
      "ends the call when its voice check turns out to be %s once it starts",
      async (check) => {
        lock(false);
        serve(undefined, { localListening: false, localConfigured: false });
        mocks.voiceLock.mockResolvedValueOnce({
          _tag: "Success",
          value: { available: false, enrolled: true, on: false },
        } as never);
        if (check === "on") lock(true);
        else mocks.voiceLock.mockResolvedValue({ _tag: "Failure" });
        await open();
        expect(mocks.local.mock.calls[0]![0].deviceListens).toBe(true);
        expect(document.body.textContent).toContain("Start Call");
      },
    );

    it.each(["on", "unknown"])(
      "leaves listening to the server while its voice check is %s",
      async (check) => {
        if (check === "on") lock(true);
        else mocks.voiceLock.mockResolvedValue({ _tag: "Failure" });
        serve(undefined, { localListening: false, localConfigured: false });
        await open();
        expect(mocks.local).not.toHaveBeenCalled();
        expect(document.body.textContent).toContain("only it can check your voice");
      },
    );
  });
});
