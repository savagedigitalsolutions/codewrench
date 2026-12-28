import { DirectorCallAction, type DesktopDirectorOverlayState } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Electron from "electron";
import { DIRECTOR_ACTION_CHANNEL, DIRECTOR_OVERLAY_CHANNEL } from "../ipc/channels.ts";
import { bannerBounds, controlArea } from "../hostControl/controlArea.ts";
import { directorOverlayHtml } from "./directorOverlayPage.ts";

const isCallAction = Schema.is(DirectorCallAction);

function bounds(
  display: Electron.Display,
  mac: boolean,
  editing: boolean,
  { awaitingConfirmation, problem }: DesktopDirectorOverlayState,
) {
  const area = display.workArea;
  const banner = bannerBounds(controlArea(display, mac));
  const width = Math.min(
    area.width,
    editing ? 402 : problem ? 310 : awaitingConfirmation ? 258 : 218,
  );
  const height = Math.min(area.height, problem ? 190 : awaitingConfirmation ? 168 : 128);
  return {
    x: Math.round(area.x + (area.width - width) / 2),
    // Leave the independent control banner clickable, including while paused.
    y: Math.min(area.y + area.height - height, banner.y + banner.height + 4),
    width,
    height,
  };
}

/** A fresh, isolated panel per connected Director call. Its draft stays in that panel. */
export class DirectorOverlay {
  // A final meter update can arrive before the owner processes End.
  private readonly ended = new WeakMap<Electron.WebContents, string>();
  private current: {
    owner: Electron.WebContents;
    callId: string;
    render: (next: DesktopDirectorOverlayState) => void;
    close: () => void;
  } | null = null;

  update(
    owner: Electron.WebContents,
    preload: string,
    state: DesktopDirectorOverlayState | null,
    platform: "darwin" | "win32",
  ) {
    if (state === null) {
      if (this.current?.owner === owner) this.current.close();
      return;
    }
    if (this.ended.get(owner) === state.callId) return;
    if (this.current?.owner === owner && this.current.callId === state.callId) {
      this.current.render(state);
      return;
    }
    this.current?.close();
    const mac = platform === "darwin";
    // Cursor, work area and BrowserWindow bounds are all in device-independent pixels.
    const cursorDisplay = () =>
      Electron.screen.getDisplayNearestPoint(Electron.screen.getCursorScreenPoint());
    let display = cursorDisplay();
    let latest = state;
    let editing = false;
    let ready = false;
    const panel = new Electron.BrowserWindow({
      ...bounds(display, mac, false, state),
      title: "Director Call",
      ...(mac ? { type: "panel", acceptFirstMouse: true } : {}),
      show: false,
      focusable: false,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      resizable: false,
      // Electron windows may go full screen unless told not to. Shown while the app is full screen,
      // macOS gives this one a Space of its own, and a transparent window there is a black screen.
      fullscreenable: false,
      hasShadow: false,
      skipTaskbar: true,
      webPreferences: { preload, sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    panel.setContentProtection(true);
    if (mac) {
      panel.setAlwaysOnTop(true, "floating");
      panel.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
    } else {
      panel.setAlwaysOnTop(true);
    }
    const contents = panel.webContents;
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-navigate", (event) => event.preventDefault());
    const close = () => {
      if (this.current?.close !== close) return;
      this.current = null;
      if (!mac) {
        Electron.screen.removeListener("display-metrics-changed", reposition);
        Electron.screen.removeListener("display-removed", reposition);
        Electron.screen.removeListener("display-added", reposition);
      }
      owner.removeListener("destroyed", close);
      owner.removeListener("did-navigate", close);
      owner.removeListener("render-process-gone", close);
      if (!panel.isDestroyed()) panel.destroy();
    };
    const layout = () => {
      const rect = bounds(display, mac, editing, latest);
      const previous = panel.getBounds();
      if (
        (!mac && (previous.x !== rect.x || previous.y !== rect.y)) ||
        previous.width !== rect.width ||
        previous.height !== rect.height
      )
        panel.setBounds(rect);
    };
    const reposition = () => {
      if (panel.isDestroyed()) return;
      display =
        Electron.screen.getAllDisplays().find((candidate) => candidate.id === display.id) ??
        cursorDisplay();
      layout();
    };
    const render = (next: DesktopDirectorOverlayState) => {
      latest = next;
      if (!ready || panel.isDestroyed()) return;
      layout();
      contents.send(DIRECTOR_OVERLAY_CHANNEL, next, editing);
      if (!panel.isVisible()) panel.showInactive();
    };
    const edit = (enabled: boolean) => {
      if (!ready || editing === enabled || panel.isDestroyed() || this.current?.close !== close)
        return;
      editing = enabled;
      if (!enabled && panel.isFocused()) panel.blur();
      panel.setFocusable(enabled);
      render(latest);
      if (enabled) panel.focus();
    };
    this.current = { owner, callId: state.callId, render, close };
    if (!mac) {
      Electron.screen.on("display-metrics-changed", reposition);
      Electron.screen.on("display-removed", reposition);
      Electron.screen.on("display-added", reposition);
    }
    owner.once("destroyed", close);
    owner.once("did-navigate", close);
    owner.once("render-process-gone", close);
    panel.once("closed", close);
    contents.once("render-process-gone", close);
    panel.on("blur", () => edit(false));
    contents.ipc.on(DIRECTOR_ACTION_CHANNEL, (event, action: unknown) => {
      if (
        this.current?.close !== close ||
        owner.isDestroyed() ||
        event.senderFrame !== contents.mainFrame
      )
        return;
      if (action === "ready") {
        ready = true;
        render(latest);
      } else if (!ready) {
        return;
      } else if (action === "expand" || action === "collapse") {
        edit(action === "expand");
      } else if (action === "pass" || action === "capture") {
        if (action === "pass") panel.setIgnoreMouseEvents(true, { forward: true });
        else panel.setIgnoreMouseEvents(false);
      } else if (isCallAction(action)) {
        if (action._tag === "message") {
          // A blur can reach us before Submit. Leave the local draft intact in that case.
          if (editing) owner.send(DIRECTOR_ACTION_CHANNEL, state.callId, action);
          contents.send(DIRECTOR_ACTION_CHANNEL, editing);
          edit(false);
        } else {
          owner.send(DIRECTOR_ACTION_CHANNEL, state.callId, action);
          if (action._tag === "end") {
            this.ended.set(owner, state.callId);
            close();
          }
        }
      }
    });
    void panel
      .loadURL("data:text/html;charset=utf-8," + encodeURIComponent(directorOverlayHtml))
      .catch(close);
  }
}
