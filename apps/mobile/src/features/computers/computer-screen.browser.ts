import RFB from "@novnc/novnc";

import {
  fitView,
  isZoomed,
  panBy,
  resizeStage,
  toggleZoom,
  zoomTo,
  type Point,
  type ScreenView,
  type Size,
} from "./computer-screen-geometry";

declare global {
  interface Window {
    ReactNativeWebView: { postMessage(message: string): void };
  }
}

const TAP_SLOP = 8;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_SLOP = 32;
/** What noVNC needs to see before it sends one turn of the wheel. */
const WHEEL_STEP = 50;
/** How far one turn of the wheel moves a page on the desktop. */
const WHEEL_STEP_PIXELS = 120;
const RETURN = 0xff0d;
const BACKSPACE = 0xff08;

type Gesture =
  | { readonly kind: "one"; readonly start: Point; readonly last: Point; readonly moved: boolean }
  | { readonly kind: "two"; readonly middle: Point; readonly distance: number }
  | { readonly kind: "ended" };

let screen: ReturnType<typeof createScreen> | null = null;

export function start() {
  screen = createScreen();
  post({ type: "ready" });
}

/** Opens the screen at a ticketed address. A second call replaces the first connection. */
export const connect = (input: { readonly url: string; readonly control: boolean }) =>
  screen?.connect(input);
export const disconnect = () => screen?.disconnect();
export const zoom = () => screen?.zoom();
/** Types on the computer: `erase` characters back from the cursor, then `text`. */
export const type = (input: { readonly erase: number; readonly text: string }) =>
  screen?.type(input);

function post(message: object) {
  window.ReactNativeWebView.postMessage(JSON.stringify(message));
}

/** X keysyms are Latin-1 as they stand; every other character is its code point with a marker. */
export function keysymOf(character: string) {
  if (character === "\n") return RETURN;
  const code = character.codePointAt(0)!;
  return code >= 0x20 && code <= 0xff ? code : 0x01000000 | code;
}

