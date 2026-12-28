// A stand-in host control helper for tests: it speaks the same protocol as
// native/host-control-mac and native/host-control-win against a pretend screen.
//
// FAKE_HOST_HELPER_SCENARIO (JSON) sets the screen: { os, permissions, screen: {width, height},
// apps: [{id, name, pid}], windows: [{appId, title, x, y, width, height, elevated?}] front to back,
// frontmost: appId }. Test-only ops: `__log` answers with every input, capture and input watch it received, in
// order, so a test can read what would have been typed or clicked; `__owner` makes it report the
// owner's own input, as the real helpers do from their input watch, before it answers.
//
// `hands: true` adds working by name. A window then also takes { windowId, address, minimized,
// frontTitle? (what the system calls it where the list of windows says something else),
// popup?, unlisted?, unclearAddress?, unlistedAddress?, truncated?, menuMode?, keyTips?, elements: [{ key, role, name, parent?, value?, secure?,
// focused?, checked?, accessKey?, linkScheme?, typedOnly?, gone?, actions?, onPress? }] }, and the scenario { installed,
// displays, hooks }. `popup` is a menu or list drawn on its own over another window, which only a
// point finds, `unlisted` is a window the list of windows leaves out, `unclearAddress` is a page nobody can tell the address of,
// `unlistedAddress` leaves the address out of a listing only, `parent` is another
// element's key, `truncated` says some of the window was left out, `focused` holds until something else takes the keyboard, `typedOnly`
// refuses `setText`, `gone` removes the element once pressed, and `onPress` is a change to the
// screen. Such a change is { frontmost?, apps?, windows? } and replaces those parts whole. `hooks`
// maps an op to { before?, after?, error?, failed?, die?, lost?, garbled?, silent?, owner?, skip?, times? }: a change
// before or after it runs, an error code to answer with instead of running it, one to answer with
// although it ran, an exit, no answer or an unreadable one although it ran, no answer and nothing run, the owner's
// input during it, how many calls to let by first, and how many calls it is for (one). Test-only ops: `__set` applies a change, `__hook` adds hooks, `__screen` reads it back.
import * as NodeReadline from "node:readline";

const scenario = JSON.parse(process.env.FAKE_HOST_HELPER_SCENARIO ?? "{}");
const os = scenario.os ?? "mac";
const screen = scenario.screen ?? { width: 1512, height: 945 };
let apps = scenario.apps ?? [];
let windows = scenario.windows ?? [];
let frontmost = scenario.frontmost ?? null;
let field = scenario.text ?? "Blue";
let cursor = { x: 0, y: 0 };
let watching = false;
const log = [];
const hooks = { ...scenario.hooks };
const snapshots = new Map();
let focus = null;
let selectedAll = false;
let made = 0;

const write = (line) => process.stdout.write(`${JSON.stringify(line)}\n`);
const appById = (id) => apps.find((app) => app.id === id) ?? null;
const windowAt = (x, y) =>
  windows.find((w) => x >= w.x && y >= w.y && x < w.x + w.width && y < w.y + w.height) ?? null;
const info = (w) =>
  w
    ? {
        app: appById(w.appId),
        title: w.frontTitle ?? w.title ?? null,
        ...(w.elevated ? { elevated: true } : {}),
      }
    : { app: null, title: null };
// A 1x1 transparent PNG; the size fields carry the pretend dimensions.
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

const fail = (code, message = "The fake helper refused.") => {
  throw Object.assign(new Error(message), { code });
};
const change = (patch) => {
  if (patch.apps) apps = patch.apps;
  if (patch.windows) windows = patch.windows;
  if (patch.frontmost !== undefined) frontmost = patch.frontmost;
};
const process_ = (request) =>
  apps.find((app) => app.pid === request.pid && app.id === request.appId) ?? fail("not_found");
