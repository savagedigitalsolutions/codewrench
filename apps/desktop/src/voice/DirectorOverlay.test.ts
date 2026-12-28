import * as NodeEvents from "node:events";
import type { WebContents } from "electron";
import { expect, it, vi } from "vite-plus/test";
import { DIRECTOR_ACTION_CHANNEL, DIRECTOR_OVERLAY_CHANNEL } from "../ipc/channels.ts";
import { DirectorOverlay } from "./DirectorOverlay.ts";

class Panel extends NodeEvents.EventEmitter {
  static last: Panel;
  webContents = Object.assign(new NodeEvents.EventEmitter(), {
    ipc: new NodeEvents.EventEmitter(),
    mainFrame: {},
    setWindowOpenHandler: vi.fn(),
    send: vi.fn(),
  });
  destroyed = false;
  readonly options: Electron.BrowserWindowConstructorOptions;
  constructor(options: Electron.BrowserWindowConstructorOptions) {
    super();
    this.options = options;
    Panel.last = this;
  }
  setContentProtection = vi.fn();
  setAlwaysOnTop = vi.fn();
  setVisibleOnAllWorkspaces = vi.fn();
  setFocusable = vi.fn();
  showInactive = vi.fn();
  focus = vi.fn();
  blur = vi.fn();
  isFocused = () => true;
  setIgnoreMouseEvents = vi.fn();
  setBounds = vi.fn((rect: Electron.Rectangle) => {
    Object.assign(this.options, rect);
  });
  getBounds = () => this.options;
  loadURL = async () => {};
  isVisible = () => false;
  isDestroyed = () => this.destroyed;
  destroy() {
    this.destroyed = true;
    this.emit("closed");
  }
  action(input: unknown, senderFrame = this.webContents.mainFrame) {
    this.webContents.ipc.emit(DIRECTOR_ACTION_CHANNEL, { senderFrame }, input);
  }
}
const primary = {
  id: 1,
  bounds: { y: 0 },
  workArea: { x: 0, y: 24, width: 390, height: 844 },
};
const screen = Object.assign(new NodeEvents.EventEmitter(), {
  getCursorScreenPoint: () => ({ x: 0, y: 0 }),
  getDisplayNearestPoint: vi.fn(() => primary),
  getAllDisplays: vi.fn(() => [primary]),
});
vi.mock("electron", () => ({
  get BrowserWindow() {
    return Panel;
  },
  get screen() {
    return screen;
  },
}));

function fixture(platform: "darwin" | "win32" = "darwin") {
  const owner = Object.assign(new NodeEvents.EventEmitter(), {
    send: vi.fn(),
    isDestroyed: () => false,
  });
  const state = {
    callId: "call",
    phase: "listening",
    muted: false,
    awaitingConfirmation: false,
  } as const;
  const overlay = new DirectorOverlay();
  const update = (next: Parameters<typeof overlay.update>[2]) =>
    overlay.update(owner as unknown as WebContents, "/preload", next, platform);
  update(state);
  return { owner, state, update, panel: Panel.last };
}

it("never focuses on status changes and collapses on blur without replacing the panel", () => {
  const { panel, update, state } = fixture();
  expect(panel.options.type).toBe("panel");
  // Without this, opening a card in a full-screen app left the owner on a black screen.
  expect(panel.options.fullscreenable).toBe(false);
  expect(panel.setVisibleOnAllWorkspaces).toHaveBeenCalledWith(
    true,
    expect.objectContaining({ visibleOnFullScreen: true }),
  );
  update({ ...state, phase: "working" });
  expect(panel.showInactive).not.toHaveBeenCalled();
  panel.action("ready");
  expect(panel.showInactive).toHaveBeenCalledOnce();
  expect(panel.focus).not.toHaveBeenCalled();
  expect(panel.webContents.send).toHaveBeenCalledWith(
    DIRECTOR_OVERLAY_CHANNEL,
    { ...state, phase: "working" },
    false,
  );
  panel.action("expand");
  expect(panel.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ width: 390, x: 0 }));
  update({ ...state, phase: "speaking" });
  expect(panel.focus).toHaveBeenCalledOnce();
  panel.emit("blur");
  expect(panel.setFocusable).toHaveBeenLastCalledWith(false);
  expect(panel.blur).toHaveBeenCalledOnce();
  expect(Panel.last).toBe(panel);
  update(null);
  expect(panel.destroyed).toBe(true);
});

it("accepts one validated submission from the active composer and ignores stale panels and subframes", () => {
  const { panel, update, state, owner } = fixture();
  const note = { _tag: "message", text: "What needs me?" };
  panel.action("ready");
  panel.action(note);
  expect(panel.webContents.send).toHaveBeenLastCalledWith(DIRECTOR_ACTION_CHANNEL, false);
  panel.action("expand");
  panel.action({ _tag: "end" }, {});
  panel.action({ _tag: "message", text: " " });
  panel.action({ _tag: "message", text: "x".repeat(4001) });
  panel.action({ _tag: "approve" });
  panel.action(note);
  expect(panel.webContents.send).toHaveBeenCalledWith(DIRECTOR_ACTION_CHANNEL, true);
  panel.action(note);
  update({ ...state, callId: "replacement" });
  expect(panel.destroyed).toBe(true);
  panel.action({ _tag: "end" });
  expect(owner.send.mock.calls).toEqual([[DIRECTOR_ACTION_CHANNEL, "call", note]]);
  owner.emit("did-navigate");
  expect(Panel.last.destroyed).toBe(true);
  expect(owner.listenerCount("destroyed")).toBe(0);
});

