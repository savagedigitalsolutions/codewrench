import * as Schema from "effect/Schema";

import { ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ComputerAction, ComputerActionResult } from "./computerActions.ts";
import { HostHandsAction, HostHandsResult, HostWindowId } from "./hostHands.ts";

/**
 * Control of the owner's own Mac or Windows PC by an agent (`host_computer`). The desktop app
 * advertises itself on its preview automation connection, the server routes the agent's action
 * to it, and the desktop app decides: it asks the owner in a native dialog, shows a banner while
 * an agent is in control, checks the block list before every action and stops on the owner's
 * own mouse or keyboard. The server never drives the PC directly.
 */
export const HOST_COMPUTER_PROTOCOL_VERSION = 1;
/** Request ids the host computer broker issues, so responses on the shared channel find it. */
export const HOST_COMPUTER_REQUEST_ID_PREFIX = "host-";
export const HOST_COMPUTER_DEFAULT_SESSION_MINUTES = 15;
const HOST_COMPUTER_MAX_SESSION_MINUTES = 60;

export const HostComputerOs = Schema.Literals(["mac", "windows"]);
export type HostComputerOs = typeof HostComputerOs.Type;

const Label = Schema.String.check(Schema.isMaxLength(256));
export const HostComputerDeviceId = TrimmedNonEmptyString.check(Schema.isMaxLength(64));
export type HostComputerDeviceId = typeof HostComputerDeviceId.Type;

/** What a desktop app that can be driven says about itself when it connects. */
export const HostComputerDescriptor = Schema.Struct({
  deviceId: HostComputerDeviceId,
  deviceName: Label,
  os: HostComputerOs,
  protocol: Schema.Int,
  /**
   * What this app's build can do beyond protocol 1. Unknown names are ignored, and an action
   * whose capability is missing is refused by the server instead of failing in an older app.
   * The app lists one only when it can do all of it, with the helper it runs.
   */
  capabilities: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(64))).check(Schema.isMaxLength(32)),
  ),
});
export type HostComputerDescriptor = typeof HostComputerDescriptor.Type;

/** Named elements, windows, displays, launching and files (`HostHandsAction`). */
export const HOST_COMPUTER_HANDS_CAPABILITY = "hands";
/**
 * The app reads `askFirst` on a request. One that does not would drop the field and act without
 * asking, so the server sends it only to an app that lists this.
 */
export const HOST_COMPUTER_ASK_FIRST_CAPABILITY = "ask_first";

/** Actions on the control session itself, alongside the shared screen actions. */
export const HostComputerSessionAction = Schema.Union([
  /** The running apps a session could include. Blocked apps are left out. */
  Schema.TaggedStruct("list_apps", {}),
  /** Asks the owner, in a dialog on that computer, to let this agent use these apps for a while. */
  Schema.TaggedStruct("start_session", {
    purpose: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
    apps: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(12),
    ),
    minutes: Schema.optionalKey(
      Schema.Int.check(
        Schema.isBetween({ minimum: 1, maximum: HOST_COMPUTER_MAX_SESSION_MINUTES }),
      ),
    ),
  }),
  Schema.TaggedStruct("session_status", {}),
  Schema.TaggedStruct("end_session", {}),
]);
export type HostComputerSessionAction = typeof HostComputerSessionAction.Type;

const appId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
const plainText = Schema.String.check(Schema.isMaxLength(16000));
export const HostComputerSemanticAction = Schema.Union([
  Schema.TaggedStruct("activate_app", { appId }),
  Schema.TaggedStruct("replace_focused_text", { appId, expected: plainText, text: plainText }),
  Schema.TaggedStruct("undo_focused_edit", { appId }),
]);
export type HostComputerSemanticAction = typeof HostComputerSemanticAction.Type;
export const HostComputerAction = Schema.Union([
  ComputerAction,
  HostComputerSessionAction,
  HostComputerSemanticAction,
  HostHandsAction,
]);
export type HostComputerAction = typeof HostComputerAction.Type;

