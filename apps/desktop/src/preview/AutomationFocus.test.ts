import * as NodeEvents from "node:events";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const native = vi.hoisted(() => ({ focused: null as unknown, window: null as unknown }));
vi.mock("electron", () => ({
  app: { isPackaged: false },
  BrowserWindow: { fromWebContents: () => native.window },
  webContents: { getFocusedWebContents: () => native.focused },
}));
import { preserveAutomationFocus } from "./AutomationFocus.ts";

function fixture() {
  const host = Object.assign(new NodeEvents.EventEmitter(), {
    id: 1,
    isDestroyed: vi.fn(() => false),
    mainFrame: { routingId: 1 },
    focusedFrame: null as { routingId: number } | null,
    executeJavaScript: vi.fn(async (expression: string) => {
      if (expression.includes("?.restore()")) host.focusedFrame = host.mainFrame;
      return true;
    }),
  });
  const guest = Object.assign(new NodeEvents.EventEmitter(), {
    focusedFrame: { routingId: 2 },
    id: 2,
    hostWebContents: host,
    isDestroyed: vi.fn(() => false),
  });
  const window = Object.assign(new NodeEvents.EventEmitter(), {
    id: 3,
    isDestroyed: vi.fn(() => false),
    isFocused: vi.fn(() => true),
    isEnabled: vi.fn(() => true),
  });
  host.focusedFrame = host.mainFrame;
  native.focused = host;
  native.window = window;
  const begin = () => preserveAutomationFocus(guest as unknown as Electron.WebContents, "action-1");
  return { host, guest, window, begin };
}

beforeEach(() => {
  vi.unstubAllEnvs();
});

describe("automation native focus ownership", () => {
  it("repairs a native guest transfer while leaving the host DOM selection alone", async () => {
    const { host, guest, begin } = fixture();
    const lease = await begin();
    // Models CDP mouse dispatch / element.focus: the composer DOM can still
    // be active even though the guest now receives physical keyboard input.
    host.focusedFrame = guest.focusedFrame;
    await lease.repair();
    expect(host.focusedFrame).toBe(host.mainFrame);
    expect(
      host.executeJavaScript.mock.calls.filter(([s]) => s.includes("?.restore()")),
    ).toHaveLength(1);
    await lease.dispose();
    host.focusedFrame = guest.focusedFrame;
    await lease.repair();
    expect(
      host.executeJavaScript.mock.calls.filter(([s]) => s.includes("?.restore()")),
    ).toHaveLength(1);
    expect(host.eventNames()).toEqual([]);
    expect(guest.eventNames()).toEqual([]);
  });

  it.each([
    "human",
    "click",
    "shortcut",
    "navigation",
    "popup",
    "app-switch",
    "dialog",
    "destroyed",
    "other-owner",
  ])("yields permanently to %s even if the guest later gains focus", async (reason) => {
    const { host, guest, window, begin } = fixture();
    const lease = await begin();
    if (reason === "human") lease.cancel();
    if (reason === "click") host.emit("input-event", {}, { type: "mouseDown" });
    if (reason === "shortcut") host.emit("before-input-event", {}, { type: "keyDown", key: "Tab" });
    if (reason === "navigation") host.emit("did-start-navigation");
    if (reason === "popup") guest.emit("did-create-window");
    if (reason === "app-switch") {
      window.emit("blur");
      window.emit("focus");
    }
    if (reason === "dialog") window.isEnabled.mockReturnValue(false);
    if (reason === "destroyed") guest.isDestroyed.mockReturnValue(true);
    host.focusedFrame = reason === "other-owner" ? { routingId: 4 } : guest.focusedFrame;
    await lease.repair();
    expect(lease.cancelled).toBe(true);
    window.isEnabled.mockReturnValue(true);
    guest.isDestroyed.mockReturnValue(false);
    host.focusedFrame = guest.focusedFrame;
    await lease.dispose();
    expect(
      host.executeJavaScript.mock.calls.filter(([s]) => s.includes("?.restore()")),
    ).toHaveLength(0);
    expect(window.eventNames()).toEqual([]);
  });

  it("does not acquire ownership from another renderer or a background window", async () => {
    for (const background of [false, true]) {
      const { host, guest, window, begin } = fixture();
      if (background) window.isFocused.mockReturnValue(false);
      else host.focusedFrame = guest.focusedFrame;
      const lease = await begin();
      host.focusedFrame = guest.focusedFrame;
      await lease.dispose();
      expect(
        host.executeJavaScript.mock.calls.filter(([s]) => s.includes("?.restore()")),
      ).toHaveLength(0);
    }
  });

  it("allows ordinary composer typing while an action is pending", async () => {
    const { host, guest, begin } = fixture();
    const lease = await begin();
    host.emit("before-input-event", {}, { type: "keyDown", key: "a" });
    host.focusedFrame = guest.focusedFrame;
    await lease.dispose();
    expect(host.focusedFrame).toBe(host.mainFrame);
  });

  it("does not recurse when restoration re-enters repair", async () => {
    const { host, guest, begin } = fixture();
    const lease = await begin();
    host.focusedFrame = guest.focusedFrame;
    host.executeJavaScript.mockImplementation(async (expression) => {
      if (expression.includes("?.restore()")) {
        await lease.repair();
        host.focusedFrame = host.mainFrame;
      }
      return true;
    });
    await lease.repair();
    expect(host.focusedFrame).toBe(host.mainFrame);
    await lease.dispose();
    expect(
      host.executeJavaScript.mock.calls.filter(([s]) => s.includes("?.restore()")),
    ).toHaveLength(1);
  });

  it("logs bounded IDs only when development diagnostics are explicitly enabled", async () => {
    vi.stubEnv("CODEWRENCH_DEBUG_PREVIEW_FOCUS", "1");
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    try {
      const { begin } = fixture();
      for (let i = 0; i < 60; i++) await (await begin()).dispose();
      expect(debug).toHaveBeenCalledTimes(100);
      expect(debug.mock.calls[0]).toEqual([
        "preview-native-focus",
        {
          actionId: "action-1",
          phase: "begin",
          hostId: 1,
          guestId: 2,
          focusedFrameId: 1,
          windowId: 3,
          cancelled: false,
        },
      ]);
    } finally {
      debug.mockRestore();
    }
  });
});
