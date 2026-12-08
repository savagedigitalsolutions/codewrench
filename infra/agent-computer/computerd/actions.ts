import type { ActionResult, ComputerAction, DisplaySize, Point, Screenshot } from "./protocol.ts";

/** One thing to do on the display: an xdotool call or a pause. */
export type Step =
  | { readonly kind: "xdotool"; readonly args: ReadonlyArray<string> }
  | { readonly kind: "sleep"; readonly ms: number };

/** Runs a program on the container's display and returns its standard output. */
export interface Runner {
  readonly run: (
    command: string,
    args: ReadonlyArray<string>,
    timeoutMs: number,
  ) => Promise<Buffer>;
}

const xdotool = (...args: ReadonlyArray<string>): Step => ({ kind: "xdotool", args });
const moveTo = (point: Point): Step => xdotool("mousemove", "--sync", `${point.x}`, `${point.y}`);
const comboKeys = (combo: string): ReadonlyArray<string> => combo.split(" ");

const SCROLL_BUTTON = { up: "4", down: "5", left: "6", right: "7" } as const;
/** xdotool types long strings unreliably in one call; this matches Anthropic's reference tool. */
const TYPE_CHUNK = 50;

/** The xdotool calls for one action. Screenshot, cursor and zoom read the screen instead. */
export const planSteps = (action: ComputerAction): ReadonlyArray<Step> => {
  switch (action._tag) {
    case "screenshot":
    case "cursor_position":
    case "zoom":
      return [];
    case "mouse_move":
      return [moveTo(action.at)];
    case "left_click": {
      const modifiers = action.modifiers === undefined ? [] : comboKeys(action.modifiers);
      return [
        moveTo(action.at),
        ...(modifiers.length > 0 ? [xdotool("keydown", "--", ...modifiers)] : []),
        xdotool("click", "1"),
        ...(modifiers.length > 0 ? [xdotool("keyup", "--", ...modifiers)] : []),
      ];
    }
    case "right_click":
      return [moveTo(action.at), xdotool("click", "3")];
    case "middle_click":
      return [moveTo(action.at), xdotool("click", "2")];
    case "double_click":
      return [moveTo(action.at), xdotool("click", "--repeat", "2", "--delay", "80", "1")];
    case "triple_click":
      return [moveTo(action.at), xdotool("click", "--repeat", "3", "--delay", "80", "1")];
    case "left_mouse_down":
      return [xdotool("mousedown", "1")];
    case "left_mouse_up":
      return [xdotool("mouseup", "1")];
    case "left_click_drag":
      return [
        moveTo(action.from),
        xdotool("mousedown", "1"),
        { kind: "sleep", ms: 50 },
        moveTo(action.to),
        xdotool("mouseup", "1"),
      ];
    case "scroll":
      return [
        moveTo(action.at),
        xdotool(
          "click",
          "--repeat",
          `${action.amount}`,
          "--delay",
          "30",
          SCROLL_BUTTON[action.direction],
        ),
      ];
    case "type": {
      const steps: Step[] = [];
      for (let index = 0; index < action.text.length; index += TYPE_CHUNK) {
        const chunk = action.text.slice(index, index + TYPE_CHUNK);
        steps.push(xdotool("type", "--delay", "12", "--", chunk));
      }
      return steps;
    }
    case "key":
      return [xdotool("key", "--clearmodifiers", "--", ...comboKeys(action.combo))];
    case "hold_key":
      return [
        xdotool("keydown", "--", ...comboKeys(action.combo)),
        { kind: "sleep", ms: Math.round(action.seconds * 1000) },
        xdotool("keyup", "--", ...comboKeys(action.combo)),
      ];
    case "wait":
      return [{ kind: "sleep", ms: Math.round(action.seconds * 1000) }];
  }
};

/** The size a zoomed region is scaled to: as large as fits the display, aspect kept. */
export const zoomSize = (from: Point, to: Point, display: DisplaySize): DisplaySize => {
  const width = to.x - from.x;
  const height = to.y - from.y;
  const scale = Math.min(display.width / width, display.height / height);
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
  };
};

export const parseMouseLocation = (output: string): Point | undefined => {
  const x = /^X=(\d+)$/mu.exec(output)?.[1];
  const y = /^Y=(\d+)$/mu.exec(output)?.[1];
  return x === undefined || y === undefined ? undefined : { x: Number(x), y: Number(y) };
};

const STEP_TIMEOUT_MS = 30_000;
const CAPTURE_TIMEOUT_MS = 15_000;

export interface ActionsOptions {
  readonly runner: Runner;
  readonly display: DisplaySize;
  readonly sleep: (ms: number) => Promise<void>;
  /** Pause after input before the screenshot, so the page can react. */
  readonly settleMs: number;
}

export const createActions = (options: ActionsOptions) => {
  const { runner, display } = options;

  const capture = async (crop?: { from: Point; to: Point }): Promise<Screenshot> => {
    const args = ["-silent", "-window", "root"];
    let size = display;
    if (crop !== undefined) {
      size = zoomSize(crop.from, crop.to, display);
      const width = crop.to.x - crop.from.x;
      const height = crop.to.y - crop.from.y;
      args.push(
        "-crop",
        `${width}x${height}+${crop.from.x}+${crop.from.y}`,
        "+repage",
        "-resize",
        `${size.width}x${size.height}!`,
      );
    }
    args.push("png:-");
    const png = await runner.run("import", args, CAPTURE_TIMEOUT_MS);
    return {
      mimeType: "image/png",
      dataBase64: png.toString("base64"),
      width: size.width,
      height: size.height,
    };
  };

  // The window title names the app ("Inbox - Chromium", "report.odt - LibreOffice Writer").
  // Debian's xdotool predates getwindowclassname.
  const frontmostApp = async (): Promise<string | undefined> => {
    try {
      const output = await runner.run(
        "xdotool",
        ["getactivewindow", "getwindowname"],
        STEP_TIMEOUT_MS,
      );
      const title = output.toString("utf8").trim();
      return title.length > 0 ? title.slice(0, 256) : undefined;
    } catch {
      // No window has focus (an empty desktop): nothing to report.
      return undefined;
    }
  };

  const cursor = async (): Promise<Point | undefined> =>
    parseMouseLocation(
      (await runner.run("xdotool", ["getmouselocation", "--shell"], STEP_TIMEOUT_MS)).toString(
        "utf8",
      ),
    );

  const perform = async (action: ComputerAction): Promise<ActionResult> => {
    if (action._tag === "cursor_position") {
      const point = await cursor();
      return point === undefined
        ? { _tag: "refused", reason: "not_available", message: "The cursor position is unknown." }
        : { _tag: "done", cursor: point };
    }
    if (action._tag === "zoom") {
      return { _tag: "done", screenshot: await capture({ from: action.from, to: action.to }) };
    }
    const steps = planSteps(action);
    for (const step of steps) {
      if (step.kind === "sleep") await options.sleep(step.ms);
      else await runner.run("xdotool", step.args, STEP_TIMEOUT_MS);
    }
    if (steps.length > 0 && action._tag !== "wait") await options.sleep(options.settleMs);
    const [screenshot, app] = await Promise.all([capture(), frontmostApp()]);
    return app === undefined
      ? { _tag: "done", screenshot }
      : { _tag: "done", screenshot, frontmostApp: app };
  };

  return { perform, screenshot: () => capture() };
};

export type Actions = ReturnType<typeof createActions>;
