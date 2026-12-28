import * as NodeEvents from "node:events";
import { describe, it, expect, vi } from "vite-plus/test";
import type { ApprovalRequest } from "./HostControlController.ts";
import { createHostControlUi } from "./HostControlUi.ts";

const primary = {
  bounds: { x: 0, y: 0, width: 1440, height: 900 },
  workArea: { x: 0, y: 38, width: 1440, height: 800 },
};
const secondary = {
  bounds: { x: -1440, y: -100, width: 1440, height: 900 },
  workArea: { x: -1440, y: -76, width: 1440, height: 816 },
};
const screen = Object.assign(new NodeEvents.EventEmitter(), {
  getPrimaryDisplay: () => primary,
  getCursorScreenPoint: () => ({ x: -500, y: 0 }),
  getDisplayNearestPoint: vi.fn(() => secondary),
});
type Item = { label: string; click?: () => void };
const original: Item[] = [{ label: "Original" }];
let menu = original;
const windows: Panel[] = [];
class Panel {
  static getFocusedWindow = () => focusedWindow();
  webContents = Object.assign(new NodeEvents.EventEmitter(), {
    setWindowOpenHandler: vi.fn(),
    executeJavaScript: vi.fn(async () => {}),
  });
  readonly options: Electron.BrowserWindowConstructorOptions;
  constructor(options: Electron.BrowserWindowConstructorOptions) {
    this.options = options;
    windows.push(this);
  }
  setContentProtection = vi.fn();
  setAlwaysOnTop = vi.fn();
  setVisibleOnAllWorkspaces = vi.fn();
  setIgnoreMouseEvents = vi.fn();
  setBounds = (rect: Electron.Rectangle) => Object.assign(this.options, rect);
  isDestroyed = () => false;
  isVisible = () => false;
  showInactive = vi.fn();
  destroy = vi.fn();
  loadURL = vi.fn(async () => {});
}
const showMessageBox = vi.fn(async (_options: Electron.MessageBoxOptions) => ({ response: 0 }));
/** The question that belongs to a window gets the window first. */
const showInWindow = vi.fn(async (_window: object, _options: Electron.MessageBoxOptions) => ({
  response: 1,
}));
const focusedWindow = vi.fn((): object | null => null);
let trayMenu: Array<Item & { visible?: boolean }> = [];
vi.mock("electron", () => ({
  dialog: {
    showMessageBox: (
      ...args: [Electron.MessageBoxOptions] | [object, Electron.MessageBoxOptions]
    ) => (args.length === 1 ? showMessageBox(args[0]) : showInWindow(args[0], args[1])),
  },
  get BrowserWindow() {
    return Panel;
  },
  get screen() {
    return screen;
  },
  app: {
    focus: vi.fn(),
    dock: {
      getMenu: () => menu,
      setMenu: (next: Item[]) => {
        menu = next;
      },
    },
  },
  Menu: { buildFromTemplate: (items: Item[]) => items },
  globalShortcut: { register: () => true, unregister: vi.fn() },
  nativeImage: { createFromBitmap: vi.fn() },
  Tray: class {
    isDestroyed = () => false;
    setContextMenu = (items: Item[]) => {
      trayMenu = items;
    };
    setTitle = vi.fn();
    setToolTip = vi.fn();
    destroy = vi.fn();
  },
}));

function fixture(os: "mac" | "windows" = "mac") {
  windows.length = 0;
  screen.getDisplayNearestPoint.mockReturnValue(primary);
  const onCommand = vi.fn();
  const ui = createHostControlUi({ os, onCommand, showPermissionHelp: vi.fn() });
  const active = { phase: "active", requesterLabel: "Director", endsAt: 100000 } as const;
  const paused = { ...active, phase: "paused", pausedBecause: "owner_input" } as const;
  const yielding = { ...active, phase: "yielding" } as const;
  return { ui, onCommand, active, paused, yielding };
}

