// @effect-diagnostics globalDate:off globalTimers:off -- The banner's minute countdown runs in Electron callbacks outside any Effect fiber.
import {
  editorBannerSession,
  editorBannerUrl,
  readEditorStream,
  readEditorTurn,
} from "./editorMicrophone.ts";
import * as Electron from "electron";

import { bannerBounds, BORDER, controlArea } from "./controlArea.ts";
import type {
  BannerState,
  HostControlUi,
  OwnerCommand,
  TrustNotSaved,
  WhyDespiteTrust,
  WhyNoAlways,
} from "./HostControlController.ts";
import { oneLine } from "./dialogText.ts";

export type LocalDirectorPermission = "accessibility" | "screen-recording" | "microphone";

export interface LocalDirectorPillState {
  readonly kind: "needs_permission" | "waiting" | "error";
  readonly title: string;
  readonly detail: string;
  readonly missing?: ReadonlyArray<LocalDirectorPermission>;
  readonly retryable?: boolean;
}

export type LocalDirectorStatusAction = "open-settings" | "retry" | "dismiss";

const STATUS_WIDTH = 560;
const STATUS_HEIGHT = 64;

export function statusPillBounds(area: Electron.Rectangle, hasBanner = false): Electron.Rectangle {
  const top = bannerBounds(area);
  const maxWidth = Math.max(1, area.width - 16);
  const width = Math.min(STATUS_WIDTH, maxWidth);
  return {
    x: Math.round(area.x + (area.width - width) / 2),
    y: hasBanner ? top.y + top.height + 4 : area.y + 10,
    width,
    height: STATUS_HEIGHT,
  };
}

const ACTION_URL = "codewrench-host-control://";
const STATUS_ACTION_URL = "codewrench-local-status://";
const STOP_SHORTCUT = "CommandOrControl+Shift+Escape";

// Fixed markup; every changing word arrives through render() and textContent.
const BANNER_HTML = `<!doctype html><meta charset="utf-8"><style>
html,body{margin:0;height:100%;background:transparent;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;-webkit-user-select:none;user-select:none;cursor:default}
#bar{box-sizing:border-box;position:absolute;inset:6px;display:flex;align-items:center;gap:10px;padding:0 8px 0 14px;border-radius:12px;background:#b91c1c;color:#fff;box-shadow:0 1px 4px rgba(0,0,0,.28)}
#bar[data-phase=paused],#bar[data-phase=yielding]{background:#92400e}
#badge{display:none;align-items:center;gap:6px;padding:3px 8px;border-radius:999px;background:rgba(255,255,255,.18);font-size:11px;font-weight:700;letter-spacing:.02em;white-space:nowrap}
[data-local=true] #badge{display:inline-flex}
#dot{width:7px;height:7px;border-radius:50%;background:#4ade80;box-shadow:0 0 0 2px rgba(74,222,128,.28)}
[data-local-phase=working] #dot{background:#fbbf24;box-shadow:0 0 0 2px rgba(251,191,36,.3)}
#title{flex:1;min-width:0;font-size:13px;line-height:17px;font-weight:600}
#heading,#detail{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#detail{font-size:12px;line-height:15px;font-weight:500}
#detail:empty{display:none}
#preview{flex:0 1 auto;max-width:190px;font-size:12px;font-weight:500;opacity:.9;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
[data-local=false] #preview,#preview:empty{display:none}
a{flex:none;display:grid;place-items:center;min-width:44px;height:44px;padding:0 10px;position:relative;isolation:isolate;color:#fff;font-size:12px;font-weight:600;text-decoration:none;cursor:pointer}
a::before{content:"";position:absolute;z-index:-1;inset:6px 0;border-radius:7px;background:rgba(0,0,0,.16)}
a:hover::before{background:rgba(0,0,0,.28)}
a:focus-visible{outline:2px solid white;outline-offset:-2px;border-radius:10px}
#stop::before{border:1px solid rgba(255,255,255,.8)}
#pause{color:#991b1b}
#resume{color:#78350f}
#pause::before,#resume::before{background:#fff}
#pause:hover::before,#resume:hover::before{background:#fef3c7}
[data-phase=yielding] #pause{color:#78350f}
[data-local=true] #pause,[data-phase=active] #resume,[data-phase=yielding] #resume,[data-phase=paused] #pause{display:none}
</style><div id="bar" data-phase="active" data-local="false" data-local-phase="listening" role="status"><span id="badge"><span id="dot"></span><span id="phaseLabel">Listening</span></span><span id="title"><span id="heading"></span><span id="detail"></span></span><span id="preview"></span><a id="pause" href="${ACTION_URL}pause">Pause</a><a id="resume" href="${ACTION_URL}resume">Resume</a><a id="stop" href="${ACTION_URL}stop">Stop</a></div>
<script>function render(s){var b=document.getElementById("bar");b.title=s.detail;b.dataset.local=String(s.local);b.dataset.phase=s.phase;b.dataset.localPhase=s.localPhase||"listening";document.getElementById("phaseLabel").textContent=s.localPhase==="working"?"Working":"Listening";document.getElementById("heading").textContent=s.title;document.getElementById("detail").textContent=s.detail;document.getElementById("preview").textContent=s.local&&s.preview?s.preview:""}</script>`;

