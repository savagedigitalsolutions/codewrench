import * as Schema from "effect/Schema";

import { ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ComputerAction, ComputerActionResult } from "./computerActions.ts";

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
});
export type HostComputerDescriptor = typeof HostComputerDescriptor.Type;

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

export const HostComputerAction = Schema.Union([ComputerAction, HostComputerSessionAction]);
export type HostComputerAction = typeof HostComputerAction.Type;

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
  Schema.TaggedStruct("apps", { apps: Schema.Array(HostComputerApp) }),
  Schema.TaggedStruct("session", {
    state: HostComputerSessionState,
    /** Whether this session belongs to the agent that asked. */
    yours: Schema.Boolean,
    apps: Schema.Array(Label),
    endsAt: Schema.optionalKey(Schema.String),
    /** Set after the owner pressed the kill shortcut: no session can start before then. */
    blockedUntil: Schema.optionalKey(Schema.String),
    message: Schema.String.check(Schema.isMaxLength(2_000)),
  }),
]);
export type HostComputerResult = typeof HostComputerResult.Type;

export const HostComputerRequester = Schema.Struct({
  threadId: ThreadId,
  /** The agent's name, or the conversation title when no agent owns the thread. */
  label: Label,
});
export type HostComputerRequester = typeof HostComputerRequester.Type;

/** One routed action, sent to the desktop app over its preview automation stream. */
export const HostComputerRequest = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  requester: HostComputerRequester,
  action: HostComputerAction,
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
  device: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(128)).annotate({
      description:
        'Which computer: "mac", "windows", a device id or its name from list_devices. Omit when only one is connected.',
    }),
  ),
  action: Schema.Union([Schema.TaggedStruct("list_devices", {}), HostComputerAction]),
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