const frontWindowOf = (appId) => windows.find((w) => w.appId === appId && !w.minimized && !w.popup);
const elementIn = (w, key) => w?.elements?.find((element) => element.key === key);
const isFocused = (element, windowId) =>
  focus
    ? focus.windowId === windowId && focus.key === element.key
    : element.focused === true && frontWindowOf(frontmost)?.windowId === windowId;
const focusedElement = () => {
  const w = focus
    ? windows.find((one) => one.windowId === focus.windowId)
    : frontWindowOf(frontmost);
  return w?.elements?.find((element) => isFocused(element, w.windowId)) ?? null;
};
const seen = (element, windowId, ref) => ({
  ref,
  role: element.role,
  name: element.name,
  bounds: element.bounds ?? { x: 10, y: 10, width: 80, height: 20 },
  enabled: element.enabled ?? true,
  focused: isFocused(element, windowId),
  ...(element.checked === undefined ? {} : { checked: element.checked }),
  ...(element.selected === undefined ? {} : { selected: element.selected }),
  ...(element.expanded === undefined ? {} : { expanded: element.expanded }),
  ...(element.accessKey === undefined ? {} : { accessKey: element.accessKey }),
  ...(element.linkScheme === undefined ? {} : { linkScheme: element.linkScheme }),
  ...(element.secure
    ? { secure: true, actions: [] }
    : {
        ...(element.value === undefined ? {} : { value: element.value }),
        actions: element.actions ?? ["press", "focus"],
      }),
});
/** The live element behind a ref, checked in the order the protocol gives. */
const live = (request, reading = false) => {
  process_(request);
  const kept = snapshots.get(request.snapshot);
  if (!kept || kept.pid !== request.pid) return fail("stale_element");
  const place = kept.refs.get(request.ref);
  const element =
    place &&
    elementIn(
      windows.find((w) => w.windowId === place.windowId),
      place.key,
    );
  if (!element) return fail("stale_element");
  if (element.secure && !reading) return fail("secure_field");
  const { expect } = request;
  if (expect && (expect.role !== element.role || expect.name !== element.name))
    return fail("stale_element");
  return { element, windowId: place.windowId };
};
const same = (text) => text.normalize("NFC").replace(/\r\n?/gu, "\n");
const hands = (request) => {
  switch (request.op) {
    case "elements": {
      const app = process_(request);
      const w = request.windowId
        ? windows.find((one) => one.windowId === request.windowId && one.appId === app.id)
        : frontWindowOf(app.id);
      if (!w) return fail("not_found");
      const words = (request.query ?? "").toLowerCase().split(/\s+/u).filter(Boolean);
      const found = (w.elements ?? []).filter((element) =>
        words.every((word) =>
          `${element.name} ${element.secure ? "" : (element.value ?? "")}`
            .toLowerCase()
            .includes(word),
        ),
      );
      const snapshot = `s${++made}`;
      const refs = new Map();
      const elements = found.slice(0, request.max).map((element, index) => {
        refs.set(`e${index + 1}`, { windowId: w.windowId, key: element.key });
        return seen(element, w.windowId, `e${index + 1}`);
      });
      for (const [index, { parent }] of found.slice(0, request.max).entries()) {
        const holder = found.findIndex(({ key }) => parent !== undefined && key === parent);
        if (holder !== -1 && holder < request.max) elements[index].parent = `e${holder + 1}`;
      }
      snapshots.set(snapshot, { pid: app.pid, refs });
      const mine = [...snapshots].filter(([, kept]) => kept.pid === app.pid);
      if (mine.length > 4) snapshots.delete(mine[0][0]);
      return {
        snapshot,
        title: w.title ?? null,
        ...(w.address && !w.unlistedAddress ? { address: w.address } : {}),
        elements,
        truncated: w.truncated === true || found.length > request.max,
        ...(w.menuMode === undefined ? {} : { menuMode: w.menuMode }),
        ...(w.keyTips === undefined ? {} : { keyTips: w.keyTips }),
      };
    }
    case "element": {
      const { element, windowId } = live(request, true);
      return seen(element, windowId, request.ref);
    }
    case "act": {
      const { element, windowId } = live(request);
      log.push({ act: request.action, key: element.key });
      if (request.action === "focus") focus = { windowId, key: element.key };
      if (request.action === "select") element.selected = true;
      if (request.action === "expand") element.expanded = true;
      if (request.action === "press") {
        if (element.checked !== undefined) element.checked = !element.checked;
        if (element.onPress) change(element.onPress);
        if (element.gone) return { element: null };
      }
      return { element: seen(element, windowId, request.ref) };
    }
    case "setText": {
      const { element, windowId } = live(request);
      if (element.typedOnly) return fail("unsupported");
      if (
        same(element.value ?? "").replace(/\n$/u, "") !== same(request.expected).replace(/\n$/u, "")
      )
        return fail("text_changed");
      log.push({ setText: request.text, key: element.key });
      element.value = element.keeps ?? request.text;
      return seen(element, windowId, request.ref);
    }
    case "menu":
      process_(request);
      log.push({ menu: request.path });
      return {};
    case "assist":
      process_(request);
      log.push({ assist: request.on });
      return { on: request.on && scenario.assist === true };
    case "pageAddress": {
      const app = process_(request);
      if (request.windowId === undefined)
        return { address: frontWindowOf(app.id)?.address ?? null };
      const w = windows.find((one) => one.windowId === request.windowId && one.appId === app.id);
      if (!w) return fail("not_found");
      return w.unclearAddress ? fail("unsupported") : { address: w.address ?? null };
    }
    case "installedApps": {
      const query = (request.query ?? "").toLowerCase();
      const found = (scenario.installed ?? []).filter((app) =>
        app.name.toLowerCase().includes(query),
      );
      return {
        apps: found.map(({ starts: _starts, ...app }) => app),
        truncated: false,
      };
    }
    case "launchApp": {
      const installed = (scenario.installed ?? []).find((app) => app.launchId === request.launchId);
      if (!installed) return fail("not_found");
      log.push({ launch: request.launchId });
      const id = installed.starts?.id ?? installed.appId;
      const app = apps.find((one) => one.id === id) ??
        installed.starts ?? { id, name: installed.name, pid: 900 + apps.length };
      if (!apps.includes(app)) apps = [...apps, app];
      frontmost = app.id;
      return app;
    }
    case "openTarget":
      log.push({ open: request.target, appId: request.appId ?? null });
      if (request.appId) frontmost = request.appId;
      return { app: request.appId ? appById(request.appId) : null };
    case "windows":
      return {
        windows: windows
          .filter((w) => request.appIds.includes(w.appId) && !w.popup && !w.unlisted)
          .map((w) => ({
            windowId: w.windowId,
            appId: w.appId,
            appName: appById(w.appId)?.name ?? w.appId,
            title: w.title ?? null,
            bounds: { x: w.x, y: w.y, width: w.width, height: w.height },
            focused: w.appId === frontmost && w === frontWindowOf(w.appId),
            minimized: w.minimized ?? false,
            pid: appById(w.appId)?.pid ?? 0,
          })),
      };
    case "focusWindow": {
      const app = process_(request);
      const w = windows.find((one) => one.windowId === request.windowId && one.appId === app.id);
      if (!w) return fail("not_found");
      log.push({ focusWindow: w.windowId });
      windows = [w, ...windows.filter((one) => one !== w)];
      delete w.minimized;
      frontmost = app.id;
      return info(w);
    }
    case "displays":
      return { displays: scenario.displays ?? [] };
    default:
      return fail("invalid_request", `Unknown op ${request.op}`);
  }
};
/** What typing does to the field in focus, so a test can read it back. */
const typeInto = (event) => {
  const element = focusedElement();
  if (element?.secure) fail("secure_field");
  if (!element || element.typedOnly !== true) return;
  if (event.type === "text") {
    element.value = `${selectedAll ? "" : (element.value ?? "")}${element.drops ? "" : event.text}`;
    selectedAll = false;
  } else if (event.key === "a" && event.modifiers.length === 1) selectedAll = true;
  else if (["backspace", "delete"].includes(event.key) && selectedAll) {
    element.value = "";
    selectedAll = false;
  }
};

