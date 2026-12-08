import { act, createElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("../ui/button", () => ({
  Button: (props: Record<string, unknown>) => createElement("button", props),
}));

import { PlanSpeakButton } from "./PlanSpeakButton";

class Utterance {
  voice = null;
  lang = "";
  onend: (() => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;
  addEventListener(type: string, callback: (event: { error: string }) => void) {
    if (type === "end") this.onend = () => callback({ error: "" });
    else if (type === "error") this.onerror = callback;
  }
  constructor(readonly text: string) {}
}
let renderer: ReactTestRenderer | undefined;
const speak = vi.fn<(utterance: Utterance) => void>();
const cancel = vi.fn();

beforeEach(() => {
  speak.mockClear();
  cancel.mockClear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("SpeechSynthesisUtterance", Utterance);
  vi.stubGlobal("window", { speechSynthesis: { speak, cancel, getVoices: () => [] } });
  vi.stubGlobal("document", { documentElement: { lang: "en-US" } });
});

afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
});

const button = () => renderer!.root.findByType("button");

describe("plan Speak control", () => {
  it("starts only on request, reads the full plan, and returns to Speak after completion", async () => {
    const markdown = "# Full plan\n\n" + "Complete the next step. ".repeat(100);
    await act(() => {
      renderer = create(<PlanSpeakButton markdown={markdown} />);
    });
    expect(speak).not.toHaveBeenCalled();
    await act(() => button().props.onClick());
    expect(button().props["aria-label"]).toBe("Stop reading plan");
    for (let i = 0; i < speak.mock.calls.length; i++) {
      await act(() => speak.mock.calls[i]?.[0].onend?.());
    }
    const spoken = speak.mock.calls.map(([utterance]) => utterance.text).join(" ");
    expect(spoken).toBe("Full plan " + "Complete the next step. ".repeat(100).trim());
    expect(button().props["aria-label"]).toBe("Read plan aloud");
  });

  it("cancels when the plan changes and ignores the canceled utterance", async () => {
    await act(() => {
      renderer = create(<PlanSpeakButton markdown="First plan." />);
    });
    await act(() => button().props.onClick());
    const first = speak.mock.calls[0]?.[0];
    await act(() => {
      renderer?.update(<PlanSpeakButton markdown="Replacement plan." />);
    });
    expect(cancel).toHaveBeenCalledTimes(2);
    await act(() => first?.onend?.());
    expect(speak).toHaveBeenCalledTimes(1);
    expect(button().props["aria-label"]).toBe("Read plan aloud");
  });

  it("offers a retry after the speech service reports an error", async () => {
    await act(() => {
      renderer = create(<PlanSpeakButton markdown="Read the plan." />);
    });
    await act(() => button().props.onClick());
    await act(() => speak.mock.calls[0]?.[0].onerror?.({ error: "voice-unavailable" }));
    expect(button().props["aria-label"]).toBe("Read plan aloud");
    expect(renderer!.root.findByProps({ role: "alert" }).children.join("")).toContain(
      "voice-unavailable",
    );
    await act(() => button().props.onClick());
    expect(speak).toHaveBeenCalledTimes(2);
  });
});
