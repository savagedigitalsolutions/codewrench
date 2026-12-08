// @effect-diagnostics globalDate:off globalTimers:off -- The banner's minute countdown runs in Electron callbacks outside any Effect fiber.
import * as Electron from "electron";

import type { BannerState, HostControlUi, OwnerCommand } from "./HostControlController.ts";

const BANNER_WIDTH = 520;
const BANNER_HEIGHT = 56;
const BORDER = 4;
const ACTION_URL = "codewrench-host-control://";
const STOP_SHORTCUT = "CommandOrControl+Shift+Escape";

// Fixed markup; every changing word arrives through render() and textContent.
const BANNER_HTML = `<!doctype html><meta charset="utf-8"><style>
html,body{margin:0;height:100%;background:transparent;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;-webkit-user-select:none;user-select:none;cursor:default}
#bar{box-sizing:border-box;position:absolute;inset:6px;display:flex;align-items:center;gap:10px;padding:0 8px 0 14px;border-radius:12px;background:#b91c1c;color:#fff;box-shadow:0 6px 24px rgba(0,0,0,.35)}
[data-phase=paused] #bar{background:#92400e}
#title{flex:1;min-width:0;font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
a{flex:none;padding:5px 10px;border-radius:8px;color:#fff;background:rgba(255,255,255,.18);font-size:12px;font-weight:600;text-decoration:none;cursor:pointer}
a:hover,a:focus-visible{background:rgba(255,255,255,.32);outline:none}
[data-phase=active] #resume,[data-phase=paused] #pause{display:none}
</style><div id="bar" data-phase="active" role="status"><span id="title"></span><a id="pause" href="${ACTION_URL}pause">Pause</a><a id="resume" href="${ACTION_URL}resume">Resume</a><a id="stop" href="${ACTION_URL}stop">Stop</a></div>
<script>function render(s){document.getElementById("bar").dataset.phase=s.phase;document.getElementById("title").textContent=s.title}</script>`;

const BORDER_HTML = `<!doctype html><style>html,body{margin:0;height:100%;background:transparent;overflow:hidden}
#edge{position:absolute;inset:0;box-sizing:border-box;border:${BORDER}px solid #dc2626;border-radius:0}</style><div id="edge"></div>`;

const OVERLAY_WEB_PREFERENCES: Electron.WebPreferences = {
  backgroundThrottling: false,
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
};

/** Shared by the banner and the border: on top of everything, never in a screenshot or capture. */
function overlayWindow(bounds: Electron.Rectangle, title: string): Electron.BrowserWindow {
  const window = new Electron.BrowserWindow({
    ...bounds,
    alwaysOnTop: true,
    backgroundColor: "#00000000",
    focusable: false,
    frame: false,
    hasShadow: false,
    resizable: false,
    movable: false,
    show: false,
    skipTaskbar: true,
    title,
    transparent: true,
    webPreferences: OVERLAY_WEB_PREFERENCES,
  });
  // Kept out of every capture, the agent's screenshots included, so it cannot read or fake it.
  window.setContentProtection(true);
  window.setAlwaysOnTop(true, "screen-saver");
  window.setVisibleOnAllWorkspaces(true, {
    visibleOnFullScreen: true,
    skipTransformProcessType: true,
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  return window;
}

const minutesLeft = (endsAt: number) => Math.max(1, Math.ceil((endsAt - Date.now()) / 60_000));

const bannerTitle = (state: BannerState, os: "mac" | "windows") => {
  const stop = os === "mac" ? "⌘⇧Esc" : "Ctrl+Shift+Esc";
  if (state.phase === "paused") {
    return state.pausedBecause === "owner_input"
      ? `Paused: you took over from ${state.requesterLabel}. Esc ends it.`
      : `Paused: ${state.requesterLabel} is waiting. Esc ends it.`;
  }
  return `CodeWrench is controlling: Esc to stop · ${state.requesterLabel} · ${minutesLeft(state.endsAt)} min left · ${stop} blocks for 1 hour`;
};

/** A 16-px red dot for the menu bar or tray while an agent is in control. */
function trayIcon(): Electron.NativeImage {
  const size = 16;
  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const inside = Math.hypot(x - 7.5, y - 7.5) <= 6;
      const offset = (y * size + x) * 4;
      // BGRA.
      pixels[offset] = 0x26;
      pixels[offset + 1] = 0x26;
      pixels[offset + 2] = 0xdc;
      pixels[offset + 3] = inside ? 0xff : 0;
    }
  }
  return Electron.nativeImage.createFromBitmap(pixels, { width: size, height: size });
}

/**
 * The Electron half of host control: the native approval dialog, the banner and border while an
 * agent is in control, the lit tray icon, and the stop shortcut as a backup to the helper's own
 * keyboard watch. `onCommand` gets what the owner chose from any of them.
 */