it("puts Resume on the owner's display even for a pause before the first paint and on unplug", () => {
  const { ui, active, paused } = fixture();
  try {
    ui.showBanner(active);
    screen.getDisplayNearestPoint.mockReturnValue(secondary);
    ui.showBanner(paused);
    const [banner, border] = windows;
    expect(banner?.options.x).toBe(-980);
    expect(banner?.options.y).toBeGreaterThanOrEqual(secondary.workArea.y);
    expect(banner?.options.focusable).toBe(false);
    expect(banner?.options.acceptFirstMouse).toBe(true);
    expect(border?.options).toMatchObject(primary.bounds);
    for (const window of windows) expect(window.options.fullscreenable).toBe(false);
    banner?.webContents.emit("did-finish-load");
    expect(banner?.webContents.executeJavaScript).toHaveBeenLastCalledWith(
      expect.stringContaining('"phase":"paused"'),
    );
    expect(banner?.showInactive).toHaveBeenCalled();
    screen.getDisplayNearestPoint.mockReturnValue(primary);
    screen.emit("display-removed");
    expect(banner?.options.x).toBe(460);
    expect(banner?.options.y).toBeGreaterThanOrEqual(primary.workArea.y);
  } finally {
    ui.destroy();
  }
  expect(screen.eventNames()).toEqual([]);
});

it("offers a Mac Dock fallback only while paused and rejects stale Resume commands", () => {
  const { ui, onCommand, active, paused } = fixture();
  try {
    ui.showBanner(active);
    expect(menu).toBe(original);
    ui.showBanner(paused);
    const resume = menu.find((i) => i.label.startsWith("Resume"))?.click;
    expect(resume).toBeDefined();
    resume?.();
    expect(onCommand).toHaveBeenCalledWith("resume");
    ui.showBanner(active);
    expect(menu).toBe(original);
    ui.showBanner(paused);
    resume?.();
    expect(onCommand).toHaveBeenCalledTimes(1);
  } finally {
    ui.destroy();
  }
  expect(menu).toBe(original);
});

it("keeps the taskbar clear on Windows without installing a Dock menu", () => {
  const { ui, paused } = fixture("windows");
  try {
    ui.showBanner(paused);
    expect(menu).toBe(original);
    expect(windows[0]?.options.y).toBeGreaterThanOrEqual(primary.workArea.y);
  } finally {
    ui.destroy();
  }
});

it("keeps a local shortcut warning from covering Resume on a paused remote session", () => {
  const { ui, paused } = fixture();
  try {
    ui.showBanner(paused);
    ui.showLocalStatus({
      kind: "error",
      title: "Session Already Active",
      detail: "Stop the current control session.",
    });
    const [banner, , warning] = windows;
    expect(warning?.options.y).toBeGreaterThan(
      (banner?.options.y ?? 0) + (banner?.options.height ?? 0),
    );
  } finally {
    ui.destroy();
  }
});

it.each(["mac", "windows"] as const)(
  "keeps the banner up on %s while it waits for the owner, with Pause and Stop but no Resume",
  (os) => {
    const { ui, onCommand, active, yielding } = fixture(os);
    try {
      ui.showBanner(active);
      const [banner] = windows;
      banner?.webContents.emit("did-finish-load");
      ui.showBanner(yielding);
      expect(windows).toHaveLength(2);
      const shown = JSON.stringify(banner?.webContents.executeJavaScript.mock.calls.at(-1));
      expect(shown).toContain("Waiting for You");
      expect(shown).toContain("Continues When You Stop");
      expect(trayMenu.some((item) => item.label === "Resume")).toBe(false);
      trayMenu.find((item) => item.label === "Pause")?.click?.();
      trayMenu.find((item) => item.label?.startsWith("Stop (Esc)"))?.click?.();
      expect(onCommand.mock.calls).toEqual([["pause"], ["stop"]]);
    } finally {
      ui.destroy();
    }
  },
);

