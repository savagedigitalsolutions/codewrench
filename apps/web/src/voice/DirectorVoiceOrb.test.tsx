// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { DirectorMiniEqualizer, DirectorVoiceOrb } from "./DirectorVoiceOrb";

afterEach(() => {
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("DirectorVoiceOrb", () => {
  it("renders phase, size, and silence countdown arc when silenceProgress > 0.02", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    act(() => {
      root.render(<DirectorVoiceOrb phase="listening" size="hero" silenceProgress={0.5} />);
    });

    const orb = host.querySelector("[data-voice-orb]");
    expect(orb?.getAttribute("data-voice-orb-phase")).toBe("listening");
    expect(orb?.getAttribute("data-voice-orb-size")).toBe("hero");
    const dashedCircles = host.querySelectorAll("circle[stroke-dasharray]");
    expect(dashedCircles.length).toBeGreaterThanOrEqual(1);

    act(() => {
      root.render(<DirectorVoiceOrb phase="speaking" size="mini" silenceProgress={0} />);
    });

    expect(orb?.getAttribute("data-voice-orb-phase")).toBe("speaking");
    expect(orb?.getAttribute("data-voice-orb-size")).toBe("mini");

    act(() => {
      root.unmount();
    });
  });

  it("keeps one size in every state and loads the faster picture once it is needed, then keeps it", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const layers: number[] = [];
    const seen = (["idle", "listening", "thinking", "speaking", "muted", "error"] as const).map(
      (phase) => {
        act(() =>
          root.render(<DirectorVoiceOrb phase={phase} size="hero" silenceProgress={0.5} />),
        );
        const orb = host.querySelector<HTMLElement>("[data-voice-orb]")!;
        expect(orb.style.transform).toBe("");
        layers.push(host.querySelectorAll("[data-voice-orb-layer]").length);
        return [orb, orb.querySelector("img")!]
          .map((el) => `${el.getAttribute("style")}${el.getAttribute("width")}`)
          .join();
      },
    );
    expect(new Set(seen).size).toBe(1);
    expect(layers).toEqual([1, 1, 2, 2, 2, 2]);
    act(() => root.unmount());
  });

  it("falls back to a still on animation failure without disabling the next size", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const render = (size: "hero" | "compact" | "mini", muted = false) => {
      act(() => root.render(<DirectorVoiceOrb phase={muted ? "muted" : "speaking"} size={size} />));
    };
    render("hero");
    const image = host.querySelector("img")!;
    expect(host.querySelector("source")?.media).toContain("prefers-reduced-motion: no-preference");
    const fallback = image.src;
    act(() => {
      image.dispatchEvent(new Event("error"));
    });
    expect(host.querySelector("source")).toBeNull();
    expect(host.querySelector("img")?.src).toBe(fallback);
    render("compact");
    expect(host.querySelector("source")).not.toBeNull();
    render("compact", true);
    expect(host.querySelector("source")).toBeNull();
    render("mini");
    expect(host.querySelector("source")).toBeNull();
    expect(host.querySelector("img")?.src).not.toBe(fallback);
    act(() => root.unmount());
  });

  it("renders 5 bars in DirectorMiniEqualizer", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    act(() => {
      root.render(<DirectorMiniEqualizer active phase="speaking" />);
    });

    expect(host.querySelectorAll("[data-voice-eq-bar]").length).toBe(5);
    expect(host.querySelector("[data-voice-eq]")?.getAttribute("data-voice-eq-active")).toBe(
      "true",
    );

    act(() => {
      root.unmount();
    });
  });
});
