import { createVoiceMeter } from "@t3tools/client-runtime/voice-conversation/meter";
import { DirectorCallGlow } from "./DirectorCallGlow";
import { DirectorVoiceOrb } from "./DirectorVoiceOrb";
import type { EnvironmentId } from "@t3tools/contracts";
import { Profiler, act, createElement, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const keyboard = vi.hoisted(() => new Map<string, () => void>());
vi.mock("react-native", () => ({
  Modal: (props: Record<string, unknown> & { children?: ReactNode }) =>
    createElement("modal", props, props.children),
  KeyboardAvoidingView: (props: Record<string, unknown> & { children?: ReactNode }) =>
    createElement("kav", props, props.children),
  View: (props: Record<string, unknown> & { children?: ReactNode }) =>
    createElement("div", props, props.children),
  Text: (props: Record<string, unknown> & { children?: ReactNode }) =>
    createElement("span", props, props.children),
  ScrollView: (props: Record<string, unknown> & { children?: ReactNode }) =>
    createElement("div", props, props.children),
  Pressable: (
    props: Record<string, unknown> & {
      children?: ReactNode;
      onPress?: () => void;
      accessibilityLabel?: string;
    },
  ) =>
    createElement(
      "button",
      { ...props, "aria-label": props.accessibilityLabel, onClick: props.onPress },
      props.children,
    ),
  TextInput: (props: Record<string, unknown>) => createElement("input", props),
  useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }),
  Keyboard: {
    addListener: (event: string, listener: () => void) => {
      keyboard.set(event, listener);
      return { remove: () => keyboard.delete(event) };
    },
  },
  PanResponder: {
    create: () => ({ panHandlers: {} }),
  },
  Platform: { OS: "ios", select: (opts: { ios?: unknown }) => opts.ios },
}));

const motion = vi.hoisted(() => ({ reduced: false, themeAppearance: "dark" }));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => motion,
}));
vi.mock("expo-image", () => ({
  Image: (props: Record<string, unknown>) => createElement("img", props),
}));
vi.mock("./directorOrbAssets", () => ({
  skyDirectorOrb: { mini: 5, compact: 6, hero: 7, still: 8, fast: 10 },
  directorOrb: { mini: 1, compact: 2, hero: 3, still: 4, fast: 9 },
}));

vi.mock("react-native-reanimated", () => ({
  default: {
    View: (props: Record<string, unknown> & { children?: ReactNode }) =>
      createElement("div", props, props.children),
  },
  Easing: {
    linear: (t: number) => t,
    sin: (t: number) => t,
    cubic: (t: number) => t,
    inOut: (fn: (t: number) => number) => fn,
    out: (fn: (t: number) => number) => fn,
  },
  cancelAnimation: () => {},
  useSharedValue: <T,>(initial: T) => ({ value: initial, get: () => initial, set: () => {} }),
  useReducedMotion: () => motion.reduced,
  useAnimatedStyle: (fn: () => Record<string, unknown>) => fn(),
  withRepeat: <T,>(val: T) => val,
  withSpring: <T,>(val: T) => val,
  withTiming: <T,>(val: T) => val,
}));

vi.mock("react-native-svg", () => ({
  default: (props: Record<string, unknown> & { children?: ReactNode }) =>
    createElement("svg", props, props.children),
  Circle: (props: Record<string, unknown>) => createElement("circle", props),
  Ellipse: (props: Record<string, unknown>) => createElement("ellipse", props),
  Defs: (props: Record<string, unknown> & { children?: ReactNode }) =>
    createElement("defs", props, props.children),
  LinearGradient: (props: Record<string, unknown> & { children?: ReactNode }) =>
    createElement("linearGradient", props, props.children),
  RadialGradient: (props: Record<string, unknown> & { children?: ReactNode }) =>
    createElement("radialGradient", props, props.children),
  Stop: (props: Record<string, unknown>) => createElement("stop", props),
}));

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 47, bottom: 34, left: 0, right: 0 }),
}));

vi.mock("../../components/AppSymbol", () => ({
  SymbolView: (props: Record<string, unknown>) => createElement("symbol", props),
}));

vi.mock("../../components/AppText", () => ({
  AppText: (props: Record<string, unknown> & { children?: ReactNode }) =>
    createElement("span", props, props.children),
}));

vi.mock("../../components/GlassSurface", () => ({
  GlassSurface: (props: Record<string, unknown> & { children?: ReactNode }) =>
    createElement("glass-surface", props, props.children),
}));

