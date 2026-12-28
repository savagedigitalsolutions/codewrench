import { describe, expect, it } from "vite-plus/test";
import {
  SPEAKER_VETO_CUTOFF,
  enrollSpeakerProfile,
  evaluateSpeakerVeto,
  sampleSpeakerAudio,
  speakerDistance,
  type SpeakerProfileToken,
  type SpeakerSampleToken,
} from "./speakerVeto.ts";

/**
 * Deterministic voiced harmonic synthesizer with time-varying vowel/amplitude modulation
 * so acoustic features (40-band log-mel mean, std >= 0.5, and pitch quantiles) are realistic.
 */
function synthesizeVoice(baseHz: number, spectralTilt: number, variant: number): Float32Array {
  const sampleRate = 16_000;
  const length = sampleRate * 2;
  const pcm = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const t = i / sampleRate;
    const syllableEnv = 0.2 + 0.8 * Math.max(0, Math.sin(2 * Math.PI * (2.6 + variant * 0.13) * t));
    const f0 = baseHz * (1 + 0.04 * Math.sin(2 * Math.PI * (1.8 + variant * 0.1) * t));
    let sample = 0;
    for (let h = 1; h <= 14; h++) {
      const freq = f0 * h;
      if (freq >= 7600) break;
      const formantCenter = spectralTilt + 450 * Math.sin(2 * Math.PI * (1.3 + variant * 0.07) * t);
      const formantGain = Math.exp(-(((freq - formantCenter) / 650) ** 2)) + 0.15 / h;
      sample += Math.sin(2 * Math.PI * freq * t + h * 0.31 * variant) * formantGain;
    }
    pcm[i] = Math.max(-0.95, Math.min(0.95, (sample / 4.5) * syllableEnv));
  }
  return pcm;
}

describe("speakerVeto", () => {
  it("stays disabled by default and never grants access", async () => {
    const samples = Array.from({ length: 6 }, (_, i) =>
      sampleSpeakerAudio(synthesizeVoice(118, 900, i + 1)),
    );
    expect(samples.every((s) => s !== null)).toBe(true);
    const profile = enrollSpeakerProfile(samples as SpeakerSampleToken[]);
    expect(profile).not.toBeNull();
    // Acoustic vectors stay private behind WeakMaps.
    expect(Object.keys(profile!)).toEqual([]);

    const probe = sampleSpeakerAudio(synthesizeVoice(120, 920, 9));
    expect(probe).not.toBeNull();

    const defaultOff = await evaluateSpeakerVeto({ profile, probe });
    expect(defaultOff).toEqual({ veto: true, reason: "unavailable", grantsAccess: false });

    const explicitOff = await evaluateSpeakerVeto({ enabled: false, profile, probe });
    expect(explicitOff).toEqual({ veto: true, reason: "unavailable", grantsAccess: false });
  });

  it("accepts similar voice and vetoes a clearly different voice when explicitly enabled", async () => {
    const ownerSamples = Array.from({ length: 6 }, (_, i) =>
      sampleSpeakerAudio(synthesizeVoice(118, 900, i + 1)),
    ) as SpeakerSampleToken[];
    const ownerProfile = enrollSpeakerProfile(ownerSamples)!;

    const ownerProbe = sampleSpeakerAudio(synthesizeVoice(119, 915, 7))!;
    const otherProbe = sampleSpeakerAudio(synthesizeVoice(245, 2900, 1))!;

    expect(speakerDistance(ownerProfile, ownerProbe)).toBeLessThan(SPEAKER_VETO_CUTOFF);
    expect(speakerDistance(ownerProfile, otherProbe)).toBeGreaterThan(SPEAKER_VETO_CUTOFF);

    const sameResult = await evaluateSpeakerVeto({
      enabled: true,
      profile: ownerProfile,
      probe: ownerProbe,
    });
    expect(sameResult).toEqual({ veto: false, reason: "similar", grantsAccess: false });

    const diffResult = await evaluateSpeakerVeto({
      enabled: true,
      profile: ownerProfile,
      probe: otherProbe,
    });
    expect(diffResult).toEqual({ veto: true, reason: "mismatch", grantsAccess: false });
  });

  it("fails closed on cancellation, forged tokens, duplicate enrollment, and invalid audio", async () => {
    const s = sampleSpeakerAudio(synthesizeVoice(118, 900, 1))!;
    expect(enrollSpeakerProfile([s, s, s, s, s, s])).toBeNull();
    expect(sampleSpeakerAudio(new Float32Array(100))).toBeNull();
    expect(sampleSpeakerAudio(new Float32Array(16_000))).toBeNull();

    const ac = new AbortController();
    ac.abort();
    const cancelled = await evaluateSpeakerVeto({
      enabled: true,
      profile: {} as SpeakerProfileToken,
      probe: {} as SpeakerSampleToken,
      signal: ac.signal,
    });
    expect(cancelled).toEqual({ veto: true, reason: "cancelled", grantsAccess: false });

    const forged = await evaluateSpeakerVeto({
      enabled: true,
      profile: {} as SpeakerProfileToken,
      probe: {} as SpeakerSampleToken,
    });
    expect(forged).toEqual({ veto: true, reason: "unknown", grantsAccess: false });

    // Supports full 15-second streaming turns (240,000 samples) while rejecting oversized audio.
    const twoSec = synthesizeVoice(118, 900, 3);
    const twelveSec = new Float32Array(12 * 16_000);
    for (let offset = 0; offset < twelveSec.length; offset += twoSec.length) {
      twelveSec.set(twoSec, offset);
    }
    expect(sampleSpeakerAudio(twelveSec)).not.toBeNull();
    expect(sampleSpeakerAudio(new Float32Array(240_001))).toBeNull();
  });
});
