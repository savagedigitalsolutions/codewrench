import type { DictationSnapshot } from "../components/workbench/dictationRecorder";
/** Resolve the voice draft synchronously before a send captures it or starts asynchronous work. */
export function prepareDictationSend(input: {
  recorder: {
    getSnapshot: () => Pick<DictationSnapshot, "state" | "live">;
    cancel: () => void;
  } | null;
  writeLive: (text: string) => void;
  detach: () => void;
  clearPolish: () => void;
  onRecoveryRequired: () => void;
}): boolean {
  const snapshot = input.recorder?.getSnapshot();
  if (snapshot?.state === "recoverable") {
    input.onRecoveryRequired();
    return false;
  }
  if (snapshot && snapshot.state !== "idle") {
    if (snapshot.live) input.writeLive(snapshot.live);
    // Cancel normally removes this recording's text. Detach first when sending.
    input.detach();
    input.recorder?.cancel();
  }
  input.clearPolish();
  return true;
}