// Each menu entry is drawn as a button named after its title.
const drawMenu = vi.hoisted(
  () =>
    (createElement: typeof import("react").createElement) =>
    (props: {
      actions: ReadonlyArray<{ id: string; title: string; attributes?: { disabled?: boolean } }>;
      onPressAction: (event: { nativeEvent: { event: string } }) => void;
      children?: ReactNode;
    }) =>
      createElement(
        "menu",
        null,
        props.children,
        props.actions.map((action) =>
          createElement(
            "button",
            {
              key: action.id,
              "aria-label": action.title,
              disabled: action.attributes?.disabled,
              onClick: () => props.onPressAction({ nativeEvent: { event: action.id } }),
            },
            action.title,
          ),
        ),
      ),
);
vi.mock("../../components/ControlPill", async () => ({
  ControlPillMenu: drawMenu((await import("react")).createElement),
}));
vi.mock("@react-native-menu/menu", async () => ({
  MenuView: drawMenu((await import("react")).createElement),
}));

import { MobileDirectorCallOverlay } from "./MobileDirectorCallOverlay";
import {
  MobileDirectorCallContext,
  useMobileDirectorCall,
  type MobileDirectorCallContextValue,
} from "./mobileDirectorCallContext";

function makeCallValue(
  overrides: Partial<MobileDirectorCallContextValue> = {},
): MobileDirectorCallContextValue {
  return {
    active: true,
    minimized: false,
    phase: "idle",
    displayMode: "hybrid",
    environmentId: "env-1" as EnvironmentId,
    environmentLabel: "studio-server",
    directorName: "Director",
    usingLocalVoice: true,
    handsFree: true,
    voiceId: "af_heart",
    speechSpeed: 1.0,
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
    startCall: vi.fn(async () => {}),
    retryCall: vi.fn(async () => {}),
    clearError: vi.fn(),
    hangUp: vi.fn(async () => {}),
    setMinimized: vi.fn(),
    setDisplayMode: vi.fn(),
    setHandsFree: vi.fn(),
    setVoiceId: vi.fn(),
    setSpeechSpeed: vi.fn(),
    previewVoice: vi.fn(async () => {}),
    toggleListening: vi.fn(async () => {}),
    startHoldToTalk: vi.fn(async () => {}),
    releaseHoldToTalk: vi.fn(async () => {}),
    interruptAndListen: vi.fn(async () => {}),
    sendText: vi.fn(async () => {}),
    confirmPending: vi.fn(async () => {}),
    cancelPending: vi.fn(async () => {}),
    dismissRecap: vi.fn(),
    executeScreenAction: vi.fn(async () => {}),
    ...overrides,
  };
}

function textContent(root: ReactTestRenderer["root"]): string {
  return root
    .findAll((node) => node.type === "span")
    .map((node) => node.children.filter((c): c is string => typeof c === "string").join(""))
    .join(" ");
}

let renderer: ReactTestRenderer | null = null;
afterEach(async () => {
  if (renderer) {
    await act(async () => renderer!.unmount());
    renderer = null;
  }
  vi.unstubAllGlobals();
  vi.useRealTimers();
  motion.reduced = false;
  motion.themeAppearance = "dark";
});

describe("DirectorVoiceOrb", () => {
  it.each([
    ["hero", 3, true],
    ["compact", 2, true],
    ["mini", 1, false],
  ] as const)("uses the matching %s render", async (size, source, autoplay) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await act(async () => {
      renderer = create(<DirectorVoiceOrb size={size} phase="idle" />);
    });
    expect(renderer!.root.findByType("img" as never).props).toMatchObject({ source, autoplay });
  });
  it("switches artwork while mounted, including the placeholder and playback fallback", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    motion.themeAppearance = "light";
    const orb = () => <DirectorVoiceOrb size="compact" phase="idle" />;
    await act(async () => {
      renderer = create(orb());
    });
    const image = () => renderer!.root.findByType("img" as never).props;
    expect(image()).toMatchObject({ source: 6, placeholder: 5 });
    await act(async () => {
      image().onError();
    });
    expect(image()).toMatchObject({ source: 8, autoplay: false });
    motion.themeAppearance = "dark";
    await act(async () => {
      renderer!.update(orb());
    });
    expect(image()).toMatchObject({ source: 2, placeholder: 1, autoplay: true });
  });
  it("does not play an offline orb", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await act(async () => {
      renderer = create(<DirectorVoiceOrb phase="idle" status="offline" />);
    });
    expect(renderer!.root.findByType("img" as never).props).toMatchObject({
      source: 4,
      autoplay: false,
    });
  });
  it("falls back to a still image if playback fails", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await act(async () => {
      renderer = create(<DirectorVoiceOrb phase="listening" />);
    });
    await act(async () => {
      renderer!.root.findByType("img" as never).props.onError();
    });
    expect(renderer!.root.findByType("img" as never).props).toMatchObject({
      source: 4,
      autoplay: false,
    });
  });
  it("uses a still image with reduced motion", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    motion.reduced = true;
    await act(async () => {
      renderer = create(<DirectorVoiceOrb phase="speaking" />);
    });
    expect(renderer!.root.findByType("img" as never).props).toMatchObject({
      source: 4,
      autoplay: false,
    });
  });
});