export function createHostControlUi(options: {
  readonly os: "mac" | "windows";
  readonly onCommand: (command: OwnerCommand) => void;
  readonly showPermissionHelp: (
    missing: ReadonlyArray<"accessibility" | "screen-recording">,
  ) => void;
}): HostControlUi & { readonly destroy: () => void } {
  let banner: Electron.BrowserWindow | null = null;
  let border: Electron.BrowserWindow | null = null;
  let bannerReady = false;
  let latest: BannerState | null = null;
  let tray: Electron.Tray | null = null;
  let shortcutHeld = false;
  let tick: ReturnType<typeof setInterval> | null = null;

  const push = () => {
    if (!banner || banner.isDestroyed() || !bannerReady || !latest) return;
    const payload = { phase: latest.phase, title: bannerTitle(latest, options.os) };
    void banner.webContents
      .executeJavaScript(`render(${JSON.stringify(payload)})`)
      .catch(() => undefined);
    if (!banner.isVisible()) banner.showInactive();
    if (border && !border.isDestroyed() && !border.isVisible()) border.showInactive();
  };

  const createWindows = () => {
    const display = Electron.screen.getPrimaryDisplay();
    const area = display.bounds;
    banner = overlayWindow(
      {
        x: Math.round(area.x + (area.width - BANNER_WIDTH) / 2),
        y: area.y + BORDER + 2,
        width: BANNER_WIDTH,
        height: BANNER_HEIGHT,
      },
      "CodeWrench control",
    );
    banner.webContents.on("will-navigate", (event, url) => {
      event.preventDefault();
      const command = url.startsWith(ACTION_URL) ? url.slice(ACTION_URL.length) : "";
      if (command === "stop" || command === "pause" || command === "resume")
        options.onCommand(command);
    });
    banner.webContents.once("did-finish-load", () => {
      bannerReady = true;
      push();
    });
    void banner.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(BANNER_HTML)}`);

    border = overlayWindow(area, "CodeWrench control border");
    // The border is only paint: every click goes to the app beneath it.
    border.setIgnoreMouseEvents(true);
    void border.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(BORDER_HTML)}`);
    border.webContents.once("did-finish-load", () => push());
  };

  const showTray = (state: BannerState) => {
    if (!tray || tray.isDestroyed()) {
      tray = new Electron.Tray(trayIcon());
      if (options.os === "mac") tray.setTitle(" Agent in control");
    }
    tray.setToolTip(bannerTitle(state, options.os));
    tray.setContextMenu(
      Electron.Menu.buildFromTemplate([
        { label: `${state.requesterLabel} is controlling this computer`, enabled: false },
        { type: "separator" },
        state.phase === "active"
          ? { label: "Pause", click: () => options.onCommand("pause") }
          : { label: "Resume", click: () => options.onCommand("resume") },
        { label: "Stop (Esc)", click: () => options.onCommand("stop") },
        { label: "Stop and block for 1 hour", click: () => options.onCommand("kill") },
      ]),
    );
  };

  const hideBanner = () => {
    latest = null;
    bannerReady = false;
    if (tick) clearInterval(tick);
    tick = null;
    for (const window of [banner, border]) if (window && !window.isDestroyed()) window.destroy();
    banner = null;
    border = null;
    if (tray && !tray.isDestroyed()) tray.destroy();
    tray = null;
    if (shortcutHeld) Electron.globalShortcut.unregister(STOP_SHORTCUT);
    shortcutHeld = false;
  };

  return {
    askApproval: async (request) => {
      const what = request.os === "mac" ? "Mac" : "PC";
      const stop = request.os === "mac" ? "⌘⇧Esc" : "Ctrl+Shift+Esc";
      const detail = [
        `Purpose, as the agent wrote it: ${request.purpose}`,
        "",
        `Apps it may use: ${request.apps.join(", ")}`,
        ...(request.refusedApps.length > 0
          ? [`Never allowed, left out: ${request.refusedApps.join(", ")}`]
          : []),
        "",
        "It sees only these apps' windows. Mail, messages, password managers, banking and system settings are always blocked.",
        `Move the mouse or press a key to pause it. Press Esc to stop. ${stop} stops it and blocks control for an hour.`,
      ].join("\n");
      if (options.os === "mac") Electron.app.focus({ steal: true });
      const result = await Electron.dialog.showMessageBox({
        type: "warning",
        title: `Let an agent control this ${what}?`,
        message: `${request.requesterLabel} wants to control this ${what} for ${request.minutes} minutes.`,
        detail,
        buttons: ["Don't Allow", `Allow for ${request.minutes} minutes`],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        ...(request.offerTerminals
          ? { checkboxLabel: "Also allow the terminal it asked for", checkboxChecked: false }
          : {}),
        signal: request.signal,
      });
      return {
        allowed: result.response === 1,
        allowTerminals: request.offerTerminals && result.checkboxChecked,
      };
    },
    showBanner: (state) => {
      latest = state;
      if (!banner || banner.isDestroyed()) {
        bannerReady = false;
        createWindows();
      }
      if (!shortcutHeld) {
        shortcutHeld = Electron.globalShortcut.register(STOP_SHORTCUT, () =>
          options.onCommand("kill"),
        );
      }
      // The minutes left move once a minute; nothing repaints in between.
      tick ??= setInterval(() => {
        push();
        if (latest) showTray(latest);
      }, 60_000);
      showTray(state);
      push();
    },
    hideBanner,
    showPermissionHelp: options.showPermissionHelp,
    destroy: hideBanner,
  };
}
