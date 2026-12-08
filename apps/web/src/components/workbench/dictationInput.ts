// Deliberately outside scoped/server settings: microphone IDs belong to this browser/device.
const STORAGE_KEY = "codewrench.dictationInputDevice";
export const SYSTEM_INPUT = "default";

export function readDictationInput(): string {
  return window.localStorage?.getItem(STORAGE_KEY) || SYSTEM_INPUT;
}

export function saveDictationInput(deviceId: string): void {
  window.localStorage.setItem(STORAGE_KEY, deviceId);
}

export function dictationInputError(error: unknown): string {
  const name = error instanceof Error ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "Microphone permission was denied. Allow microphone access in system settings, then try again.";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") {
    return "The dictation microphone is unavailable. Reconnect it or choose another input in Dictation settings.";
  }
  if (name === "NotReadableError") {
    return "The dictation microphone could not be opened. Check whether another app is using it, then try again.";
  }
  return error instanceof Error ? error.message : "Microphone access failed.";
}

export async function openDictationInput(deviceId: string): Promise<MediaStream> {
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        ...(deviceId === SYSTEM_INPUT ? {} : { deviceId: { exact: deviceId } }),
      },
      video: false,
    });
  } catch (error) {
    throw new Error(dictationInputError(error), { cause: error });
  }
}
