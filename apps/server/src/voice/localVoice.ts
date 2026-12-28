const DEFAULT_LOCAL_TTS_URL = "http://127.0.0.1:8880";
/** Whisper. It cannot tell voices apart, so no voiceprint is ever sent there. */
export const DEFAULT_LOCAL_STT_URL = "http://127.0.0.1:11440";
const DEFAULT_LOCAL_TTS_MODEL = "kokoro";
const DEFAULT_LOCAL_TTS_VOICE = "af_heart";

export const isLoopbackUrl = (url: string) =>
  /^https?:\/\/(?:127\.0\.0\.1|\[::1\]|localhost)(?::\d{1,5})?$/iu.test(url) && URL.canParse(url);

export function readLocalVoiceConfig() {
  if (process.env.CODEWRENCH_LOCAL_VOICE_DISABLED === "1") return null;
  const ttsUrl = (process.env.CODEWRENCH_LOCAL_VOICE_TTS_URL ?? DEFAULT_LOCAL_TTS_URL)
    .trim()
    .replace(/\/+$/, "");
  const sttUrl = (process.env.CODEWRENCH_LOCAL_VOICE_STT_URL ?? DEFAULT_LOCAL_STT_URL)
    .trim()
    .replace(/\/+$/, "");
  if (![ttsUrl, sttUrl].every(isLoopbackUrl)) return null;
  const ttsModel =
    (process.env.CODEWRENCH_LOCAL_VOICE_TTS_MODEL ?? DEFAULT_LOCAL_TTS_MODEL).trim() ||
    DEFAULT_LOCAL_TTS_MODEL;
  const ttsVoice =
    (process.env.CODEWRENCH_LOCAL_VOICE_NAME ?? DEFAULT_LOCAL_TTS_VOICE).trim() ||
    DEFAULT_LOCAL_TTS_VOICE;
  return { ttsUrl, sttUrl, ttsModel, ttsVoice };
}

/** Wraps raw mono signed 16-bit little-endian PCM bytes in a 44-byte RIFF/WAVE header. */
export function encodePcm16ToWav(pcmBytes: Uint8Array, sampleRate: number): Uint8Array {
  const dataLength = pcmBytes.byteLength - (pcmBytes.byteLength % 2);
  const wav = new Uint8Array(44 + dataLength);
  const view = new DataView(wav.buffer);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) wav[offset + i] = text.charCodeAt(i);
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataLength, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(36, "data");
  view.setUint32(40, dataLength, true);
  wav.set(pcmBytes.subarray(0, dataLength), 44);
  return wav;
}
