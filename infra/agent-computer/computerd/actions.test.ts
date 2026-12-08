import { describe, expect, it } from "vite-plus/test";

import { createActions, parseMouseLocation, planSteps, zoomSize } from "./actions.ts";
import { parseAction } from "./protocol.ts";

const display = { width: 1280, height: 800 };

describe("parseAction", () => {
  it("accepts the shared action shapes", () => {
    expect(
      parseAction({ _tag: "left_click", at: { x: 10, y: 20 }, modifiers: "shift" }, display),
    ).toEqual({
      ok: true,
      action: { _tag: "left_click", at: { x: 10, y: 20 }, modifiers: "shift" },
    });
    expect(parseAction({ _tag: "key", combo: "ctrl+a Delete" }, display).ok).toBe(true);
  });

  it("refuses points off the display", () => {
    expect(parseAction({ _tag: "mouse_move", at: { x: 1280, y: 0 } }, display).ok).toBe(false);
    expect(parseAction({ _tag: "mouse_move", at: { x: 1.5, y: 0 } }, display).ok).toBe(false);
  });

  it("refuses key combos xdotool could read as options", () => {
    expect(parseAction({ _tag: "key", combo: "--window 1 Return" }, display).ok).toBe(false);
    expect(parseAction({ _tag: "key", combo: "ctrl+;rm" }, display).ok).toBe(false);
  });

  it("refuses a zoom region drawn backwards", () => {
    expect(
      parseAction({ _tag: "zoom", from: { x: 50, y: 50 }, to: { x: 10, y: 60 } }, display).ok,
    ).toBe(false);
  });
});

describe("planSteps", () => {
  it("ends option parsing before typed text and keys", () => {
    expect(planSteps({ _tag: "type", text: "-rf hello" })).toEqual([
      { kind: "xdotool", args: ["type", "--delay", "12", "--", "-rf hello"] },
    ]);
    expect(planSteps({ _tag: "key", combo: "ctrl+l" })).toEqual([
      { kind: "xdotool", args: ["key", "--clearmodifiers", "--", "ctrl+l"] },
    ]);
  });

  it("types long text in chunks", () => {
    const steps = planSteps({ _tag: "type", text: "a".repeat(120) });
    expect(steps).toHaveLength(3);
  });

  it("holds modifiers around a click and releases them", () => {
    expect(planSteps({ _tag: "left_click", at: { x: 1, y: 2 }, modifiers: "shift" })).toEqual([
      { kind: "xdotool", args: ["mousemove", "--sync", "1", "2"] },
      { kind: "xdotool", args: ["keydown", "--", "shift"] },
      { kind: "xdotool", args: ["click", "1"] },
      { kind: "xdotool", args: ["keyup", "--", "shift"] },
    ]);
  });

  it("scrolls with the wheel buttons", () => {
    expect(
      planSteps({ _tag: "scroll", at: { x: 5, y: 5 }, direction: "down", amount: 3 })[1],
    ).toEqual({
      kind: "xdotool",
      args: ["click", "--repeat", "3", "--delay", "30", "5"],
    });
  });
});

describe("zoomSize", () => {
  it("scales a region up to fit the display, keeping its shape", () => {
    expect(zoomSize({ x: 0, y: 0 }, { x: 320, y: 100 }, display)).toEqual({
      width: 1280,
      height: 400,
    });
  });
});

describe("parseMouseLocation", () => {
  it("reads xdotool's shell output", () => {
    expect(parseMouseLocation("X=12\nY=34\nSCREEN=0\nWINDOW=5\n")).toEqual({ x: 12, y: 34 });
  });
});

describe("createActions", () => {
  const fakeRunner = () => {
    const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
    return {
      calls,
      runner: {
        run: async (command: string, args: ReadonlyArray<string>) => {
          calls.push({ command, args });
          if (command === "import") return Buffer.from("png-bytes");
          if (args[0] === "getmouselocation") return Buffer.from("X=7\nY=9\n");
          if (args[0] === "getactivewindow") return Buffer.from("Inbox - Chromium\n");
          return Buffer.alloc(0);
        },
      },
    };
  };

  it("acts, waits for the page, then returns a screenshot and the front window", async () => {
    const fake = fakeRunner();
    const slept: number[] = [];
    const actions = createActions({
      runner: fake.runner,
      display,
      sleep: async (ms) => void slept.push(ms),
      settleMs: 500,
    });
    const result = await actions.perform({ _tag: "left_click", at: { x: 3, y: 4 } });
    expect(result).toEqual({
      _tag: "done",
      screenshot: {
        mimeType: "image/png",
        dataBase64: Buffer.from("png-bytes").toString("base64"),
        width: 1280,
        height: 800,
      },
      frontmostApp: "Inbox - Chromium",
    });
    expect(slept).toEqual([500]);
    expect(fake.calls.map((call) => call.args[0])).toEqual([
      "mousemove",
      "click",
      "-silent",
      "getactivewindow",
    ]);
  });

  it("crops and scales for zoom", async () => {
    const fake = fakeRunner();
    const actions = createActions({
      runner: fake.runner,
      display,
      sleep: async () => {},
      settleMs: 0,
    });
    const result = await actions.perform({
      _tag: "zoom",
      from: { x: 10, y: 20 },
      to: { x: 330, y: 120 },
    });
    expect(result._tag === "done" && result.screenshot?.width).toBe(1280);
    expect(fake.calls[0]?.args).toEqual([
      "-silent",
      "-window",
      "root",
      "-crop",
      "320x100+10+20",
      "+repage",
      "-resize",
      "1280x400!",
      "png:-",
    ]);
  });

  it("reports the cursor without a screenshot", async () => {
    const actions = createActions({
      runner: fakeRunner().runner,
      display,
      sleep: async () => {},
      settleMs: 0,
    });
    expect(await actions.perform({ _tag: "cursor_position" })).toEqual({
      _tag: "done",
      cursor: { x: 7, y: 9 },
    });
  });
});
