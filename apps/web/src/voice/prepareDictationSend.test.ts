import { expect, it, vi } from "vite-plus/test";
import { prepareDictationSend } from "./prepareDictationSend";
it("blocks sending recoverable audio without cancelling or discarding the draft", () => {
  const cancel = vi.fn(),
    writeLive = vi.fn(),
    detach = vi.fn(),
    clearPolish = vi.fn(),
    onRecoveryRequired = vi.fn();
  expect(
    prepareDictationSend({
      recorder: { getSnapshot: () => ({ state: "recoverable", live: "partial" }), cancel },
      writeLive,
      detach,
      clearPolish,
      onRecoveryRequired,
    }),
  ).toBe(false);
  expect(onRecoveryRequired).toHaveBeenCalledOnce();
  for (const callback of [cancel, writeLive, detach, clearPolish])
    expect(callback).not.toHaveBeenCalled();
});
it("flushes live text then detaches before cancel, and invalidates polish before sending", () => {
  const events: string[] = [];
  expect(
    prepareDictationSend({
      recorder: {
        getSnapshot: () => ({ state: "recording", live: "spoken" }),
        cancel: () => events.push("cancel"),
      },
      writeLive: (text) => events.push(text),
      detach: () => events.push("detach"),
      clearPolish: () => events.push("invalidate"),
      onRecoveryRequired: () => events.push("blocked"),
    }),
  ).toBe(true);
  expect(events).toEqual(["spoken", "detach", "cancel", "invalidate"]);
});
it("invalidates pending polish even when the recorder has already stopped", () => {
  const clearPolish = vi.fn();
  expect(
    prepareDictationSend({
      recorder: null,
      writeLive: vi.fn(),
      detach: vi.fn(),
      clearPolish,
      onRecoveryRequired: vi.fn(),
    }),
  ).toBe(true);
  expect(clearPolish).toHaveBeenCalledOnce();
});