const STATUS_HTML = `<!doctype html><meta charset="utf-8"><style>
html,body{margin:0;height:100%;background:transparent;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;-webkit-user-select:none;user-select:none;cursor:default}
#pill{box-sizing:border-box;position:absolute;inset:6px;display:flex;align-items:center;gap:10px;padding:0 10px 0 14px;border-radius:16px;background:rgba(24,27,34,.96);color:#f8fafc;border:1px solid rgba(255,255,255,.14);box-shadow:0 10px 28px rgba(0,0,0,.42)}
#dot{flex:none;width:9px;height:9px;border-radius:50%;background:#38bdf8}
[data-kind=needs_permission] #dot{background:#f59e0b;box-shadow:0 0 0 3px rgba(245,158,11,.24)}
[data-kind=waiting] #dot{background:#38bdf8;box-shadow:0 0 0 3px rgba(56,189,248,.22)}
[data-kind=error] #dot{background:#f87171;box-shadow:0 0 0 3px rgba(248,113,113,.24)}
#copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
#title{font-size:12.5px;font-weight:700;line-height:1.2;color:#fff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#detail{font-size:11.5px;line-height:1.25;color:rgba(226,232,240,.86);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#actions{flex:none;display:flex;align-items:center;gap:6px}
a{display:inline-flex;align-items:center;justify-content:center;padding:5px 10px;border-radius:9px;color:#fff;background:rgba(255,255,255,.12);font-size:11.5px;font-weight:600;text-decoration:none;cursor:pointer;white-space:nowrap}
a:hover,a:focus-visible{background:rgba(255,255,255,.24);outline:none}
#openSettings{background:#f59e0b;color:#111827}
#openSettings:hover,#openSettings:focus-visible{background:#fbbf24}
#dismiss{padding:5px 8px;background:transparent;color:rgba(226,232,240,.72)}
#dismiss:hover,#dismiss:focus-visible{background:rgba(255,255,255,.14);color:#fff}
.hidden{display:none}
</style><div id="pill" data-kind="waiting" role="status"><span id="dot"></span><div id="copy"><span id="title"></span><span id="detail"></span></div><div id="actions"><a id="openSettings" class="hidden" href="${STATUS_ACTION_URL}open-settings">Open Settings</a><a id="retry" class="hidden" href="${STATUS_ACTION_URL}retry">Retry</a><a id="dismiss" href="${STATUS_ACTION_URL}dismiss" aria-label="Dismiss">×</a></div></div>
<script>function renderStatus(s){var p=document.getElementById("pill");p.dataset.kind=s.kind;document.getElementById("title").textContent=s.title;document.getElementById("detail").textContent=s.detail;document.getElementById("openSettings").classList.toggle("hidden",!s.hasMissing);document.getElementById("retry").classList.toggle("hidden",!s.retryable)}</script>`;

const BORDER_HTML = `<!doctype html><style>html,body{margin:0;height:100%;background:transparent;overflow:hidden}
#edge{position:absolute;inset:0;box-sizing:border-box;border:${BORDER}px solid #dc2626;border-radius:0}</style><div id="edge"></div>`;

