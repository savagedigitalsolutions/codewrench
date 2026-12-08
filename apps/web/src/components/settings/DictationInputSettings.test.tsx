import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { DictationInputSettings } from "./DictationInputSettings";
import { readDictationInput, saveDictationInput } from "../workbench/dictationInput";

vi.mock("../ui/select", () => ({
  Select: ({
    children,
    onValueChange,
    ...props
  }: {
    children: React.ReactNode;
    onValueChange: (value: string) => void;
  }) => (
    <select {...props} onChange={(event) => onValueChange(event.target.value)}>
      {children}
    </select>
  ),
  SelectTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SelectValue: () => null,
  SelectPopup: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SelectItem: ({ children, value }: { children: React.ReactNode; value: string }) => (
    <option value={value}>{children}</option>
  ),
}));
let renderer: ReactTestRenderer;
let media: EventTarget & {
  enumerateDevices: ReturnType<typeof vi.fn>;
  getUserMedia: ReturnType<typeof vi.fn>;
};
let saved: Map<string, string>;
const mic = { deviceId: "usb", kind: "audioinput", label: "USB microphone" };
const mount = async () => {
  await act(async () => {
    renderer = create(<DictationInputSettings />);
  });
};
const change = async (value: string) => {
  await act(async () => {
    renderer.root.findByType("select").props.onChange({ target: { value } });
  });
};
const content = () => JSON.stringify(renderer.toJSON());
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  saved = new Map();
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => saved.get(key),
      setItem: (key: string, value: string) => saved.set(key, value),
    },
  });
  media = Object.assign(new EventTarget(), {
    enumerateDevices: vi.fn().mockResolvedValue([mic]),
    getUserMedia: vi.fn(),
  });
  vi.stubGlobal("navigator", { mediaDevices: media });
});
afterEach(async () => {
  if (renderer) await act(async () => renderer.unmount());
  vi.unstubAllGlobals();
});

it("persists user selection across mounts and retains it through disconnect/reconnect", async () => {
  await mount();
  expect(media.getUserMedia).not.toHaveBeenCalled();
  await change("usb");
  expect(readDictationInput()).toBe("usb");
  await act(async () => renderer.unmount());
  await mount();
  expect(renderer.root.findByType("select").props.value).toBe("usb");
  media.enumerateDevices.mockResolvedValue([]);
  await act(async () => {
    media.dispatchEvent(new Event("devicechange"));
  });
  expect(content()).toContain("will not switch microphones automatically");
  expect(readDictationInput()).toBe("usb");
  media.enumerateDevices.mockResolvedValue([mic]);
  await act(async () => {
    media.dispatchEvent(new Event("devicechange"));
  });
  expect(content()).toContain("USB microphone");
  expect(content()).not.toContain("will not switch microphones automatically");
  await change("default");
  expect(readDictationInput()).toBe("default");
});
it("requests permission only on explicit action, stops probe tracks, and reveals inputs", async () => {
  media.enumerateDevices.mockResolvedValue([]);
  const stop = vi.fn();
  media.getUserMedia.mockImplementation(async () => {
    media.enumerateDevices.mockResolvedValue([mic]);
    return { getTracks: () => [{ stop }, { stop }] };
  });
  await mount();
  expect(content()).toContain("No named inputs");
  expect(media.getUserMedia).not.toHaveBeenCalled();
  await act(async () => renderer.root.findByType("button").props.onClick());
  expect(stop).toHaveBeenCalledTimes(2);
  expect(content()).toContain("Microphone access is allowed");
  expect(content()).toContain("Check microphone again");
  expect(content()).toContain("USB microphone");
  expect(readDictationInput()).toBe("default");
});
it("shows permission and storage failures without replacing the saved choice", async () => {
  saveDictationInput("usb");
  media.getUserMedia.mockRejectedValue(new DOMException("denied", "NotAllowedError"));
  await mount();
  await act(async () => renderer.root.findByType("button").props.onClick());
  expect(content()).toContain("permission was denied");
  vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
    throw new Error("storage blocked");
  });
  await change("default");
  expect(content()).toContain("Could not save");
  expect(renderer.root.findByType("select").props.value).toBe("usb");
  expect(readDictationInput()).toBe("usb");
});
it("reports enumeration failures without requesting permission", async () => {
  media.enumerateDevices.mockRejectedValue(new Error("Device discovery failed"));
  await mount();
  expect(content()).toContain("Device discovery failed");
  expect(media.getUserMedia).not.toHaveBeenCalled();
});

it("probes the selected microphone and confirms an already granted permission", async () => {
  saveDictationInput("usb");
  const stop = vi.fn();
  media.getUserMedia.mockResolvedValue({ getTracks: () => [{ stop }] });
  await mount();
  await act(async () => renderer.root.findByType("button").props.onClick());
  expect(media.getUserMedia).toHaveBeenCalledWith({
    audio: { deviceId: { exact: "usb" }, echoCancellation: true, noiseSuppression: true },
    video: false,
  });
  expect(stop).toHaveBeenCalledOnce();
  expect(content()).toContain("Microphone access is allowed");
});