function createScreen() {
  const container = document.createElement("div");
  // Every touch lands here, so noVNC's own gestures never see one.
  const touch = document.createElement("div");
  document.documentElement.style.height = "100%";
  Object.assign(document.body.style, {
    margin: "0",
    height: "100%",
    overflow: "hidden",
    background: "transparent",
  });
  Object.assign(container.style, { position: "fixed" });
  Object.assign(touch.style, { position: "fixed", inset: "0", touchAction: "none" });
  document.body.replaceChildren(container, touch);

  let rfb: RFB | null = null;
  let control = false;
  let desktop: Size = { width: 1280, height: 800 };
  let stage: Size = { width: window.innerWidth, height: window.innerHeight };
  let view = fitView(desktop, stage);
  let gesture: Gesture = { kind: "ended" };
  let lastTap: { readonly at: number; readonly point: Point } | null = null;
  let wheel: Point = { x: 0, y: 0 };
  let zoomed = false;

  // noVNC finds the pointer from the canvas's real size, so zoom by resizing its container. A CSS
  // transform would put every click in the wrong place.
  const show = (next: ScreenView) => {
    view = next;
    Object.assign(container.style, {
      left: `${view.left}px`,
      top: `${view.top}px`,
      width: `${desktop.width * view.scale}px`,
      height: `${desktop.height * view.scale}px`,
    });
    const now = isZoomed(view, desktop, stage);
    if (now !== zoomed) post({ type: "zoom", zoomed: now });
    zoomed = now;
  };
  show(view);

  const canvas = () => container.querySelector("canvas");

  const click = (point: Point) => {
    const target = canvas();
    if (!target) return;
    const event = (name: string, buttons: number) =>
      new MouseEvent(name, {
        bubbles: true,
        cancelable: true,
        clientX: point.x,
        clientY: point.y,
        button: 0,
        buttons,
      });
    target.dispatchEvent(event("mousemove", 0));
    target.dispatchEvent(event("mousedown", 1));
    // noVNC captures the mouse on the press and lets go only for a release on the window.
    window.dispatchEvent(event("mouseup", 0));
    post({ type: "clicked" });
  };

  const scroll = (point: Point, dx: number, dy: number) => {
    const target = canvas();
    if (!target) return;
    const steps = (distance: number, turned: number) => {
      const total = turned - distance / view.scale / WHEEL_STEP_PIXELS;
      return { whole: Math.trunc(total), rest: total - Math.trunc(total) };
    };
    const x = steps(dx, wheel.x);
    const y = steps(dy, wheel.y);
    wheel = { x: x.rest, y: y.rest };
    const turn = (deltaX: number, deltaY: number) =>
      target.dispatchEvent(
        new WheelEvent("wheel", {
          bubbles: true,
          cancelable: true,
          clientX: point.x,
          clientY: point.y,
          deltaX,
          deltaY,
        }),
      );
    for (let left = Math.abs(x.whole); left > 0; left--) turn(Math.sign(x.whole) * WHEEL_STEP, 0);
    for (let left = Math.abs(y.whole); left > 0; left--) turn(0, Math.sign(y.whole) * WHEEL_STEP);
  };

  const tap = (point: Point) => {
    if (control) {
      click(point);
      return;
    }
    const now = Date.now();
    if (
      lastTap &&
      now - lastTap.at < DOUBLE_TAP_MS &&
      distanceBetween(lastTap.point, point) < DOUBLE_TAP_SLOP
    ) {
      lastTap = null;
      show(toggleZoom(view, desktop, stage, point));
    } else lastTap = { at: now, point };
  };

  const begin = (touches: TouchList) => {
    const [first, second] = [touches[0], touches[1]];
    if (first && second) {
      gesture = { kind: "two", ...pinch(pointOf(first), pointOf(second)) };
    } else if (first && gesture.kind === "ended") {
      wheel = { x: 0, y: 0 };
      gesture = { kind: "one", start: pointOf(first), last: pointOf(first), moved: false };
    }
  };
  touch.addEventListener("touchstart", (event) => {
    event.preventDefault();
    begin(event.touches);
  });
  touch.addEventListener("touchmove", (event) => {
    event.preventDefault();
    const [first, second] = [event.touches[0], event.touches[1]];
    if (gesture.kind === "two" && first && second) {
      const next = pinch(pointOf(first), pointOf(second));
      const moved = panBy(
        view,
        desktop,
        stage,
        next.middle.x - gesture.middle.x,
        next.middle.y - gesture.middle.y,
      );
      show(
        zoomTo(
          moved,
          desktop,
          stage,
          next.middle,
          moved.scale * (next.distance / gesture.distance),
        ),
      );
      gesture = { kind: "two", ...next };
    } else if (gesture.kind === "one" && first) {
      const point = pointOf(first);
      if (!gesture.moved && distanceBetween(gesture.start, point) < TAP_SLOP) return;
      const [dx, dy] = [point.x - gesture.last.x, point.y - gesture.last.y];
      if (control) scroll(gesture.start, dx, dy);
      else show(panBy(view, desktop, stage, dx, dy));
      gesture = { ...gesture, last: point, moved: true };
    }
  });
  touch.addEventListener("touchend", (event) => {
    event.preventDefault();
    if (event.touches.length > 0) return;
    const ended = gesture;
    gesture = { kind: "ended" };
    if (ended.kind === "one" && !ended.moved) tap(ended.start);
  });
  touch.addEventListener("touchcancel", () => {
    gesture = { kind: "ended" };
  });
  window.addEventListener("resize", () => {
    const previous = stage;
    stage = { width: window.innerWidth, height: window.innerHeight };
    if (stage.width > 0 && stage.height > 0) {
      show(resizeStage(view, desktop, previous, stage));
    } else stage = previous;
  });

  const disconnect = () => {
    const previous = rfb;
    rfb = null;
    previous?.disconnect();
  };

  return {
    disconnect,
    connect(input: { readonly url: string; readonly control: boolean }) {
      disconnect();
      control = input.control;
      lastTap = null;
      const socket = new WebSocket(input.url);
      // Before noVNC listens, because its own event does not carry the code.
      let code: number | undefined;
      socket.addEventListener("close", (event) => {
        code = event.code;
      });
      const next = new RFB(container, socket, { shared: true });
      rfb = next;
      next.viewOnly = !control;
      next.scaleViewport = true;
      next.resizeSession = false;
      next.focusOnClick = false;
      next.background = "transparent";
      next.addEventListener("connect", () => {
        if (rfb !== next) return;
        const size = canvas();
        if (size && size.width > 0 && size.height > 0) {
          const changed = size.width !== desktop.width || size.height !== desktop.height;
          desktop = { width: size.width, height: size.height };
          if (changed) show(fitView(desktop, stage));
        }
        post({ type: "status", status: "connected" });
      });
      next.addEventListener("disconnect", () => {
        if (rfb !== next) return;
        rfb = null;
        post({ type: "status", status: "disconnected", code });
      });
    },
    zoom() {
      show(toggleZoom(view, desktop, stage, { x: stage.width / 2, y: stage.height / 2 }));
    },
    type(input: { readonly erase: number; readonly text: string }) {
      if (!rfb || !control) return;
      for (let left = input.erase; left > 0; left--) rfb.sendKey(BACKSPACE, "Backspace");
      for (const character of input.text) {
        rfb.sendKey(keysymOf(character), character === "\n" ? "Enter" : null);
      }
    },
  };
}

const pointOf = (touch: Touch): Point => ({ x: touch.clientX, y: touch.clientY });

const distanceBetween = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

const pinch = (a: Point, b: Point) => ({
  middle: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
  distance: Math.max(1, distanceBetween(a, b)),
});