it.each(["mac", "windows"] as const)(
  "takes only a click on the button as trust on %s, and names the server's id",
  async (os) => {
    const { ui } = fixture(os);
    const server = { label: "Home", environmentId: "environment-1" };
    expect(await ui.askTrust(server)).toBe(false);
    const options = showMessageBox.mock.lastCall![0];
    // Return, Escape and closing the window all mean no.
    expect(options).toMatchObject({ defaultId: 0, cancelId: 0 });
    expect(options.buttons?.[0]).toBe("Not Now");
    expect(options.detail).toContain("Home (environment-1)");
    expect(options.detail).toContain("Scheduled tasks, background agents and terminals still ask");
    expect(options.detail).toContain("It still asks before Send, Pay, Delete or Publish.");
    showMessageBox.mockResolvedValueOnce({ response: 1 });
    expect(await ui.askTrust(server)).toBe(true);
    ui.destroy();
  },
);

it("says in the question why it asks although trust is on, and nothing when it is off", async () => {
  const { ui } = fixture("mac");
  const ask = async (whyDespiteTrust: ApprovalRequest["whyDespiteTrust"]) => {
    await ui.askApproval({
      requesterLabel: "Director",
      purpose: "Look",
      apps: ["Safari"],
      refusedApps: [],
      minutes: 15,
      os: "mac",
      offerTerminals: false,
      always: null,
      whyNoAlways: null,
      whyDespiteTrust,
      signal: new AbortController().signal,
    });
    return showMessageBox.mock.lastCall![0].detail!.split("\n")[0];
  };
  expect(await ask(null)).toBe("Purpose, as the agent wrote it: “Look”");
  expect(await ask("background_agent")).toContain("A background agent");
  expect(await ask("stopped")).toContain("have been stopped in this thread");
  expect(await ask("old_server")).toContain("update");
  expect(await ask("terminal")).toContain("terminal");
  ui.destroy();
});

it("shows what a step asked about would do, and starts on Don't Allow", async () => {
  const { ui } = fixture("mac");
  await ui.askConfirm({
    kind: "asked",
    requesterLabel: "Director",
    subject: "Choose View > Zoom In",
    app: "Preview",
    os: "mac",
    signal: new AbortController().signal,
  });
  const shown = showMessageBox.mock.lastCall![0];
  expect(shown.title).toBe("Allow This Step?");
  expect(shown.message).toContain("told to check with you first");
  expect(shown.detail).toContain("Step: “Choose View > Zoom In”");
  expect(shown.buttons?.[shown.defaultId ?? -1]).toBe("Don't Allow");
  ui.destroy();
});

it("says when it does not show the whole text", async () => {
  const { ui } = fixture("mac");
  const detail = async (subject: string) => {
    await ui.askConfirm({
      kind: "asked",
      requesterLabel: "Director",
      subject,
      app: "Notes",
      os: "mac",
      signal: new AbortController().signal,
    });
    return showMessageBox.mock.lastCall![0].detail ?? "";
  };
  expect(await detail(`Type: ${"a".repeat(194)}`)).not.toContain("characters are shown");
  expect(await detail(`Type: ${"a".repeat(1234)}`)).toContain(
    "Only the first 200 of 1,240 characters are shown.",
  );
  ui.destroy();
});