describe("DirectorVoiceOrb while Director works", () => {
  const sources = () =>
    renderer!.root
      .findAll((node) => node.type === ("img" as never))
      .map((node) => node.props.source);
  const transforms = () =>
    renderer!.root.findAll((node) =>
      JSON.stringify(node.props.style ?? null).includes("transform"),
    );

  it("adds the faster copy only while thinking, and never changes size", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const sizes = new Set<string>();
    for (const phase of ["idle", "listening", "speaking", "thinking"] as const) {
      await act(async () => {
        renderer = create(<DirectorVoiceOrb size="hero" dimension={240} phase={phase} />);
      });
      expect(sources()).toEqual(phase === "thinking" ? [3, 9] : [3]);
      expect(transforms()).toHaveLength(0);
      const box = renderer!.root.findAll((node) => node.props.style?.width === 240)[0]!;
      sizes.add(`${box.props.style.width}x${box.props.style.height}`);
      await act(async () => renderer!.unmount());
    }
    expect([...sizes]).toEqual(["240x240"]);
    renderer = null;
  });

  it("keeps the normal speed if the faster copy cannot load", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers();
    await act(async () => {
      renderer = create(<DirectorVoiceOrb size="hero" phase="thinking" />);
    });
    await act(async () => {
      renderer!.root.find((node) => node.props.source === 9 && node.type === "img").props.onError();
    });
    await act(async () => vi.advanceTimersByTime(500));
    expect(sources()).toEqual([3]);
  });

  it("stays still with reduced motion, even while thinking", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    motion.reduced = true;
    await act(async () => {
      renderer = create(<DirectorVoiceOrb size="hero" phase="thinking" />);
    });
    expect(sources()).toEqual([4]);
  });
});