/**
 * Asks the owner on their computer before this action, whether or not the app would have asked by
 * itself. It only adds that question. It is never the owner's yes, takes no question away and
 * opens nothing that is blocked, so leaving it out is the only other choice: there is no "false".
 * A model may still write one, so the tool reads it as left out.
 */
export const HostComputerAskFirst = Schema.Literal(true);

const ASKABLE: ReadonlySet<HostComputerAction["_tag"]> = new Set([
  "left_click",
  "right_click",
  "middle_click",
  "double_click",
  "triple_click",
  "left_click_drag",
  "left_mouse_down",
  "scroll",
  "type",
  "key",
  "hold_key",
  "activate_app",
  "replace_focused_text",
  "undo_focused_edit",
  "press_element",
  "set_element_text",
  "choose_menu",
  "launch_app",
  "open_target",
  "focus_window",
  "move_file",
  "trash_file",
  "undo_last",
] as const);
/**
 * Whether `askFirst` goes with an action. Not with one that changes nothing, with the session
 * itself, or with `left_mouse_up`: the button is down by then. An action missing from the list is
 * refused with `askFirst` rather than done without the question.
 */
export const canAskFirst = (action: HostComputerAction): boolean => ASKABLE.has(action._tag);

export const HostComputerApp = Schema.Struct({
  /** Bundle identifier on a Mac, executable name on Windows. */
  id: Label,
  name: Label,
});
export type HostComputerApp = typeof HostComputerApp.Type;

export const HostComputerSessionState = Schema.Literals(["none", "asking", "active", "paused"]);
export type HostComputerSessionState = typeof HostComputerSessionState.Type;

export const HostComputerResult = Schema.Union([
  ComputerActionResult,
  Schema.TaggedStruct("apps", {
    apps: Schema.Array(HostComputerApp),
    /** For spoken commands only: the app in front, when it is one of `apps`. */
    front: Schema.optionalKey(Label),
    /** Only when the request asked with `frontWindow`: the window of `front` with the keyboard. */
    frontWindow: Schema.optionalKey(HostWindowId),
  }),
  Schema.TaggedStruct("session", {
    state: HostComputerSessionState,
    /** Whether this session belongs to the agent that asked. */
    yours: Schema.Boolean,
    /** For spoken commands only: it is not theirs, and belongs to the agent of the same thread. */
    sameThread: Schema.optionalKey(Schema.Boolean),
    apps: Schema.Array(Label),
    endsAt: Schema.optionalKey(Schema.String),
    /** Set after the owner pressed the kill shortcut: no session can start before then. */
    blockedUntil: Schema.optionalKey(Schema.String),
    message: Schema.String.check(Schema.isMaxLength(2_000)),
  }),
  HostHandsResult,
]);
export type HostComputerResult = typeof HostComputerResult.Type;

export const HostComputerRequester = Schema.Struct({
  threadId: ThreadId,
  /** The agent's name, or the conversation title when no agent owns the thread. */
  label: Label,
  /**
   * Who set this work going: `owner` or `automation`. Set by the server, never by the agent.
   * Read it with `isStartedByOwner`, which counts a missing or unknown value as automation.
   */
  startedBy: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  /**
   * With `start_session` in a run the owner started: when they last wrote to it (ISO, server
   * time). Saved trust needs it to be later than the owner's last Stop; missing means ask.
   */
  ownerMessageAt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  /**
   * The server's time as it sent this request (ISO), so that the desktop app can place a Stop in
   * that server's time. Saved trust needs it; missing means ask.
   */
  sentAt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  /**
   * The owner's own spoken command, sent for this thread without its agent. Set by the server,
   * never by the agent. Its session is not the agent's, and the agent's is not its own.
   */
  byVoice: Schema.optionalKey(Schema.Boolean),
});
export type HostComputerRequester = typeof HostComputerRequester.Type;

/**
 * Whether the owner's saved trust on their computer may stand in for the dialog. This is the word
 * of whichever server sent the request, so it counts only together with that trust: the desktop
 * app keeps the environment it was granted for, and asks for a request from any other.
 */