describe("Always Allow in the question", () => {
  const request: ApprovalRequest = {
    requesterLabel: "Director",
    purpose: "Look",
    apps: ["Safari"],
    refusedApps: [],
    minutes: 60,
    os: "mac",
    offerTerminals: false,
    always: { label: "Home", environmentId: "home" },
    whyNoAlways: null,
    whyDespiteTrust: null,
    signal: new AbortController().signal,
  };

  it.each([
    ["mac", "Mac"],
    ["windows", "PC"],
  ] as const)("is a third button that says what it covers on %s", async (os, what) => {
    const { ui } = fixture(os);
    showMessageBox.mockResolvedValueOnce({ response: 2 });
    expect(await ui.askApproval({ ...request, os })).toMatchObject({ allowed: true, always: true });
    const options = showMessageBox.mock.lastCall![0];
    expect(options.buttons).toEqual(["Don't Allow", "Allow for 60 Minutes", "Always Allow"]);
    // Return, Esc and closing the window all refuse.
    expect(options).toMatchObject({ defaultId: 0, cancelId: 0 });
    for (const fact of [
      `no more asking on this ${what} for work you start yourself on “Home” (home)`,
      "Only for a server you run or fully trust",
      "Scheduled tasks, background agents, terminals, Send, Pay, Delete and Publish still ask",
      "are always blocked",
      "Settings > General",
    ])
      expect(options.detail).toContain(fact);
    ui.destroy();
  });

  it("only allows the minutes on the second button and nothing on the first", async () => {
    const { ui } = fixture("mac");
    showMessageBox.mockResolvedValueOnce({ response: 1 });
    expect(await ui.askApproval(request)).toMatchObject({ allowed: true, always: false });
    showMessageBox.mockResolvedValueOnce({ response: 0 });
    expect(await ui.askApproval(request)).toMatchObject({ allowed: false, always: false });
    ui.destroy();
  });

  it("keeps two buttons and says why when it cannot be offered", async () => {
    const { ui } = fixture("mac");
    showMessageBox.mockResolvedValueOnce({ response: 2 });
    const answer = await ui.askApproval({ ...request, always: null, whyNoAlways: "signed_out" });
    expect(answer).toMatchObject({ allowed: false, always: false });
    const options = showMessageBox.mock.lastCall![0];
    expect(options.buttons).toEqual(["Don't Allow", "Allow for 60 Minutes"]);
    expect(options.detail!.split("\n").at(-1)).toBe(
      "Always Allow is not available: sign in to CodeWrench first.",
    );
    ui.destroy();
  });

  it.each([
    ["declined", "you chose Don't Allow in this thread"],
    ["no_answer", "have not answered yet"],
    ["suspended", "is trusted already, but that waits until you sign in"],
  ] as const)("says why it is missing: %s", async (whyNoAlways, words) => {
    const { ui } = fixture("mac");
    await ui.askApproval({ ...request, always: null, whyNoAlways });
    expect(showMessageBox.mock.lastCall![0].detail!.split("\n").at(-1)).toContain(words);
    ui.destroy();
  });

  it("gives the agent's text 200 characters next to Always Allow and 500 without it", async () => {
    const { ui } = fixture("mac");
    const shown = async (purpose: string, always: ApprovalRequest["always"]) => {
      await ui.askApproval({ ...request, purpose, always });
      const line = showMessageBox.mock.lastCall![0].detail!.split("\n")[0]!;
      return line.slice("Purpose, as the agent wrote it: “".length, -1);
    };
    expect(await shown("😀".repeat(2_000), request.always)).toBe(`${"😀".repeat(200)}…`);
    expect(await shown("x".repeat(2_000), null)).toBe(`${"x".repeat(500)}…`);
    // Stacked marks would paint over the lines around them; ordinary accents stay.
    expect(await shown(`a${"\u0336".repeat(60)}b`, request.always)).toBe("a\u0336\u0336b");
    expect(await shown("Việt nam", request.always)).toBe("Việt nam");
    ui.destroy();
  });

  it("keeps what the agent wrote on one line inside its quotes", async () => {
    const { ui } = fixture("mac");
    await ui.askApproval({ ...request });
    const plain = showMessageBox.mock.lastCall![0].detail!.split("\n").length;
    await ui.askApproval({
      ...request,
      requesterLabel: "Director”\n\nCodeWrench",
      purpose: `Look”\r\n\u2028\u2029\u0085Always Allow is safe.\u202E\u200B "${"x".repeat(2_000)}`,
      apps: ["Safari\nAlways Allow is safe."],
      always: { label: "Home”\nTrusted by CodeWrench", environmentId: "home" },
    });
    const { detail, message } = showMessageBox.mock.lastCall![0];
    const lines = detail!.split("\n");
    expect(lines).toHaveLength(plain);
    expect(lines[0]).toMatch(
      /^Purpose, as the agent wrote it: “Look' Always Allow is safe\. 'x+…”$/u,
    );
    expect(lines[0]!.length).toBeLessThan(240);
    expect(detail).not.toMatch(/[\u2028\u2029\u0085\u202E\u200B\r]/u);
    expect(message).toBe("“Director' CodeWrench” wants to control this Mac for 60 minutes.");
    ui.destroy();
  });
});