describe("MobileDirectorCallOverlay", () => {
  it.each(["hybrid", "ambient"] as const)(
    "stops speech on touch and waits for a committed %s tap",
    async (displayMode) => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      const call = makeCallValue({ displayMode, phase: "speaking", stopSpeaking: vi.fn() });
      await act(async () => {
        renderer = create(
          <MobileDirectorCallContext.Provider value={call}>
            <MobileDirectorCallOverlay />
          </MobileDirectorCallContext.Provider>,
        );
      });
      const controls = renderer!.root.findAll(
        (node) =>
          node.type === "button" && node.props["aria-label"] === "Interrupt Director and talk",
      );
      expect(controls).toHaveLength(2);
      for (const mic of controls) {
        vi.clearAllMocks();
        await act(async () => {
          mic.props.onPressIn();
          mic.props.onPressOut();
        });
        expect(call.stopSpeaking).toHaveBeenCalledOnce();
        expect(call.interruptAndListen).not.toHaveBeenCalled();
        expect(call.startHoldToTalk).not.toHaveBeenCalled();
        await act(async () => mic.props.onClick());
        expect(call.interruptAndListen).toHaveBeenCalledOnce();
      }
    },
  );

  it("renders inside a fullScreen Modal with opaque bg-screen, safe-area isolation, and readable error/retry UI", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const retryCall = vi.fn(async () => {});
    const callValue = makeCallValue({
      error: "Connect to this machine first.",
      retryCall,
    });

    await act(async () => {
      renderer = create(
        <MobileDirectorCallContext.Provider value={callValue}>
          <MobileDirectorCallOverlay />
        </MobileDirectorCallContext.Provider>,
      );
    });

    const modal = renderer!.root.findByType("modal" as never);
    expect(modal.props.presentationStyle).toBe("fullScreen");
    expect(modal.props.visible).toBe(true);

    // KeyboardAvoidingView must not carry inline paddingBottom that collides with iOS keyboard insets.
    const kav = renderer!.root.findByType("kav" as never);
    expect(kav.props.style).toBeUndefined();

    const allClassNames = renderer!.root
      .findAll((node) => typeof node.props.className === "string")
      .map((node) => String(node.props.className));
    expect(allClassNames.some((c) => c.includes("bg-screen"))).toBe(true);
    // Ensure removed/invalid Uniwind tokens never regress.
    for (const bad of [
      "bg-background",
      "bg-elevated",
      "bg-success",
      "accent-on-primary",
      "font-t3-semibold",
    ]) {
      expect(allClassNames.some((c) => c.includes(bad))).toBe(false);
    }

    const allText = textContent(renderer!.root);
    expect(allText).toContain("Connect to this machine first.");
    expect(allText).toContain("Call Interrupted");
    expect(allText).not.toMatch(/is listening|ready · tap/i);

    const retryButton = renderer!.root.find(
      (node) => node.type === "button" && node.props["aria-label"] === "Retry Director call",
    );
    await act(async () => {
      retryButton.props.onClick();
    });
    expect(retryCall).toHaveBeenCalledTimes(1);
  });

  it("keeps the top agenda collapsed by default, renders inline action cards & dynamic suggestions, and opens the agenda drawer on demand", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const sendText = vi.fn(async () => {});
    const executeScreenAction = vi.fn(async () => {});
    const action = {
      kind: "open_provider_auth" as const,
      label: "Sign Into Codex",
      detail: "Codex needs sign-in",
      provider: "codex" as const,
    };
    const agendaEntry = {
      id: "agenda-1",
      kind: "sign_in" as const,
      title: "Codex needs sign-in",
      detail: "2 items blocked",
      urgent: true,
      action,
    };
    const callValue = makeCallValue({
      agenda: [agendaEntry],
      lines: [
        {
          id: "line-1",
          who: "Director",
          text: "Hey Sam, Codex needs a quick sign-in before engineering can resume.",
          actions: [action],
          createdAt: 1_700_000_000_000,
        },
      ],
      suggestions: ["Start triage (1)", "Sign Into Codex"],
      triage: {
        index: 1,
        total: 2,
        item: agendaEntry,
      },
      sendText,
      executeScreenAction,
    });

    await act(async () => {
      renderer = create(
        <MobileDirectorCallContext.Provider value={callValue}>
          <MobileDirectorCallOverlay />
        </MobileDirectorCallContext.Provider>,
      );
    });

    // Agenda drawer is collapsed by default so chat stays uncluttered
    expect(textContent(renderer!.root)).not.toContain("On Your Plate");
    expect(textContent(renderer!.root)).toContain("Triage 1 of 2");
    expect(textContent(renderer!.root)).toContain("Sign Into Codex");

    // Tap inline action card directly inside Director's message
    const actionButtons = renderer!.root.findAll(
      (node) => node.type === "button" && node.props["aria-label"] === "Sign Into Codex",
    );
    await act(async () => {
      actionButtons[0]!.props.onClick();
    });
    expect(executeScreenAction).toHaveBeenCalledWith(action, { minimize: true });

    // Tap dynamic triage Next button
    const nextButton = renderer!.root.find(
      (node) => node.type === "button" && node.props["aria-label"] === "Next triage item",
    );
    await act(async () => {
      nextButton.props.onClick();
    });
    expect(sendText).toHaveBeenCalledWith("Next item");

    // Open collapsible Agenda Drawer and tap Start Triage
    const agendaToggle = renderer!.root.find(
      (node) => node.type === "button" && node.props["aria-label"] === "Show open agenda",
    );
    await act(async () => {
      agendaToggle.props.onClick();
    });
    expect(textContent(renderer!.root)).toContain("On Your Plate");

    const startTriageButton = renderer!.root.find(
      (node) => node.type === "button" && node.props["aria-label"] === "Start guided triage",
    );
    await act(async () => {
      startTriageButton.props.onClick();
    });
    expect(sendText).toHaveBeenCalledWith("Walk me through what's open");
  });

  it("restores manual listening after leaving driving mode without approving work", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const call = makeCallValue({ displayMode: "ambient", handsFree: false, pending: true });
    await act(async () => {
      renderer = create(
        <MobileDirectorCallContext.Provider value={call}>
          <MobileDirectorCallOverlay />
        </MobileDirectorCallContext.Provider>,
      );
    });
    const drive = renderer!.root.find(
      (node) => node.type === "button" && node.props["aria-label"] === "Driving Mode",
    );
    await act(async () => drive.props.onClick());
    expect(call.setHandsFree).toHaveBeenCalledWith(true);
    expect(textContent(renderer!.root)).toContain("Review When Parked");
    expect(call.confirmPending).not.toHaveBeenCalled();
    await act(async () =>
      renderer!.root
        .find((node) => node.type === "button" && node.props["aria-label"] === "Exit Driving Mode")
        .props.onClick(),
    );
    expect(call.setHandsFree).toHaveBeenLastCalledWith(false);
  });
  describe("after the call-screen review", () => {
    const show = async (call: MobileDirectorCallContextValue) => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      const tree = (
        <MobileDirectorCallContext.Provider value={call}>
          <MobileDirectorCallOverlay />
        </MobileDirectorCallContext.Provider>
      );
      await act(async () => {
        if (renderer) renderer.update(tree);
        else renderer = create(tree);
      });
    };
    const buttons = (label: string) =>
      renderer!.root.findAll(
        (node) => node.type === "button" && node.props["aria-label"] === label,
      );

    it("keeps mute within reach when the bar shows another button", async () => {
      const call = makeCallValue({ phoneCall: true, handsFree: false, toggleMute: vi.fn() });
      await show(call);
      expect(buttons("Mute")).toHaveLength(1);
      await act(async () => buttons("Mute")[0]!.props.onClick());
      expect(call.toggleMute).toHaveBeenCalledOnce();

      await show(makeCallValue({ phoneCall: true, handsFree: true, toggleMute: vi.fn() }));
      expect(buttons("Mute")).toHaveLength(1);
      const input = renderer!.root.find((node) => node.type === "input");
      await act(async () => input.props.onChangeText("Check the homepage"));
      expect(buttons("Send message to Director")).toHaveLength(1);
      expect(buttons("Mute")).toHaveLength(1);
    });

    it("ignores a tap on Confirm that was meant for what was there before", async () => {
      const now = vi.spyOn(performance, "now").mockReturnValue(1_000);
      await show(makeCallValue({ pending: true, error: "The call dropped." }));
      const call = makeCallValue({ pending: true });
      await show(call);
      const confirm = () => buttons("Confirm Director action")[0]!.props.onClick();
      now.mockReturnValue(1_300);
      await act(async () => confirm());
      expect(call.confirmPending).not.toHaveBeenCalled();
      now.mockReturnValue(1_600);
      await act(async () => confirm());
      expect(call.confirmPending).toHaveBeenCalledOnce();
      now.mockRestore();
    });

    it("ends a hold when the screen closes under the finger", async () => {
      vi.useFakeTimers();
      const call = makeCallValue({ phase: "idle" });
      await show(call);
      await act(async () => {
        buttons("Tap or hold to talk")[0]!.props.onPressIn();
        vi.advanceTimersByTime(300);
      });
      expect(call.startHoldToTalk).toHaveBeenCalledOnce();
      expect(call.releaseHoldToTalk).not.toHaveBeenCalled();
      await show({ ...call, minimized: true });
      expect(call.releaseHoldToTalk).toHaveBeenCalledOnce();
    });

    it("brings the prompts back when Android closes the keyboard", async () => {
      await show(makeCallValue({ displayMode: "ambient" }));
      const input = renderer!.root.find((node) => node.type === "input");
      await act(async () => input.props.onFocus());
      expect(textContent(renderer!.root)).not.toContain("Board status");
      await act(async () => keyboard.get("keyboardDidHide")!());
      expect(textContent(renderer!.root)).toContain("Board status");
    });

    it("says what a tap on the orb does", async () => {
      const orb = (label: string) => buttons(label).length;
      await show(makeCallValue({ displayMode: "ambient", error: "The call dropped." }));
      expect(orb("Try the call again")).toBe(1);
      await show(makeCallValue({ displayMode: "ambient", phoneCall: true, muted: true }));
      expect(orb("Unmute and talk")).toBe(1);
      await show(makeCallValue({ displayMode: "ambient", phase: "thinking" }));
      expect(buttons("Tap or hold orb to talk")[0]!.props.accessibilityState).toEqual({
        disabled: true,
      });
    });

    it("offers to call off a request while it is thought up, on every view", async () => {
      const thinking = { phase: "thinking", canCancel: true } as const;
      const pressed = async (patch: Partial<MobileDirectorCallContextValue>) => {
        const call = makeCallValue({ ...thinking, ...patch });
        await show(call);
        for (const button of buttons("Cancel This Request")) {
          expect(button.props.disabled).not.toBe(true);
          await act(async () => button.props.onClick());
        }
        const times = vi.mocked(call.interruptAndListen).mock.calls.length;
        expect(times).toBe(buttons("Cancel This Request").length);
        expect(call.toggleListening).not.toHaveBeenCalled();
        return times;
      };
      expect(await pressed({ displayMode: "ambient" })).toBeGreaterThan(0);
      expect(textContent(renderer!.root)).toContain("Thinking Tap the orb to cancel");
      expect(await pressed({ displayMode: "ambient", reconnecting: true })).toBeGreaterThan(0);
      expect(textContent(renderer!.root)).toContain("Reconnecting Tap the orb to cancel");
      expect(await pressed({ minimized: true })).toBe(1);
      expect(textContent(renderer!.root)).not.toContain("Tap the orb");

      // Not when the turn went another way, and not once the answer is heard.
      expect(await pressed({ canCancel: false })).toBe(0);
      expect(textContent(renderer!.root)).not.toContain("Tap the orb");
      expect(await pressed({ phase: "speaking" })).toBe(0);
      expect(textContent(renderer!.root)).not.toContain("Tap the orb to cancel");
    });

    it("lets a tap while driving call off a request, but never the answer to a question", async () => {
      await show(makeCallValue({ handsFree: true }));
      await act(async () => buttons("Driving Mode")[0]!.props.onClick());
      const call = makeCallValue({ handsFree: true, phase: "thinking", canCancel: true });
      await show(call);
      await act(async () => buttons("Cancel This Request")[0]!.props.onClick());
      expect(call.interruptAndListen).toHaveBeenCalledOnce();

      const asked = { ...call, pending: true, interruptAndListen: vi.fn(async () => {}) };
      await show(asked);
      expect(buttons("Cancel This Request")).toHaveLength(0);
      expect(textContent(renderer!.root)).not.toContain("Tap the orb to cancel");
      await act(async () => buttons("Director Microphone")[0]!.props.onClick());
      expect(asked.interruptAndListen).not.toHaveBeenCalled();
    });
  });
  it("offers mute only in a phone call, in every view, and shows when it is on", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const show = async (patch: Partial<MobileDirectorCallContextValue>) => {
      const call = makeCallValue({ toggleMute: vi.fn(), ...patch });
      await act(async () => {
        renderer = create(
          <MobileDirectorCallContext.Provider value={call}>
            <MobileDirectorCallOverlay />
          </MobileDirectorCallContext.Provider>,
        );
      });
      return call;
    };
    const buttons = (label: string) =>
      renderer!.root.findAll(
        (node) => node.type === "button" && node.props["aria-label"] === label,
      );
    for (const displayMode of ["hybrid", "ambient"] as const) {
      await show({ displayMode });
      expect(buttons("Mute")).toHaveLength(0);
      const call = await show({ displayMode, phoneCall: true, muted: false });
      await act(async () => buttons("Mute")[0]!.props.onClick());
      expect(call.toggleMute).toHaveBeenCalledOnce();
    }
    const call = await show({ displayMode: "ambient", phoneCall: true, muted: true });
    expect(buttons("Unmute")).toHaveLength(1);
    await act(async () => buttons("Driving Mode")[0]!.props.onClick());
    expect(textContent(renderer!.root)).toContain("Muted");
    expect(textContent(renderer!.root)).toContain("Unmute");
    // Opening Driving Mode does not turn the microphone on again.
    expect(call.toggleListening).not.toHaveBeenCalled();
    // While another call has the audio it does not ask for a tap that would do nothing.
    await show({ phoneCall: true, onHold: true });
    expect(textContent(renderer!.root)).toContain("On Hold");
    expect(textContent(renderer!.root)).not.toContain("Tap or hold to talk");
    // The call goes on while the server is away for a moment, also in the small bar.
    for (const minimized of [false, true]) {
      await show({ phase: "thinking", reconnecting: true, minimized });
      expect(textContent(renderer!.root)).toContain("Reconnecting…");
      await show({ phase: "thinking", reconnecting: false, minimized });
      expect(textContent(renderer!.root)).not.toContain("Reconnecting…");
    }
  });

  it("supports Grok-style Ambient Voice mode and Voice/Speed settings popover with preview", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const setDisplayMode = vi.fn();
    const setVoiceId = vi.fn();
    const previewVoice = vi.fn(async () => {});
    const callValue = makeCallValue({
      displayMode: "ambient",
      phase: "speaking",
      lines: [
        {
          id: "line-1",
          who: "Director",
          text: "Everything on the board is green. Want to check today's PRs?",
          createdAt: 1_700_000_000_000,
        },
      ],
      setDisplayMode,
      setVoiceId,
      previewVoice,
    });

    await act(async () => {
      renderer = create(
        <MobileDirectorCallContext.Provider value={callValue}>
          <MobileDirectorCallOverlay />
        </MobileDirectorCallContext.Provider>,
      );
    });

    expect(textContent(renderer!.root)).toContain("Everything on the board is green.");

    // The Director has one voice, so there is only its speed to choose.
    const settingsButton = renderer!.root.find(
      (node) => node.type === "button" && node.props["aria-label"] === "Speed",
    );
    await act(async () => {
      settingsButton.props.onClick();
    });
    expect(textContent(renderer!.root)).toContain("Using the server’s voice");

    const bella = (node: { type: unknown; props: Record<string, unknown> }) =>
      node.type === "button" && node.props["aria-label"] === "Use Bella voice";
    expect(renderer!.root.findAll(bella)).toHaveLength(0);
    expect(textContent(renderer!.root)).not.toContain("Hands-Free");

    // A live work call can still use another voice.
    await act(async () => {
      renderer!.update(
        <MobileDirectorCallContext.Provider value={{ ...callValue, workStatus: "Working" }}>
          <MobileDirectorCallOverlay />
        </MobileDirectorCallContext.Provider>,
      );
    });
    await act(async () => {
      renderer!.root.find(bella).props.onClick();
    });
    expect(setVoiceId).toHaveBeenCalledWith("af_bella");
    expect(previewVoice).toHaveBeenCalledWith("af_bella", 1.0);

    // The written conversation opens from the menu.
    const chatTab = renderer!.root.find(
      (node) => node.type === "button" && node.props["aria-label"] === "Show Conversation",
    );
    await act(async () => {
      chatTab.props.onClick();
    });
    expect(setDisplayMode).toHaveBeenCalledWith("hybrid");

    // Bottom call dock exposes a single red End Director call button in Ambient Voice mode
    const endButtons = renderer!.root.findAll(
      (node) => node.type === "button" && node.props["aria-label"] === "End Director call",
    );
    expect(endButtons).toHaveLength(1);
    await act(async () => {
      endButtons[0]!.props.onClick();
    });
    expect(callValue.hangUp).toHaveBeenCalledTimes(1);
  });

  const showCall = async (overrides: Partial<MobileDirectorCallContextValue>) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const element = (
      <MobileDirectorCallContext.Provider value={makeCallValue(overrides)}>
        <MobileDirectorCallOverlay />
      </MobileDirectorCallContext.Provider>
    );
    await act(async () => {
      if (renderer) renderer.update(element);
      else renderer = create(element);
    });
    return textContent(renderer!.root);
  };

  it.each([
    ["orb", { displayMode: "ambient" }],
    ["conversation", { displayMode: "hybrid" }],
    ["small bar", { minimized: true }],
  ] as const)("shows the words while they are spoken (%s)", async (_name, view) => {
    const heard = { ...view, phase: "listening" } as const;
    expect(await showCall({ ...heard, liveWords: "Who owns the ex" })).toContain("Who owns the ex");
    expect(await showCall({ ...heard, liveWords: "Who owns the export" })).toContain(
      "Who owns the export",
    );
    const quiet = await showCall({ ...heard, liveWords: null });
    expect(quiet).not.toContain("Who owns");
    // The small bar has no room for the hint, which would be cut off.
    expect(quiet.includes("Pause to send")).toBe(!("minimized" in view));
  });

  it.each([
    [null, "Thinking…"],
    ["lookup", "Looking It Up…"],
    ["confirm", "Confirming…"],
    ["send", "Sending It to the Agent…"],
    ["stop", "Stopping the Work…"],
  ] as const)(
    "says what it is doing, or just that it is thinking (%s)",
    async (callStep, label) => {
      const text = await showCall({ phase: "thinking", callStep });
      expect(text).toContain(label);
      expect(text).not.toContain("Checking the board");
    },
  );

  it("says in plain words that something was not answered", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await act(async () => {
      renderer = create(
        <MobileDirectorCallContext.Provider value={makeCallValue({ voiceNote: "ignored" })}>
          <MobileDirectorCallOverlay />
        </MobileDirectorCallContext.Provider>,
      );
    });
    expect(JSON.stringify(renderer!.toJSON())).toContain(
      "Not answered. Start with “Director” if you meant me.",
    );
  });

  it("renders the Liquid Glass minimized capsule cleanly above the iOS toolbar and constrains row text", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const callValue = makeCallValue({ minimized: true, phase: "listening" });

    await act(async () => {
      renderer = create(
        <MobileDirectorCallContext.Provider value={callValue}>
          <MobileDirectorCallOverlay />
        </MobileDirectorCallContext.Provider>,
      );
    });

    expect(renderer!.root.findAllByType("modal" as never)).toHaveLength(0);
    expect(renderer!.root.findAllByType("glass-surface" as never)).toHaveLength(1);

    const positioned = renderer!.root.find(
      (node) => node.type === "div" && node.props.style?.position === "absolute",
    );
    // Insets bottom (34) + 96 iOS floating toolbar clearance = 130
    expect(positioned.props.style.bottom).toBeGreaterThanOrEqual(120);

    // Ensure the minimized title text has flex-1 + min-w-0 so it truncates instead of overlapping buttons.
    const titleSpan = renderer!.root.find(
      (node) =>
        node.type === "span" &&
        node.children.some((child) => typeof child === "string" && child.includes("Listening")),
    );
    expect(String(titleSpan.props.className)).toContain("flex-1");
    expect(String(titleSpan.props.className)).toContain("min-w-0");
  });

  it("deduplicates spotlight action from suggestion chips, uses high-contrast idle mic, and lets errors dismiss", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const clearError = vi.fn();
    const callValue = makeCallValue({
      displayMode: "ambient",
      phase: "idle",
      actions: [
        {
          kind: "open_item",
          itemId: "item-1",
          label: "Review Spend (Backlinks)",
          detail: "Approve $150 spend",
        },
      ],
      suggestions: ["Review Spend (Backlinks)", "Start triage (12)"],
      clearError,
    });

    await act(async () => {
      renderer = create(
        <MobileDirectorCallContext.Provider value={callValue}>
          <MobileDirectorCallOverlay />
        </MobileDirectorCallContext.Provider>,
      );
    });

    // Spotlight action appears once as a card, NOT duplicated as a suggestion chip.
    const matchingButtons = renderer!.root.findAll(
      (node) => node.type === "button" && node.props["aria-label"] === "Review Spend (Backlinks)",
    );
    expect(matchingButtons).toHaveLength(1);
    expect(textContent(renderer!.root)).toContain("Start triage (12)");

    // The idle mic is a solid button in the orb's colour, not a faint grey one.
    const micButton = renderer!.root.find(
      (node) => node.type === "button" && node.props["aria-label"] === "Tap or hold to talk",
    );
    expect(micButton.props.style).toMatchObject({ backgroundColor: "#ffc46b" });

    // When an error is displayed, spotlight card hides and Dismiss clears the error.
    const errorCall = makeCallValue({
      ...callValue,
      error: "Director took too long to reply. Tap Try Again.",
    });
    await act(async () => {
      renderer!.update(
        <MobileDirectorCallContext.Provider value={errorCall}>
          <MobileDirectorCallOverlay />
        </MobileDirectorCallContext.Provider>,
      );
    });

    expect(textContent(renderer!.root)).not.toContain("Driving Mode");
    expect(textContent(renderer!.root)).toContain("Call Interrupted");
    const dismissButton = renderer!.root.find(
      (node) => node.type === "button" && node.props["aria-label"] === "Dismiss error",
    );
    await act(async () => {
      dismissButton.props.onClick();
    });
    expect(clearError).toHaveBeenCalledTimes(1);
  });
});

it("keeps live levels out of call controls and never redraws the orb or the glow for them", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const controls = vi.fn();
  const samples = vi.fn();
  const call = makeCallValue({ phase: "listening" });
  function Controls() {
    const { phase } = useMobileDirectorCall();
    controls(phase);
    return null;
  }
  await act(async () => {
    renderer = create(
      <MobileDirectorCallContext.Provider value={call}>
        <Controls />
        <Profiler id="orb" onRender={samples}>
          <DirectorVoiceOrb phase="listening" />
          <DirectorCallGlow phase="listening" meter={call.meter} quiet={false} />
        </Profiler>
      </MobileDirectorCallContext.Provider>,
    );
  });
  controls.mockClear();
  samples.mockClear();
  for (let i = 1; i <= 100; i++) act(() => call.meter.setAudioLevel(i / 100));
  act(() => call.meter.setAudioLevel(1));
  expect(controls).not.toHaveBeenCalled();
  expect(samples).not.toHaveBeenCalled();
  act(() => call.meter.setSilenceProgress(0.5));
  expect(call.meter.getSnapshot()).toEqual({ audioLevel: 1, silenceProgress: 0.5 });
  expect(samples).not.toHaveBeenCalled();
});
