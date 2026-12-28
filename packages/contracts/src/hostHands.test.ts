import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  canAskFirst,
  HostComputerAction,
  HostComputerRequest,
  HostComputerRequester,
  HostComputerToolInput,
  isStartedByOwner,
} from "./hostComputer.ts";
import {
  HOST_ELEMENTS_TEXT_TOTAL_MAX,
  HOST_HANDS_ACTION_TAGS,
  HostElement,
  HostElementSnapshot,
  isHostHandsAction,
} from "./hostHands.ts";

const decodes = (schema: Schema.Codec<unknown, unknown>, value: unknown) =>
  Schema.decodeUnknownOption(schema)(value)._tag === "Some";

const field = {
  ref: "e1",
  role: "text_field",
  name: "Password",
  bounds: { x: 0, y: 0, width: 10, height: 10 },
  enabled: true,
  focused: true,
  actions: ["focus"],
};

describe("working by name", () => {
  it("refuses a password field that carries a value or offers an action", () => {
    const secure = { ...field, secure: true, actions: [] };
    expect(decodes(HostElement, secure)).toBe(true);
    expect(decodes(HostElement, { ...field, secure: true })).toBe(false);
    expect(decodes(HostElement, { ...field, value: "Ada" })).toBe(true);
    expect(decodes(HostElement, { ...secure, value: "hunter2" })).toBe(false);
    expect(decodes(HostElement, { ...secure, value: "" })).toBe(false);
    expect(decodes(HostElement, { ...secure, valueLength: 7 })).toBe(false);
  });

  it("bounds the text of a whole listing", () => {
    const listing = (count: number) => ({
      snapshot: "s1",
      title: null,
      truncated: false,
      elements: Array.from({ length: count }, () => ({
        ...field,
        name: "",
        value: "a".repeat(1000),
      })),
    });
    const most = HOST_ELEMENTS_TEXT_TOTAL_MAX / 1000;
    expect(decodes(HostElementSnapshot, listing(most))).toBe(true);
    expect(decodes(HostElementSnapshot, listing(most + 1))).toBe(false);
  });

  it("refuses a cut value that claims to be no longer than what is given", () => {
    const listing = (extra: object) => ({
      snapshot: "s1",
      title: null,
      truncated: false,
      elements: [{ ...field, ...extra }],
    });
    expect(decodes(HostElementSnapshot, listing({ value: "Ada", valueLength: 4 }))).toBe(true);
    expect(decodes(HostElementSnapshot, listing({ value: "Ada", valueLength: 3 }))).toBe(false);
    expect(decodes(HostElementSnapshot, listing({ valueLength: 4 }))).toBe(false);
  });

  it("tells the new actions from the ones every app version understands", () => {
    const actions = [
      { _tag: "list_elements", appId: "com.apple.Notes" },
      { _tag: "read_element", snapshot: "s1", ref: "e1" },
      { _tag: "press_element", snapshot: "s1", ref: "e1" },
      { _tag: "set_element_text", snapshot: "s1", ref: "e1", text: "Hi" },
      { _tag: "choose_menu", appId: "com.apple.Notes", path: ["File", "New Note"] },
      { _tag: "list_installed_apps" },
      { _tag: "launch_app", launchId: "com.apple.Notes" },
      { _tag: "open_target", target: "https://example.com/" },
      { _tag: "list_windows" },
      { _tag: "focus_window", windowId: "w1" },
      { _tag: "list_displays" },
      { _tag: "capture_display", displayId: "d1" },
      { _tag: "move_file", from: "/a", to: "/b" },
      { _tag: "trash_file", path: "/a" },
      { _tag: "undo_last" },
    ];
    expect(actions.map((action) => action._tag).toSorted()).toEqual(
      [...HOST_HANDS_ACTION_TAGS].toSorted(),
    );
    for (const action of actions) {
      const decoded = Schema.decodeUnknownSync(HostComputerAction)(action);
      expect(isHostHandsAction(decoded), action._tag).toBe(true);
    }
    for (const action of [{ _tag: "screenshot" }, { _tag: "activate_app", appId: "a" }])
      expect(isHostHandsAction(Schema.decodeUnknownSync(HostComputerAction)(action))).toBe(false);
  });

  it("counts anything but the owner's own request as automation", () => {
    const requester = { threadId: "thread-1", label: "Director" };
    const started = (extra: object) =>
      isStartedByOwner(Schema.decodeUnknownSync(HostComputerRequester)({ ...requester, ...extra }));
    expect(started({ startedBy: "owner" })).toBe(true);
    expect(started({})).toBe(false);
    expect(started({ startedBy: "automation" })).toBe(false);
    expect(started({ startedBy: "something_later" })).toBe(false);
  });
});

describe("asking the owner first", () => {
  it("is on or absent for the computer, and a tool call may also say no", () => {
    const action = { _tag: "left_click", at: { x: 1, y: 1 } };
    const request = {
      requestId: "request-1",
      requester: { threadId: "thread-1", label: "Director" },
      action,
      timeoutMs: 30_000,
    };
    const read = Schema.decodeUnknownSync(HostComputerRequest);
    const readTool = Schema.decodeUnknownSync(HostComputerToolInput);
    expect(read({ ...request, askFirst: true }).askFirst).toBe(true);
    expect(read(request)).not.toHaveProperty("askFirst");
    expect(readTool({ action, askFirst: true }).askFirst).toBe(true);
    expect(readTool({ action, askFirst: false }).askFirst).toBe(false);
    expect(() => read({ ...request, askFirst: false })).toThrow();
    for (const askFirst of ["true", 1, null]) {
      expect(() => read({ ...request, askFirst })).toThrow();
      expect(() => readTool({ action, askFirst })).toThrow();
    }
  });

  it("goes with what changes something and with nothing else", () => {
    const at = { x: 1, y: 1 };
    const asked: ReadonlyArray<HostComputerAction> = [
      { _tag: "left_click", at },
      { _tag: "scroll", at, direction: "down", amount: 1 },
      { _tag: "type", text: "a" },
      { _tag: "key", combo: "ctrl+s" },
      { _tag: "press_element", snapshot: "s1", ref: "e1" },
      { _tag: "choose_menu", appId: "com.apple.Notes", path: ["File", "Save"] },
      { _tag: "open_target", target: "/Users/me/page.html" },
      { _tag: "undo_last" },
    ];
    const never: ReadonlyArray<HostComputerAction> = [
      { _tag: "screenshot" },
      { _tag: "cursor_position" },
      { _tag: "mouse_move", at },
      { _tag: "left_mouse_up" },
      { _tag: "list_displays" },
      { _tag: "start_session", purpose: "Work", apps: ["Safari"] },
      { _tag: "end_session" },
    ];
    expect(asked.filter((action) => !canAskFirst(action))).toEqual([]);
    expect(never.filter(canAskFirst)).toEqual([]);
  });
});
