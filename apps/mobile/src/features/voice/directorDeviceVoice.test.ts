import type { Voice } from "expo-speech";
import { describe, expect, it, vi } from "vite-plus/test";
import { selectDirectorVoice } from "./directorDeviceVoice";

vi.mock("expo-speech", () => ({}));

function voice(name: string, language = "en-US", quality = "Default") {
  return { name, language, identifier: name, quality } as Voice;
}

describe("Director iPhone voices", () => {
  it("prefers natural voices with the chosen accent and character", () => {
    const voices = [
      voice("Ava (Premium)"),
      voice("Daniel", "en-GB", "Enhanced"),
      voice("Serena", "en-GB", "Enhanced"),
      voice("Samantha"),
      voice("Tom", "en-US", "Enhanced"),
    ];
    expect(selectDirectorVoice(voices, "bf_emma").voice).toBe("Serena");
    expect(selectDirectorVoice(voices, "bm_george").voice).toBe("Daniel");
    expect(selectDirectorVoice(voices, "af_heart").voice).toBe("Ava (Premium)");
    expect(selectDirectorVoice(voices, "am_echo").voice).toBe("Tom");
  });

  it("leaves the locale default in place if only unsuitable voices exist", () => {
    const voices = [
      voice("Zarvox"),
      voice("Personal Voice", "en-US", "Enhanced"),
      voice("com.apple.eloquence.en-US.Reed", "en-US", "Enhanced"),
      voice("Thomas (Premium)", "fr-FR"),
    ];
    expect(selectDirectorVoice(voices, "bm_george")).toEqual({
      language: "en-GB",
      voice: undefined,
      highQuality: false,
    });
    expect(selectDirectorVoice([...voices, voice("Daniel", "en-GB")], "bm_george").voice).toBe(
      "Daniel",
    );
  });
});