export const isStartedByOwner = (requester: HostComputerRequester): boolean =>
  requester.startedBy === "owner";

/** One routed action, sent to the desktop app over its preview automation stream. */
export const HostComputerRequest = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  requester: HostComputerRequester,
  action: HostComputerAction,
  /** Only to an app that lists `HOST_COMPUTER_ASK_FIRST_CAPABILITY`. */
  askFirst: Schema.optionalKey(HostComputerAskFirst),
  /**
   * With `end_session`: the owner said stop, so it counts as their Stop on that computer. It also
   * takes back a control request that is still on screen. An older app ends the session only.
   */
  ownerStop: Schema.optionalKey(Schema.Literal(true)),
  /**
   * With `list_apps` of a spoken command: also say which window is in front. Asked for on its own,
   * as looking through the windows can take a second. An older app leaves the answer out.
   */
  frontWindow: Schema.optionalKey(Schema.Literal(true)),
  timeoutMs: Schema.Int.check(Schema.isGreaterThan(0)),
});
export type HostComputerRequest = typeof HostComputerRequest.Type;

const HOST_CONTROL_AUDIT_KINDS = [
  "session_requested",
  "session_approved",
  "session_denied",
  "session_paused",
  "session_resumed",
  "session_ended",
  "action",
  "action_refused",
] as const;
export const HostControlAuditKind = Schema.Literals(HOST_CONTROL_AUDIT_KINDS);
export type HostControlAuditKind = typeof HostControlAuditKind.Type;

/**
 * One line of the audit trail, written by the desktop app as it happens and stored by the
 * server. Typed text is never recorded, only its length, and screenshots only as a hash.
 * For work by name it records the action, the app, the element's role and the outcome: never a
 * name, value, title, search, address or path, which can all be someone's private words.
 */
export const HostControlAuditEntry = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  at: Schema.String.check(Schema.isMaxLength(40)),
  kind: HostControlAuditKind,
  sessionId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  threadId: Schema.optionalKey(ThreadId),
  action: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  x: Schema.optionalKey(Schema.Int),
  y: Schema.optionalKey(Schema.Int),
  app: Schema.optionalKey(Label),
  screenshotSha256: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  detail: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
});
export type HostControlAuditEntry = typeof HostControlAuditEntry.Type;

export const HostControlAuditBatch = Schema.Array(HostControlAuditEntry).check(
  Schema.isMaxLength(50),
);

/** What the desktop app answers to a `HostComputerRequest`, carried as the response's result. */
export const HostComputerReply = Schema.Struct({
  result: HostComputerResult,
  audit: HostControlAuditBatch,
});
export type HostComputerReply = typeof HostComputerReply.Type;

/** `host_computer` input: one action, on one of the owner's computers. */
export const HostComputerToolInput = Schema.Struct({
  operationId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  device: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(128)).annotate({
      description:
        'Which computer: "mac", "windows", a device id or its name from list_devices. Omit when only one is connected.',
    }),
  ),
  action: Schema.Union([Schema.TaggedStruct("list_devices", {}), HostComputerAction]),
  askFirst: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Set to true to have the owner asked on that computer before this action. Leave it out otherwise: false is the same as leaving it out and turns no question off.",
    }),
  ),
});
export type HostComputerToolInput = typeof HostComputerToolInput.Type;

export const HostComputerDevice = Schema.Struct({
  deviceId: HostComputerDeviceId,
  deviceName: Label,
  os: HostComputerOs,
  /** False while the owner has this kind of computer switched off in Settings. */
  enabled: Schema.Boolean,
});
export type HostComputerDevice = typeof HostComputerDevice.Type;

export const HostComputerToolResult = Schema.Union([
  HostComputerResult,
  Schema.TaggedStruct("devices", { devices: Schema.Array(HostComputerDevice) }),
]);
export type HostComputerToolResult = typeof HostComputerToolResult.Type;

export class HostComputerError extends Schema.TaggedError<HostComputerError>()(
  "HostComputerError",
  { message: Schema.String },
) {}