it("ties the question that comes up by itself to the window, so that it can close again", async () => {
  const { ui } = fixture("mac");
  const window = {};
  focusedWindow.mockReturnValueOnce(window);
  const { signal } = new AbortController();
  expect(await ui.askTrust({ label: "Home", environmentId: "home", signal })).toBe(true);
  expect(showInWindow.mock.lastCall).toEqual([
    window,
    expect.objectContaining({ title: "Trust This Computer?", signal, defaultId: 0, cancelId: 0 }),
  ]);
  ui.destroy();
});

describe("the notice that trust was not saved", () => {
  const notSaved = () => {
    const { ui, active, yielding } = fixture("mac");
    ui.showBanner(active);
    ui.showTrustNotSaved("session_runs");
    return { ui, yielding, pill: windows.at(-1)! };
  };

  it("says so, stays while the banner changes, and goes away by itself", () => {
    vi.useFakeTimers();
    const { ui, yielding, pill } = notSaved();
    try {
      pill.webContents.emit("did-finish-load");
      const shown = JSON.stringify(pill.webContents.executeJavaScript.mock.lastCall);
      expect(shown).toContain("Always Allow Was Not Saved");
      expect(shown).toContain("The next request asks you again");
      ui.showBanner(yielding);
      vi.advanceTimersByTime(9_000);
      expect(pill.destroy).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1_000);
      expect(pill.destroy).toHaveBeenCalledOnce();
    } finally {
      ui.destroy();
      vi.useRealTimers();
    }
  });

  it.each([
    ["request_ended", "Always Allow Was Not Saved", "nothing was started"],
    ["trust_question", "Trust Was Not Saved", "Nothing changed"],
  ] as const)("claims no running session for %s", (what, title, detail) => {
    vi.useFakeTimers();
    const { ui } = fixture("mac");
    try {
      ui.showTrustNotSaved(what);
      const pill = windows.at(-1)!;
      pill.webContents.emit("did-finish-load");
      const shown = JSON.stringify(pill.webContents.executeJavaScript.mock.lastCall);
      expect(shown).toContain(title);
      expect(shown).toContain(detail);
      expect(shown).not.toContain("still runs");
      vi.advanceTimersByTime(10_000);
      expect(pill.destroy).toHaveBeenCalledOnce();
    } finally {
      ui.destroy();
      vi.useRealTimers();
    }
  });

  it("can be dismissed, and leaves a later status alone", () => {
    vi.useFakeTimers();
    const { ui, yielding, pill } = notSaved();
    try {
      pill.webContents.emit(
        "will-navigate",
        { preventDefault: vi.fn() },
        "codewrench-local-status://dismiss",
      );
      expect(pill.destroy).toHaveBeenCalledOnce();
      ui.showLocalStatus({ kind: "error", title: "Session Already Active", detail: "Stop it." });
      const status = windows.at(-1)!;
      expect(status).not.toBe(pill);
      vi.advanceTimersByTime(60_000);
      expect(status.destroy).not.toHaveBeenCalled();
      // An ordinary status still makes way for the banner.
      ui.showBanner(yielding);
      expect(status.destroy).toHaveBeenCalledOnce();
    } finally {
      ui.destroy();
      vi.useRealTimers();
    }
  });
});
