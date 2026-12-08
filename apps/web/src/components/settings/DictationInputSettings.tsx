import { useEffect, useRef, useState } from "react";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import {
  dictationInputError,
  readDictationInput,
  openDictationInput,
  saveDictationInput,
  SYSTEM_INPUT,
} from "../workbench/dictationInput";
import { SettingsRow } from "./settingsLayout";

export function DictationInputSettings() {
  const [selected, setSelected] = useState(() => {
    try {
      return readDictationInput();
    } catch {
      return SYSTEM_INPUT;
    }
  });
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [error, setError] = useState("");
  const [accessGranted, setAccessGranted] = useState(false);
  const [probing, setProbing] = useState(false);
  const refresh = useRef<(() => Promise<void>) | null>(null);
  const supported = typeof navigator.mediaDevices?.enumerateDevices === "function";

  useEffect(() => {
    if (!supported) return;
    let alive = true;
    let revision = 0;
    const update = async () => {
      const current = ++revision;
      try {
        const list = await navigator.mediaDevices.enumerateDevices();
        if (alive && current === revision) {
          setDevices(
            list.filter(
              (device) =>
                device.kind === "audioinput" && device.deviceId && device.deviceId !== SYSTEM_INPUT,
            ),
          );
        }
      } catch (cause) {
        if (alive && current === revision) setError(dictationInputError(cause));
      }
    };
    refresh.current = update;
    void update();
    navigator.mediaDevices.addEventListener("devicechange", update);
    return () => {
      alive = false;
      refresh.current = null;
      navigator.mediaDevices.removeEventListener("devicechange", update);
    };
  }, [supported]);

  const chosen = devices.find((device) => device.deviceId === selected);
  const missing = selected !== SYSTEM_INPUT && !chosen;
  const label =
    selected === SYSTEM_INPUT
      ? "System default"
      : chosen?.label || "Saved microphone (unavailable or permission needed)";
  const requestAccess = async () => {
    setProbing(true);
    setError("");
    try {
      // Only this explicit action requests access. This probe never changes the saved input.
      const stream = await openDictationInput(selected);
      setAccessGranted(true);
      stream.getTracks().forEach((track) => track.stop());
      await refresh.current?.();
    } catch (cause) {
      setAccessGranted(false);
      setError(dictationInputError(cause));
    } finally {
      setProbing(false);
    }
  };

  return (
    <SettingsRow
      title="Dictation microphone"
      description={
        error ||
        (!supported
          ? "Microphone selection is unavailable in this client."
          : missing
            ? "The saved microphone is unavailable or hidden until permission is granted. Reconnect it or choose another input. Dictation will not switch microphones automatically."
            : "Saved only on this device. Changes apply to the next recording. Allow access to reveal microphone names.")
      }
      control={
        <div className="flex flex-col gap-2">
          <Select
            value={selected}
            disabled={!supported}
            onValueChange={(value) => {
              if (!value) return;
              try {
                saveDictationInput(value);
                setSelected(value);
                setAccessGranted(false);
                setError("");
              } catch {
                setError(
                  "Could not save the microphone choice on this device. Your previous choice is still in use.",
                );
              }
            }}
          >
            <SelectTrigger size="sm" className="w-full sm:w-56" aria-label="Dictation microphone">
              <SelectValue>{label}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem value={SYSTEM_INPUT}>System default</SelectItem>
              {missing && <SelectItem value={selected}>{label}</SelectItem>}
              {devices.map((device, index) => (
                <SelectItem key={device.deviceId} value={device.deviceId}>
                  {device.label || `Microphone ${index + 1}`}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Button
            size="xs"
            variant="outline"
            disabled={!supported || probing}
            onClick={() => void requestAccess()}
          >
            {probing
              ? "Waiting for microphone access…"
              : accessGranted
                ? "Check microphone again"
                : "Allow microphone access"}
          </Button>
          {accessGranted && !error && (
            <span className="text-xs text-muted-foreground" role="status">
              Microphone access is allowed. Speech transcription is handled separately by the
              dictation engine.
            </span>
          )}
          {supported && devices.length === 0 && (
            <span className="text-xs text-muted-foreground" role="status">
              No named inputs available. Connect a microphone or allow access.
            </span>
          )}
        </div>
      }
    />
  );
}
