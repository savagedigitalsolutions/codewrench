// A stand-in host control helper for tests: it speaks the same protocol as
// native/host-control-mac and native/host-control-win against a pretend screen.
//
// FAKE_HOST_HELPER_SCENARIO (JSON) sets the screen: { os, permissions, screen: {width, height},
// apps: [{id, name, pid}], windows: [{appId, title, x, y, width, height, elevated?}] front to back,
// frontmost: appId }. Test-only ops: `__log` answers with every input and capture it received, in
// order, so a test can read what would have been typed or clicked; `__owner` makes it report the
// owner's own input, as the real helpers do from their input watch, before it answers.
import * as NodeReadline from "node:readline";

const scenario = JSON.parse(process.env.FAKE_HOST_HELPER_SCENARIO ?? "{}");
const os = scenario.os ?? "mac";
const screen = scenario.screen ?? { width: 1512, height: 945 };
const apps = scenario.apps ?? [];
const windows = scenario.windows ?? [];
let frontmost = scenario.frontmost ?? null;
let cursor = { x: 0, y: 0 };
let watching = false;
const log = [];

const write = (line) => process.stdout.write(`${JSON.stringify(line)}\n`);
const appById = (id) => apps.find((app) => app.id === id) ?? null;
const windowAt = (x, y) =>
  windows.find((w) => x >= w.x && y >= w.y && x < w.x + w.width && y < w.y + w.height) ?? null;
const info = (w) =>
  w
    ? { app: appById(w.appId), title: w.title ?? null, ...(w.elevated ? { elevated: true } : {}) }
    : { app: null, title: null };
// A 1x1 transparent PNG; the size fields carry the pretend dimensions.
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

const handle = (request) => {
  switch (request.op) {
    case "hello":
      return { protocol: 1, os, version: "fake" };
    case "configure":
      return {};
    case "permissions":
      return scenario.permissions ?? { accessibility: true, screenRecording: true };
    case "apps":
      return { apps };
    case "frontmost": {
      const w = windows.find((candidate) => candidate.appId === frontmost);
      return w ? info(w) : { app: appById(frontmost), title: null };
    }
    case "windowAt":
      return info(windowAt(request.x, request.y));
    case "cursor":
      return cursor;
    case "capture": {
      const region = request.region ?? { width: screen.width, height: screen.height };
      const scale = Math.min(1, request.maxWidth / region.width, request.maxHeight / region.height);
      log.push({ capture: request.appIds });
      return {
        mimeType: "image/png",
        dataBase64: PNG,
        width: Math.round(region.width * scale),
        height: Math.round(region.height * scale),
        screenWidth: screen.width,
        screenHeight: screen.height,
      };
    }
    case "input": {
      const event = request.event;
      if (event.x !== undefined && event.y !== undefined) cursor = { x: event.x, y: event.y };
      if (event.type === "button" && event.action !== "up") {
        const w = windowAt(cursor.x, cursor.y);
        if (w?.elevated)
          throw Object.assign(new Error("That window runs as administrator."), {
            code: "elevated_target",
          });
        if (w) frontmost = w.appId;
      }
      log.push({ input: event });
      return {};
    }
    case "watch":
      watching = request.on;
      return {};
    case "__log":
      return { log };
    case "__owner":
      if (watching) write({ event: "input", input: request.input });
      return {};
    default:
      throw Object.assign(new Error(`Unknown op ${request.op}`), { code: "invalid_request" });
  }
};

write({ event: "ready", protocol: Number(process.env.FAKE_HOST_HELPER_PROTOCOL ?? 1), os });
NodeReadline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return;
  }
  try {
    write({ id: request.id, ok: true, result: handle(request) });
  } catch (error) {
    write({
      id: request.id,
      ok: false,
      error: { code: error.code ?? "input_failed", message: error.message },
    });
  }
});
