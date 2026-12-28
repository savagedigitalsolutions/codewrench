// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { DirectorVoiceSettingsDrawer } from "./DirectorVoiceSettingsDrawer";

afterEach(() => {
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("DirectorVoiceSettingsDrawer", () => {
  it("renders Kokoro voice presets and speed pills and triggers callbacks", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    const onChangeVoiceId = vi.fn();
    const onChangeSpeechSpeed = vi.fn();
    const onPreviewVoice = vi.fn();
    const onSelectProvider = vi.fn();

    act(() => {
      root.render(
        <DirectorVoiceSettingsDrawer
          open
          onClose={() => {}}
          voiceProvider="local"
          onSelectProvider={onSelectProvider}
          prefs={{ voiceId: "af_heart", speechSpeed: 1.0 }}
          onChangeVoiceId={onChangeVoiceId}
          onChangeSpeechSpeed={onChangeSpeechSpeed}
          onPreviewVoice={onPreviewVoice}
          previewingVoiceId={null}
          active={false}
          busy={false}
          configured
          toDirector={false}
          apiKey=""
          onChangeApiKey={() => {}}
          onSaveApiKey={() => {}}
        />,
      );
    });

    const buttons = Array.from(host.querySelectorAll("button"));
    const georgeButton = buttons.find((btn) => btn.textContent?.includes("George"));
    expect(georgeButton).toBeTruthy();
    act(() => {
      georgeButton!.click();
    });
    expect(onChangeVoiceId).toHaveBeenCalledWith("bm_george");
    expect(onPreviewVoice).toHaveBeenCalledWith("bm_george", 1.0);

    const speedButton = buttons.find((btn) => btn.textContent?.trim() === "1.15x");
    expect(speedButton).toBeTruthy();
    act(() => {
      speedButton!.click();
    });
    expect(onChangeSpeechSpeed).toHaveBeenCalledWith(1.15);

    const select = host.querySelector<HTMLSelectElement>("#voice-provider");
    expect(select).toBeTruthy();
    act(() => {
      const descriptor = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
      descriptor?.set?.call(select, "gemini");
      select!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onSelectProvider).toHaveBeenCalledWith("gemini");

    act(() => {
      root.unmount();
    });
  });

  it("has only the speed to choose on a Director call", () => {
    const onChangeSpeechSpeed = vi.fn();
    const host = document.createElement("div");
    const root = createRoot(host);
    act(() => {
      root.render(
        <DirectorVoiceSettingsDrawer
          open
          onClose={() => {}}
          voiceProvider="local"
          onSelectProvider={() => {}}
          prefs={{ voiceId: "af_heart", speechSpeed: 1.0 }}
          onChangeVoiceId={() => {}}
          onChangeSpeechSpeed={onChangeSpeechSpeed}
          previewingVoiceId={null}
          active
          busy={false}
          configured
          toDirector
          apiKey=""
          onChangeApiKey={() => {}}
          onSaveApiKey={() => {}}
        />,
      );
    });
    expect(host.querySelector("select")).toBeNull();
    expect(host.textContent).not.toMatch(/George|Kokoro|Whisper|GPU|Provider/);
    act(() => {
      [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "1.15x")!.click();
    });
    expect(onChangeSpeechSpeed).toHaveBeenCalledWith(1.15);
    act(() => root.unmount());
  });
});
