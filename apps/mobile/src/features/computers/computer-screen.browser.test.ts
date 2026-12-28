import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const remote = vi.hoisted(() => ({ screens: [] as FakeRemote[] }));
interface FakeRemote extends EventTarget {
  viewOnly: boolean;
  readonly socket: FakeSocket;
  readonly sendKey: ReturnType<typeof vi.fn>;
  readonly disconnect: ReturnType<typeof vi.fn>;
}
class FakeSocket extends EventTarget {
  readonly url: string;
  constructor(url: string) {
    super();
    this.url = url;
  }
}
vi.mock("@novnc/novnc", () => ({
  default: class extends EventTarget {
    viewOnly = false;
    readonly socket: FakeSocket;
    readonly sendKey = vi.fn();
    readonly disconnect = vi.fn();
    constructor(_container: unknown, socket: FakeSocket) {
      super();
      this.socket = socket;
      remote.screens.push(this);
    }
  },
}));

import { connect, disconnect, keysymOf, start, type, zoom } from "./computer-screen.browser";

class Element extends EventTarget {
  readonly style: Record<string, string> = {};
  width = 1280;
  height = 800;
  querySelector() {
    return canvas;
  }
}
/** Records what noVNC would see: the event's name, place, buttons and wheel turn. */
let canvas: Element;
let touch: Element;
let container: Element;
let seen: string[];
const post = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  post.mockClear();
  remote.screens.length = 0;
  seen = [];
  canvas = new Element();
  const made: Element[] = [];
  vi.stubGlobal("document", {
    documentElement: { style: {} },
    body: { style: {}, replaceChildren() {} },
    createElement: () => {
      const element = new Element();
      made.push(element);
      return element;
    },
  });
  const page = Object.assign(new EventTarget(), {
    innerWidth: 390,
    innerHeight: 600,
    ReactNativeWebView: { postMessage: (message: string) => post(JSON.parse(message)) },
  });
  vi.stubGlobal("window", page);
  vi.stubGlobal("WebSocket", FakeSocket);
  class Pointed extends Event {
    constructor(name: string, { bubbles, cancelable, ...init }: MouseEventInit & WheelEventInit) {
      super(name, { bubbles, cancelable });
      Object.assign(this, init);
    }
  }
  vi.stubGlobal("MouseEvent", Pointed);
  vi.stubGlobal("WheelEvent", Pointed);
  const record = (event: Event) => {
    const { clientX, clientY, buttons, deltaY } = event as MouseEvent & WheelEvent;
    seen.push([event.type, clientX, clientY, event.type === "wheel" ? deltaY : buttons].join(" "));
  };
  for (const name of ["mousemove", "mousedown", "wheel"]) canvas.addEventListener(name, record);
  page.addEventListener("mouseup", record);
  start();
  container = made[0]!;
  touch = made[1]!;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function finger(name: string, ...points: ReadonlyArray<readonly [number, number]>) {
  const touches = points.map(([clientX, clientY]) => ({ clientX, clientY }));
  touch.dispatchEvent(Object.assign(new Event(name), { touches }));
}
function tap(x: number, y: number) {
  finger("touchstart", [x, y]);
  finger("touchend");
}

it("watches without ever pressing, and zooms on a double tap", () => {
  connect({ url: "wss://computer/watch", control: false });
  expect(remote.screens[0]).toMatchObject({
    socket: { url: "wss://computer/watch" },
    viewOnly: true,
  });
  tap(200, 300);
  tap(200, 300);
  finger("touchstart", [200, 300]);
  finger("touchmove", [150, 300]);
  finger("touchend");
  type({ erase: 1, text: "a" });
  expect(seen).toEqual([]);
  expect(remote.screens[0]!.sendKey).not.toHaveBeenCalled();
  expect(post).toHaveBeenCalledWith({ type: "zoom", zoomed: true });
  zoom();
  expect(post).toHaveBeenLastCalledWith({ type: "zoom", zoomed: false });
});

it("clicks where it was tapped, once, when in control", () => {
  connect({ url: "wss://computer/control", control: true });
  tap(120, 310);
  expect(seen).toEqual(["mousemove 120 310 0", "mousedown 120 310 1", "mouseup 120 310 0"]);
  expect(post).toHaveBeenLastCalledWith({ type: "clicked" });
});

it("scrolls down when a finger moves up, without clicking", () => {
  connect({ url: "wss://computer/control", control: true });
  finger("touchstart", [120, 400]);
  for (let y = 390; y >= 300; y -= 10) finger("touchmove", [120, y]);
  finger("touchend");
  // 100 points up on a desktop drawn at about 0.3 is about 328 desktop pixels, or two full turns.
  expect(seen).toEqual(["wheel 120 400 50", "wheel 120 400 50"]);
});

it("pinches the picture, never the page, when in control", () => {
  connect({ url: "wss://computer/control", control: true });
  finger("touchstart", [150, 300]);
  finger("touchstart", [150, 300], [250, 300]);
  finger("touchmove", [100, 300], [300, 300]);
  finger("touchend", [100, 300]);
  finger("touchend");
  expect(seen).toEqual([]);
  expect(Number.parseFloat(container.style["width"]!)).toBeCloseTo(780);
});

it("types with X key codes", () => {
  connect({ url: "wss://computer/control", control: true });
  type({ erase: 1, text: "é€\n" });
  expect(remote.screens[0]!.sendKey.mock.calls).toEqual([
    [0xff08, "Backspace"],
    [0xe9, null],
    [0x010020ac, null],
    [0xff0d, "Enter"],
  ]);
  expect(keysymOf("A")).toBe(0x41);
});

it("reports only the connection it was last given", () => {
  connect({ url: "wss://computer/watch", control: false });
  const [first] = remote.screens;
  connect({ url: "wss://computer/control", control: true });
  expect(first!.disconnect).toHaveBeenCalledOnce();
  post.mockClear();
  first!.dispatchEvent(new Event("disconnect"));
  expect(post).not.toHaveBeenCalled();
  remote.screens[1]!.dispatchEvent(new Event("connect"));
  expect(post).toHaveBeenLastCalledWith({ type: "status", status: "connected" });
  disconnect();
  remote.screens[1]!.dispatchEvent(new Event("disconnect"));
  expect(post).toHaveBeenCalledOnce();
});

it("reports the code the server closed the connection with", () => {
  connect({ url: "wss://computer/control", control: true });
  const [first] = remote.screens;
  first!.socket.dispatchEvent(Object.assign(new Event("close"), { code: 4409 }));
  first!.dispatchEvent(new Event("disconnect"));
  expect(post).toHaveBeenLastCalledWith({ type: "status", status: "disconnected", code: 4409 });
});