const handle = (request) => {
  switch (request.op) {
    case "hello":
      return { protocol: 1, os, version: "fake", ...(scenario.hands ? { hands: true } : {}) };
    case "configure":
      return {};
    case "permissions":
      return scenario.permissions ?? { accessibility: true, screenRecording: true };
    case "apps":
      return { apps };
    case "focusedText":
      return { target: "field", text: field };
    case "replaceText":
      if (request.target !== "field" || request.expected !== field || frontmost !== request.appId)
        throw Error("stale");
      field = request.text;
      return { target: "field", text: field };
    case "activateApp":
      frontmost = request.appId;
      return info(windows.find((w) => w.appId === frontmost && !w.popup));
    case "frontmost": {
      const w = windows.find((one) => one.appId === frontmost && !one.popup);
      return w ? info(w) : { app: appById(frontmost), title: null };
    }
    case "windowAt":
      return info(windowAt(request.x, request.y));
    case "cursor":
      return cursor;
    case "capture": {
      const display = (scenario.displays ?? []).find((d) => d.displayId === request.displayId);
      if (request.displayId !== undefined && !display) return fail("not_found");
      const whole = display?.bounds ?? screen;
      const region = request.region ?? { width: whole.width, height: whole.height };
      const scale = Math.min(1, request.maxWidth / region.width, request.maxHeight / region.height);
      log.push({
        capture: request.appIds,
        ...(request.displayId ? { displayId: request.displayId } : {}),
        ...(request.displayId && request.region ? { region: request.region } : {}),
      });
      return {
        mimeType: "image/png",
        dataBase64: PNG,
        width: Math.round(region.width * scale),
        height: Math.round(region.height * scale),
        screenWidth: whole.width,
        screenHeight: whole.height,
        ...(display ? { screenX: whole.x, screenY: whole.y } : {}),
      };
    }
    case "input": {
      const event = request.event;
      if (event.type === "text" || event.type === "key") typeInto(event);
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
      if (scenario.frontmostAfterInput) frontmost = scenario.frontmostAfterInput;
      if (watching && scenario.ownerAfterInput) {
        write({ event: "input", input: scenario.ownerAfterInput });
      }
      return {};
    }
    case "watch":
      watching = request.on;
      log.push({ watch: request.on });
      return {};
    case "__log":
      return { log };
    case "__owner":
      if (watching) write({ event: "input", input: request.input });
      return {};
    case "__set":
      change(request.change);
      return {};
    case "__hook":
      Object.assign(hooks, request.hooks);
      return {};
    case "__screen":
      return { apps, windows, frontmost };
    default:
      if (!scenario.hands) return fail("invalid_request", `Unknown op ${request.op}`);
      return hands(request);
  }
};
/** Runs one request with whatever the scenario says happens around it, once. */
const answer = (request) => {
  const hook = hooks[request.op];
  if (!hook) return handle(request);
  if (hook.skip > 0) {
    hook.skip -= 1;
    return handle(request);
  }
  if (hook.times > 1) hook.times -= 1;
  else delete hooks[request.op];
  if (hook.before) change(hook.before);
  if (hook.error) return fail(hook.error);
  if (hook.silent) return undefined;
  const result = handle(request);
  if (hook.after) change(hook.after);
  if (hook.owner && watching) write({ event: "input", input: hook.owner });
  // The action went through and nobody hears about it.
  if (hook.die) process.exit(1);
  if (hook.lost) return undefined;
  if (hook.garbled) return { nonsense: true };
  if (hook.failed) return fail(hook.failed);
  return result;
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
    const result = answer(request);
    if (result !== undefined) write({ id: request.id, ok: true, result });
  } catch (error) {
    write({
      id: request.id,
      ok: false,
      error: { code: error.code ?? "input_failed", message: error.message },
    });
  }
});
