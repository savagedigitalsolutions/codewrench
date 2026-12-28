// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vite-plus/test";
import { canCall, readCallPieces } from "./callPieces";

const status = {
  configured: false,
  elevenLabsConfigured: false,
  geminiConfigured: false,
  localConfigured: false,
};
const voices = (...found: { lang: string; localService: boolean }[]) => {
  vi.stubGlobal("SpeechSynthesisUtterance", vi.fn());
  vi.stubGlobal("speechSynthesis", { getVoices: () => found });
};
const noLock = vi.fn(async () => null);
afterEach(() => {
  vi.unstubAllGlobals();
  noLock.mockClear();
});

it("lets this device speak only with an English voice installed on it", async () => {
  const mute = { ...status, localSpeaking: false, localListening: true };
  voices({ lang: "en-US", localService: false }, { lang: "de-DE", localService: true });
  expect((await readCallPieces(mute, noLock)).speaking).toBe("none");
  voices({ lang: "en-US", localService: true });
  const pieces = await readCallPieces(mute, noLock);
  expect(pieces.speaking).toBe("device");
  expect(canCall(pieces)).toBe(true);
});

it("never asks this device while the server does both, or does not say which half it lacks", async () => {
  const getVoices = vi.fn(() => []);
  const getDictationStatus = vi.fn();
  vi.stubGlobal("SpeechSynthesisUtterance", vi.fn());
  vi.stubGlobal("speechSynthesis", { getVoices });
  vi.stubGlobal("desktopBridge", { startNativeCallSpeech: vi.fn(), getDictationStatus });
  const healthy = { ...status, localConfigured: true, localSpeaking: true, localListening: true };
  expect(await readCallPieces(healthy, noLock)).toMatchObject({
    speaking: "server",
    listening: "server",
  });
  expect(await readCallPieces(status, noLock)).toMatchObject({
    speaking: "none",
    listening: "none",
    model: null,
  });
  expect(getVoices).not.toHaveBeenCalled();
  expect(getDictationStatus).not.toHaveBeenCalled();
  expect(noLock).not.toHaveBeenCalled();
});