it.each(["destroyed", "render-process-gone"])("removes live controls on owner %s", (event) => {
  const { panel, owner } = fixture();
  panel.action("ready");
  owner.emit(event);
  panel.action({ _tag: "mute", muted: true });
  expect(panel.destroyed).toBe(true);
  expect(owner.send).not.toHaveBeenCalled();
});

it("keeps Windows controls inactive until editing and releases focus on collapse or blur", () => {
  const { panel, owner, state, update } = fixture("win32");
  expect(panel.options).toMatchObject({ focusable: false, skipTaskbar: true, show: false });
  expect(panel.options.type).toBeUndefined();
  expect(panel.setVisibleOnAllWorkspaces).not.toHaveBeenCalled();
  panel.action("expand");
  panel.action("ready");
  panel.action("pass");
  panel.action("capture");
  expect(panel.setIgnoreMouseEvents.mock.calls).toEqual([[true, { forward: true }], [false]]);
  const mute = { _tag: "mute", muted: true };
  panel.action(mute);
  expect(owner.send).toHaveBeenCalledWith(DIRECTOR_ACTION_CHANNEL, "call", mute);
  expect(panel.focus).not.toHaveBeenCalled();
  panel.action("expand");
  update({ ...state, muted: true });
  expect(panel.focus).toHaveBeenCalledOnce();
  panel.action("collapse");
  expect(panel.blur).toHaveBeenCalledOnce();
  panel.action("expand");
  panel.isFocused = () => false;
  panel.emit("blur");
  expect(panel.blur).toHaveBeenCalledOnce();
  expect(panel.setFocusable.mock.calls).toEqual([[true], [false], [true], [false]]);
  panel.action({ _tag: "message", text: "late submit" });
  expect(owner.send).toHaveBeenCalledOnce();
  update(null);
});

it("anchors in Windows work-area DIPs across scaling, position changes and unplugging", () => {
  const secondary = {
    id: 2,
    scaleFactor: 1.5,
    bounds: { y: -300 },
    workArea: { x: -1280, y: -220, width: 1280, height: 720 },
  };
  screen.getDisplayNearestPoint.mockReturnValueOnce(secondary);
  const { panel, state, update } = fixture("win32");
  expect(panel.options).toMatchObject({ x: -749, y: -154, width: 218 });
  panel.action("ready");
  panel.action("expand");
  update({ ...state, awaitingConfirmation: true });
  expect(panel.setBounds).toHaveBeenLastCalledWith({ x: -841, y: -154, width: 402, height: 168 });
  const moved = {
    ...secondary,
    scaleFactor: 2,
    workArea: { ...secondary.workArea, x: 390, width: 960 },
  };
  screen.getAllDisplays.mockReturnValueOnce([primary, moved]);
  screen.emit("display-metrics-changed");
  expect(panel.setBounds).toHaveBeenLastCalledWith({ x: 669, y: -154, width: 402, height: 168 });
  screen.emit("display-removed");
  expect(panel.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 90, width: 390, height: 168 });
  expect(panel.focus).toHaveBeenCalledOnce();
  panel.webContents.emit("render-process-gone");
  expect(screen.eventNames()).toEqual([]);
  expect(panel.destroyed).toBe(true);
});

it("stays open on a fault and makes room for its words", () => {
  const { panel, state, update } = fixture();
  panel.action("ready");
  const problem = { title: "Server Not Reachable", text: "Check that the server is running." };
  const failed = { ...state, phase: "working" as const, problem };
  update(failed);
  expect(Panel.last).toBe(panel);
  expect(panel.destroyed).toBe(false);
  expect(panel.setBounds).toHaveBeenLastCalledWith(
    expect.objectContaining({ width: 310, height: 190 }),
  );
  expect(panel.webContents.send).toHaveBeenLastCalledWith(DIRECTOR_OVERLAY_CHANNEL, failed, false);
  update(state);
  expect(panel.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ width: 218 }));
});

it("ends once and ignores late state and actions from an ended Windows call", () => {
  const { panel, state, update, owner } = fixture("win32");
  panel.action("ready");
  panel.action({ _tag: "end" });
  expect(panel.destroyed).toBe(true);
  update({ ...state, phase: "working" });
  expect(Panel.last).toBe(panel);
  update({ ...state, callId: "next" });
  panel.action({ _tag: "end" });
  expect(owner.send.mock.calls).toEqual([[DIRECTOR_ACTION_CHANNEL, "call", { _tag: "end" }]]);
  expect(Panel.last.destroyed).toBe(false);
  owner.emit("destroyed");
  expect(screen.eventNames()).toEqual([]);
});
