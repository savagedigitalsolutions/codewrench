import type { EnvironmentId } from "@t3tools/contracts";
import { act, createElement, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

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
  Platform: { OS: "ios", select: (opts: { ios?: unknown }) => opts.ios },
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

import { MobileDirectorCallOverlay } from "./MobileDirectorCallOverlay";
import {
  MobileDirectorCallContext,
  type MobileDirectorCallContextValue,
} from "./mobileDirectorCallContext";

function makeCallValue(
  overrides: Partial<MobileDirectorCallContextValue> = {},
): MobileDirectorCallContextValue {
  return {
    active: true,
    minimized: false,
    phase: "idle",
    environmentId: "env-1" as EnvironmentId,
    environmentLabel: "remote-server",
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
    startCall: vi.fn(async () => {}),
    retryCall: vi.fn(async () => {}),
    hangUp: vi.fn(async () => {}),
    setMinimized: vi.fn(),
    setHandsFree: vi.fn(),
    toggleListening: vi.fn(async () => {}),
    interruptAndListen: vi.fn(async () => {}),
    sendText: vi.fn(async () => {}),
    confirmPending: vi.fn(async () => {}),
    cancelPending: vi.fn(async () => {}),
    executeScreenAction: vi.fn(async () => {}),
    ...overrides,
  };
}

let renderer: ReactTestRenderer | null = null;
afterEach(async () => {
  if (renderer) {
    await act(async () => renderer!.unmount());
    renderer = null;
  }
  vi.unstubAllGlobals();
});

describe("MobileDirectorCallOverlay", () => {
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

    const allText = renderer!.root
      .findAll((node) => node.type === "span")
      .map((node) => node.children.filter((c): c is string => typeof c === "string").join(""))
      .join(" ");
    expect(allText).toContain("Connect to this machine first.");
    expect(allText).not.toContain("Starting your briefing");

    const retryButton = renderer!.root.find(
      (node) =>
        node.type === "button" && node.props["aria-label"] === "Retry connecting to Director",
    );
    await act(async () => {
      retryButton.props.onClick();
    });
    expect(retryCall).toHaveBeenCalledTimes(1);
  });

  it("keeps the mic pulse halo bounded inside its slot when listening at peak volume", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const callValue = makeCallValue({ phase: "listening", audioLevel: 1 });

    await act(async () => {
      renderer = create(
        <MobileDirectorCallContext.Provider value={callValue}>
          <MobileDirectorCallOverlay />
        </MobileDirectorCallContext.Provider>,
      );
    });

    const pulseHalo = renderer!.root.find(
      (node) =>
        node.type === "div" &&
        node.props.pointerEvents === "none" &&
        Array.isArray(node.props.style?.transform),
    );
    const scale = pulseHalo.props.style.transform[0].scale as number;
    expect(scale).toBeGreaterThan(1);
    expect(scale).toBeCloseTo(1.14, 5);
  });

  it("positions the minimized call bar cleanly above the iOS Liquid Glass toolbar and constrains row text", async () => {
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

    const allClassNames = renderer!.root
      .findAll((node) => typeof node.props.className === "string")
      .map((node) => String(node.props.className));
    expect(allClassNames.some((c) => c.includes("bg-card"))).toBe(true);
    expect(allClassNames.some((c) => c.includes("bg-elevated"))).toBe(false);
  });
});