const OVERLAY_WEB_PREFERENCES: Electron.WebPreferences = {
  backgroundThrottling: false,
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
};

/** Shared by the banner, status pill, and border: on top of everything, never in a screenshot or capture. */
function overlayWindow(
  bounds: Electron.Rectangle,
  title: string,
  local = false,
): Electron.BrowserWindow {
  const window = new Electron.BrowserWindow({
    ...bounds,
    acceptFirstMouse: true,
    alwaysOnTop: true,
    backgroundColor: "#00000000",
    focusable: false,
    frame: false,
    // Otherwise macOS can open it as a black Space of its own while the app is full screen.
    fullscreenable: false,
    hasShadow: false,
    resizable: false,
    movable: false,
    show: false,
    skipTaskbar: true,
    title,
    transparent: true,
    webPreferences: local
      ? { ...OVERLAY_WEB_PREFERENCES, session: editorBannerSession(BANNER_HTML) }
      : OVERLAY_WEB_PREFERENCES,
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

/** How much of a step a question shows. */
const SUBJECT_SHOWN = 200;

/** What the owner reads before one action that cannot be taken back. */
const CONFIRM_WORDS = {
  send: { title: "Allow This to Be Sent?", wants: "send something" },
  pay: { title: "Allow This Payment Step?", wants: "press a payment button" },
  delete: { title: "Allow This to Be Deleted?", wants: "delete something" },
  publish: {
    title: "Allow This to Be Published?",
    wants: "publish something",
  },
  unclear: {
    title: "Allow This Button?",
    wants: "press a button that does not say what it does",
  },
  discard: {
    title: "Leave Without Saving?",
    wants: "leave a page with input that may not be saved",
  },
  asked: {
    title: "Allow This Step?",
    wants: "do something it was told to check with you first",
  },
} as const;

const WHY_DESPITE_TRUST: Record<WhyDespiteTrust, string> = {
  background_agent:
    "A background agent or a guest device may be behind this, so CodeWrench is checking with you.",
  stopped:
    "Control may have been stopped in this thread since you last wrote here, so CodeWrench is checking with you.",
  old_server:
    "This server needs an update before trust can work, so CodeWrench is checking with you.",
  terminal: "The agent asked for a terminal, so CodeWrench is checking with you.",
};

const NOT_SAVED: Record<TrustNotSaved, { readonly title: string; readonly detail: string }> = {
  session_runs: {
    title: "Always Allow Was Not Saved",
    detail: "This session still runs. The next request asks you again.",
  },
  request_ended: {
    title: "Always Allow Was Not Saved",
    detail: "The request had already ended, so nothing was started.",
  },
  trust_question: {
    title: "Trust Was Not Saved",
    detail: "Nothing changed. You can try again in Settings > General.",
  },
};

/** How long a notice that needs no answer stays on screen. */
const NOTICE_MS = 10_000;

const WHY_NO_ALWAYS: Record<WhyNoAlways, string> = {
  background_agent:
    "Always Allow covers only work you start yourself, not background agents or guest devices.",
  stopped:
    "Always Allow is not offered here, because control may have been stopped in this thread since you last wrote.",
  declined:
    "Always Allow is not offered here, because you chose Don't Allow in this thread since you last wrote.",
  no_answer:
    "Always Allow and saved trust have to wait: the computer controls have not answered yet. If this stays, restart CodeWrench.",
  old_server: "Always Allow needs an update to this server first.",
  terminal: "Always Allow never covers a terminal.",
  signed_out: "Always Allow is not available: sign in to CodeWrench first.",
  suspended:
    "This computer is trusted already, but that waits until you sign in to CodeWrench again.",
  unavailable:
    "Always Allow is not available: this computer cannot store it safely, or cannot tell which server this is.",
  newer_controls:
    "Always Allow needs the newer computer controls, which this computer does not have yet.",
  macos_14: "Always Allow needs macOS 14 or later.",
};

const minutesLeft = (endsAt: number) => Math.max(1, Math.ceil((endsAt - Date.now()) / 60_000));

const bannerCopy = (state: BannerState, os: "mac" | "windows") => {
  const stop = os === "mac" ? "⌘⇧Esc" : "Ctrl+Shift+Esc";
  if (state.localEditor) return { title: state.requesterLabel + " · Esc to Stop", detail: "" };
  if (state.phase === "paused") {
    return { title: "Control Paused", detail: `Esc to Stop · ${state.requesterLabel}` };
  }
  if (state.phase === "yielding") {
    return {
      title: "Waiting for You",
      detail: `Continues When You Stop · Esc Ends It · ${state.requesterLabel}`,
    };
  }
  return {
    title: `Agent in Control · ${minutesLeft(state.endsAt)} min left`,
    detail: `Esc Stops · ${stop} Blocks 1h · ${state.requesterLabel}`,
  };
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
 * agent is in control, the floating Local Director status pill, the lit tray icon, and the stop
 * shortcut as a backup to the helper's own keyboard watch.
 */
export function createHostControlUi(options: {
  readonly os: "mac" | "windows";
  readonly onCommand: (command: OwnerCommand) => void;
  readonly showPermissionHelp: (missing: ReadonlyArray<LocalDirectorPermission>) => void;
  readonly onLocalStatusAction?: (
    action: LocalDirectorStatusAction,
    state: LocalDirectorPillState | null,
  ) => void;
}): HostControlUi & {
  /**
   * The one-time consent for Trust This Computer. The server's name comes from the web page, so its
   * id is shown too. Resolves true only for a click on the button.
   */
  readonly askTrust: (request: {
    readonly label: string;
    readonly environmentId: string;
    /** For a question the app brings up by itself: closes it unanswered. */
    readonly signal?: AbortSignal;
  }) => Promise<boolean>;
  readonly destroy: () => void;
  readLocalTurn: () => Promise<Float32Array>;
  readLocalStream: () => AsyncIterable<Float32Array>;
  setLocalPreview: (preview: string | null) => void;
  setLocalPhase: (phase: "listening" | "working") => void;
  showLocalStatus: (state: LocalDirectorPillState | null) => void;
} {
  let banner: Electron.BrowserWindow | null = null;
  let border: Electron.BrowserWindow | null = null;
  let statusWindow: Electron.BrowserWindow | null = null;
  let statusReady = false;
  let latestStatus: LocalDirectorPillState | null = null;
  /** Set while the pill holds a notice, which stays over changes of the banner. */
  let notice: ReturnType<typeof setTimeout> | null = null;
  let bannerReady = false;
  let latest: BannerState | null = null;
  let localPreview = "";
  let localPhase: "listening" | "working" = "listening";
  let tray: Electron.Tray | null = null;
  let shortcutHeld = false;
  let tick: ReturnType<typeof setInterval> | null = null;

  let restoreDock: (() => void) | null = null;

  const updateDock = (state: BannerState) => {
    restoreDock?.();
    const dock = options.os === "mac" ? Electron.app.dock : undefined;
    if (!dock || state.phase !== "paused" || state.localEditor) return;
    const previous = dock.getMenu();
    const command = (action: "resume" | "stop") => () => {
      if (latest === state && dock.getMenu() === menu) options.onCommand(action);
    };
    const menu = Electron.Menu.buildFromTemplate([
      { label: "Resume Agent Control", click: command("resume") },
      { label: "Stop Agent Control", click: command("stop") },
    ]);
    dock.setMenu(menu);
    restoreDock = () => {
      if (dock.getMenu() === menu) dock.setMenu(previous ?? Electron.Menu.buildFromTemplate([]));
      restoreDock = null;
    };
  };

  const currentArea = () =>
    controlArea(
      Electron.screen.getDisplayNearestPoint(Electron.screen.getCursorScreenPoint()),
      options.os === "mac",
    );
  const positionBanner = () => {
    if (banner && !banner.isDestroyed()) banner.setBounds(bannerBounds(currentArea()));
  };
  const displayChanged = () => {
    positionBanner();
    if (statusWindow && !statusWindow.isDestroyed())
      statusWindow.setBounds(statusPillBounds(currentArea(), true));
    if (border && !border.isDestroyed())
      border.setBounds(Electron.screen.getPrimaryDisplay().bounds);
  };

  const push = () => {
    if (!banner || banner.isDestroyed() || !bannerReady || !latest) return;
    const payload = {
      local: latest.localEditor === true,
      phase: latest.phase,
      localPhase,
      ...bannerCopy(latest, options.os),
      preview: latest.localEditor === true ? localPreview : "",
    };
    void banner.webContents
      .executeJavaScript(`render(${JSON.stringify(payload)})`)
      .catch(() => undefined);
    if (!banner.isVisible()) banner.showInactive();
    if (border && !border.isDestroyed() && !border.isVisible()) border.showInactive();
  };

  const endNotice = () => {
    if (notice) clearTimeout(notice);
    notice = null;
  };

  const hideLocalStatus = () => {
    endNotice();
    latestStatus = null;
    statusReady = false;
    if (statusWindow && !statusWindow.isDestroyed()) statusWindow.destroy();
    statusWindow = null;
  };

  const pushStatus = () => {
    if (!statusWindow || statusWindow.isDestroyed() || !statusReady || !latestStatus) return;
    const payload = {
      kind: latestStatus.kind,
      title: latestStatus.title,
      detail: latestStatus.detail,
      hasMissing: Boolean(latestStatus.missing && latestStatus.missing.length > 0),
      retryable: latestStatus.retryable === true,
    };
    void statusWindow.webContents
      .executeJavaScript(`renderStatus(${JSON.stringify(payload)})`)
      .catch(() => undefined);
    if (!statusWindow.isVisible()) statusWindow.showInactive();
  };

  const showLocalStatus = (state: LocalDirectorPillState | null) => {
    if (!state) {
      hideLocalStatus();
      return;
    }
    endNotice();
    latestStatus = state;
    if (!statusWindow || statusWindow.isDestroyed()) {
      statusReady = false;
      const area = currentArea();
      statusWindow = overlayWindow(statusPillBounds(area, latest !== null), "CodeWrench status");
      statusWindow.webContents.on("will-navigate", (event, url) => {
        event.preventDefault();
        const action = url.startsWith(STATUS_ACTION_URL) ? url.slice(STATUS_ACTION_URL.length) : "";
        if (action === "dismiss") {
          const snapshot = latestStatus;
          hideLocalStatus();
          options.onLocalStatusAction?.("dismiss", snapshot);
        } else if (action === "open-settings" || action === "retry") {
          options.onLocalStatusAction?.(action, latestStatus);
        }
      });
      statusWindow.webContents.once("did-finish-load", () => {
        statusReady = true;
        pushStatus();
      });
      void statusWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(STATUS_HTML)}`);
    } else {
      pushStatus();
    }
  };

  const createWindows = () => {
    Electron.screen.on("display-removed", displayChanged);
    Electron.screen.on("display-metrics-changed", displayChanged);
    banner = overlayWindow(bannerBounds(currentArea()), "CodeWrench control", latest?.localEditor);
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
    void banner.loadURL(
      latest?.localEditor
        ? editorBannerUrl
        : `data:text/html;charset=utf-8,${encodeURIComponent(BANNER_HTML)}`,
    );

    border = overlayWindow(Electron.screen.getPrimaryDisplay().bounds, "CodeWrench control border");
    // The border is only paint: every click goes to the app beneath it.
    border.setIgnoreMouseEvents(true);
    void border.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(BORDER_HTML)}`);
    border.webContents.once("did-finish-load", () => push());
  };

  const showTray = (state: BannerState) => {
    if (!tray || tray.isDestroyed()) {
      tray = new Electron.Tray(trayIcon());
    }
    if (options.os === "mac")
      tray.setTitle(
        state.phase === "paused"
          ? " Paused"
          : state.phase === "yielding"
            ? " Waiting for You"
            : " Agent in Control",
      );
    const { title, detail } = bannerCopy(state, options.os);
    tray.setToolTip(detail ? title + " · " + detail : title);
    tray.setContextMenu(
      Electron.Menu.buildFromTemplate([
        {
          label:
            state.phase === "paused"
              ? `Control Paused · ${state.requesterLabel}`
              : state.phase === "yielding"
                ? `Waiting for You · ${state.requesterLabel}`
                : `${state.requesterLabel} is controlling this computer`,
          enabled: false,
        },
        { type: "separator" },
        state.phase === "paused"
          ? { label: "Resume", click: () => options.onCommand("resume") }
          : {
              label: "Pause",
              visible: !state.localEditor,
              click: () => options.onCommand("pause"),
            },
        { label: "Stop (Esc)", click: () => options.onCommand("stop") },
        { label: "Stop and Block for 1 Hour", click: () => options.onCommand("kill") },
      ]),
    );
  };

  const hideBanner = () => {
    latest = null;
    restoreDock?.();
    Electron.screen.off("display-removed", displayChanged);
    Electron.screen.off("display-metrics-changed", displayChanged);
    localPreview = "";
    localPhase = "listening";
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
    readLocalTurn: async () => {
      const active = banner;
      if (!active || !latest?.localEditor) throw Error("Session ended");
      if (!bannerReady)
        await new Promise<void>((resolve, reject) => {
          active.webContents.once("did-finish-load", () => resolve());
          active.once("closed", () => reject(Error("Session ended")));
        });
      if (banner !== active || !latest?.localEditor) throw Error("Session ended");
      return readEditorTurn(active);
    },
    readLocalStream: async function* () {
      const active = banner;
      if (!active || !latest?.localEditor) throw Error("Session ended");
      if (!bannerReady)
        await new Promise<void>((resolve, reject) => {
          active.webContents.once("did-finish-load", () => resolve());
          active.once("closed", () => reject(Error("Session ended")));
        });
      if (banner !== active || !latest?.localEditor) throw Error("Session ended");
      yield* readEditorStream(active);
    },
    setLocalPreview: (preview) => {
      const next = preview ? preview.replace(/\s+/gu, " ").trim().slice(0, 80) : "";
      if (next === localPreview) return;
      localPreview = next;
      if (latest?.localEditor) push();
    },
    setLocalPhase: (phase) => {
      if (phase === localPhase) return;
      localPhase = phase;
      if (latest?.localEditor) push();
    },
    showLocalStatus,
    askApproval: async (request) => {
      const what = request.os === "mac" ? "Mac" : "PC";
      const stop = request.os === "mac" ? "⌘⇧Esc" : "Ctrl+Shift+Esc";
      // Next to Always Allow the agent gets less room, so its text cannot push ours out of sight.
      const purpose = oneLine(request.purpose, request.always ? 200 : 500);
      const detail = [
        ...(request.whyDespiteTrust ? [WHY_DESPITE_TRUST[request.whyDespiteTrust], ""] : []),
        // Agent text stays on one line in quotes, so it cannot pose as a line of this dialog.
        `Purpose, as the agent wrote it: “${purpose}”`,
        `Apps: ${request.apps.map((app) => oneLine(app, 80)).join(", ")}`,
        ...(request.refusedApps.length > 0
          ? [
              `Never allowed, left out: ${request.refusedApps.map((app) => oneLine(app, 80)).join(", ")}`,
            ]
          : []),
        "",
        "It sees only these apps' windows. Mail, messages, password managers, banking and system settings are always blocked.",
        `It waits while you use the mouse or keyboard. Esc stops it; ${stop} also blocks control for an hour.`,
        ...(request.always
          ? [
              "",
              `Always Allow: no more asking on this ${what} for work you start yourself on “${oneLine(request.always.label, 80)}” (${request.always.environmentId}). Only for a server you run or fully trust.`,
              "Scheduled tasks, background agents, terminals, Send, Pay, Delete and Publish still ask. Turn it off in Settings > General.",
            ]
          : request.whyNoAlways
            ? ["", WHY_NO_ALWAYS[request.whyNoAlways]]
            : []),
      ].join("\n");
      if (options.os === "mac") Electron.app.focus({ steal: true });
      const result = await Electron.dialog.showMessageBox({
        type: "warning",
        title: `Let an agent control this ${what}?`,
        message: `“${oneLine(request.requesterLabel, 80)}” wants to control this ${what} for ${request.minutes} minute${request.minutes === 1 ? "" : "s"}.`,
        detail,
        buttons: [
          "Don't Allow",
          `Allow for ${request.minutes} Minute${request.minutes === 1 ? "" : "s"}`,
          ...(request.always ? ["Always Allow"] : []),
        ],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        ...(request.offerTerminals
          ? { checkboxLabel: "Also allow the terminal it asked for", checkboxChecked: false }
          : {}),
        signal: request.signal,
      });
      const always = request.always !== null && result.response === 2;
      return {
        allowed: result.response === 1 || always,
        always,
        allowTerminals: request.offerTerminals && result.checkboxChecked,
      };
    },
    askConfirm: async (request) => {
      const what = request.os === "mac" ? "Mac" : "PC";
      const words = CONFIRM_WORDS[request.kind];
      // What is on screen can hold anything, so it is one short line and always in quotes.
      const line = oneLine;
      const subject = line(request.subject, SUBJECT_SHOWN);
      const length = Array.from(line(request.subject, Infinity)).length;
      if (options.os === "mac") Electron.app.focus({ steal: true });
      const { response } = await Electron.dialog.showMessageBox({
        type: "warning",
        title: words.title,
        message: `${line(request.requesterLabel, 80)} wants to ${words.wants} on this ${what}.`,
        detail: [
          `${request.kind === "asked" ? "Step" : request.app ? "Item" : "File"}: ${subject ? `“${subject}”` : "it has no name"}`,
          ...(length > SUBJECT_SHOWN
            ? [
                `Only the first ${SUBJECT_SHOWN} of ${length.toLocaleString("en-US")} characters are shown.`,
              ]
            : []),
          ...(request.app ? [`App: ${line(request.app, 80)}`] : []),
          ...(request.page ? [`Where: “${line(request.page, 200)}”`] : []),
          "",
          "This happens once, only if you allow it. If you do nothing, it is refused.",
        ].join("\n"),
        buttons: ["Don't Allow", "Allow Once"],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        signal: request.signal,
      });
      return response === 1;
    },
    askTrust: async (request) => {
      const what = options.os === "mac" ? "Mac" : "PC";
      const stop = options.os === "mac" ? "⌘⇧Esc" : "Ctrl+Shift+Esc";
      // A Mac can close a question by itself only when it belongs to a window. Without one it also
      // holds up the whole app until the owner answers.
      const parent = request.signal ? Electron.BrowserWindow.getFocusedWindow() : null;
      if (options.os === "mac" && !parent) Electron.app.focus({ steal: true });
      const question: Electron.MessageBoxOptions = {
        type: "warning",
        title: "Trust This Computer?",
        message: `Let agents control this ${what} without asking each time, for work you start yourself?`,
        detail: [
          `Server: ${request.label} (${request.environmentId})`,
          "",
          "It covers requests that server says you started with your own message. Only trust a server you run or fully trust. Scheduled tasks, background agents and terminals still ask every time.",
          "",
          "It still asks before Send, Pay, Delete or Publish.",
          "",
          "Mail, messages, password managers, banking, payment pages and system settings stay blocked.",
          "",
          `The banner shows whenever an agent is in control. It waits while you use the mouse or keyboard. Press Esc to stop. ${stop} stops it and blocks control for an hour.`,
          "",
          `It stays on through restarts and updates, for your account on this ${what} only. Turn it off in Settings > General, or by signing out.`,
        ].join("\n"),
        buttons: ["Not Now", "Trust This Computer"],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        ...(request.signal ? { signal: request.signal } : {}),
      };
      const result = await (parent
        ? Electron.dialog.showMessageBox(parent, question)
        : Electron.dialog.showMessageBox(question));
      return result.response === 1;
    },
    showBanner: (state) => {
      if (!notice) hideLocalStatus();
      if (!state.localEditor) {
        localPreview = "";
        localPhase = "listening";
      }
      latest = state;
      if (!banner || banner.isDestroyed()) {
        bannerReady = false;
        createWindows();
      } else if (state.phase === "paused") {
        positionBanner();
      }
      updateDock(state);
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
    showTrustNotSaved: (what) => {
      showLocalStatus({ kind: "error", ...NOT_SAVED[what] });
      notice = setTimeout(hideLocalStatus, NOTICE_MS);
    },
    showPermissionHelp: options.showPermissionHelp,
    destroy: () => {
      hideLocalStatus();
      hideBanner();
    },
  };
}
