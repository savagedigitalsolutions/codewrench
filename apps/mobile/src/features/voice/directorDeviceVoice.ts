import * as Speech from "expo-speech";

// Expo reports Apple's premium voices as Default. Use the identifier returned
// by iOS, never synthesize an identifier for a voice that may not be installed.
export function selectDirectorVoice(voices: readonly Speech.Voice[], preset: string) {
  const language = preset.startsWith("b") ? "en-GB" : "en-US";
  const masculine = preset[1] === "m";
  let best: Speech.Voice | undefined;
  let bestScore = -1;
  let highQuality = false;
  for (const voice of voices) {
    if (!voice.identifier || !/^en[-_]/i.test(voice.language)) continue;
    const label = voice.name + " " + voice.identifier;
    if (/personal|novelty|eloquence/i.test(label)) continue;
    const premium = /premium/i.test(label);
    const enhanced = voice.quality === "Enhanced" || /enhanced/i.test(label);
    const male = /^(alex|daniel|evan|aaron|tom|nathan|oliver|jamie|lee|arthur|rishi)\b/i.test(
      voice.name,
    );
    const female =
      /^(ava|samantha|susan|allison|zoe|joelle|nicky|serena|stephanie|kate|karen|moira|tessa|fiona)\b/i.test(
        voice.name,
      );
    const matches = masculine ? male : female;
    // Leave an unknown compact voice to the system language default.
    if (!premium && !enhanced && !male && !female) continue;
    const locale = voice.language.replace("_", "-").toLowerCase();
    const score =
      (premium ? 14 : enhanced ? 12 : 0) +
      (locale === language.toLowerCase() ? 6 : 0) +
      (matches ? 4 : male || female ? 0 : 2);
    if (score > bestScore) {
      best = voice;
      bestScore = score;
      highQuality = premium || enhanced;
    }
  }
  return {
    language: best?.language ?? language,
    voice: best?.identifier,
    highQuality,
  };
}

export function createDirectorDeviceVoice() {
  // Discovery runs alongside call setup. Never hold playback or the microphone
  // for it. A late result belongs only to this call.
  let voices: Speech.Voice[] = [];
  void Speech.getAvailableVoicesAsync().then(
    (available) => {
      voices = available;
    },
    () => {},
  );
  let fallback: { preset: string; until: number } | undefined;
  return {
    retry() {
      fallback = undefined;
    },
    hasHighQualityVoice(preset: string) {
      return selectDirectorVoice(voices, preset).highQuality;
    },
    preferDevice(preset: string) {
      return fallback?.preset === preset && Date.now() < fallback.until;
    },
    select(preset: string) {
      const selected = selectDirectorVoice(voices, preset);
      // Don't pay the server timeout on every turn or keep switching voices.
      // Probe sooner if the phone only has basic voices. Never extend the
      // recovery window just because the caller keeps talking.
      if (fallback?.preset !== preset || Date.now() >= fallback.until) {
        fallback = { preset, until: Date.now() + (selected.highQuality ? 30_000 : 10_000) };
      }
      return selected;
    },
  };
}
