import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * An agent's own computer: a desktop container on the server, one per agent. See
 * docs/operations/agent-computers.md for how it is isolated.
 */

const AgentIdField = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240));

/**
 * `absent`: never started, or removed. `stopped`: its disk is kept and it starts again on use.
 * `starting`: the container runs but the desktop is not answering yet. `unhealthy`: the container
 * runs and the desktop stopped answering.
 */
export const ComputerState = Schema.Literals([
  "absent",
  "stopped",
  "starting",
  "running",
  "unhealthy",
]);
export type ComputerState = typeof ComputerState.Type;

/**
 * `dataset`: the computer has its own storage with its own quota. `shared`: it uses a folder in
 * the shared storage, capped only by the shared quota.
 */
export const ComputerStorage = Schema.Literals(["dataset", "shared"]);
export type ComputerStorage = typeof ComputerStorage.Type;

/** The one computer every thread shares when `director2.sharedBrowser` is on. */
export const SHARED_BROWSER_AGENT_ID = "shared-browser";
export const SHARED_BROWSER_TITLE = "Shared browser";

export const ComputerStatus = Schema.Struct({
  agentId: AgentIdField,
  /** Names the container, its folders and, for `dataset` storage, its ZFS dataset. */
  computerId: Schema.String,
  /** What to call it: the thread it belongs to, or the shared browser. Absent for saved agents. */
  title: Schema.optional(Schema.String),
  state: ComputerState,
  storage: Schema.NullOr(ComputerStorage),
  /** ISO time of the last agent action or live view; idle computers stop after 30 minutes. */
  lastActiveAt: Schema.NullOr(Schema.String),
  /** Someone took control in the live view; agent actions are refused until they hand it back. */
  humanInControl: Schema.Boolean,
  viewers: Schema.Int,
});
export type ComputerStatus = typeof ComputerStatus.Type;

/** One call for the Computers view: read the list, or start or stop one and read it back. */
export const ComputerCommand = Schema.Union([
  Schema.TaggedStruct("list", {}),
  Schema.TaggedStruct("start", { agentId: AgentIdField }),
  Schema.TaggedStruct("stop", { agentId: AgentIdField }),
]);
export type ComputerCommand = typeof ComputerCommand.Type;

export const ComputerListResult = Schema.Struct({
  /** False until the owner turns on agent computers (Director 2.0 switches). */
  enabled: Schema.Boolean,
  /** Null when podman and the storage folder are in place; otherwise what the owner needs to do. */
  setupNeeded: Schema.NullOr(Schema.String),
  maxRunning: Schema.Int,
  computers: Schema.Array(ComputerStatus),
});
export type ComputerListResult = typeof ComputerListResult.Type;

/**
 * A cookie from the owner's own browser on its way into the shared browser, in the shape the
 * desktop app reads it. The value decodes to a Redacted so it never prints in a log or an error.
 */
export const SharedBrowserCookie = Schema.Struct({
  url: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)),
  name: Schema.String.check(Schema.isMaxLength(4096)),
  value: Schema.Redacted(Schema.String.check(Schema.isMaxLength(8192))),
  /** Set only for a domain cookie (leading dot); absent for a host-only cookie. */
  domain: Schema.optional(Schema.String.check(Schema.isMaxLength(255))),
  path: Schema.String.check(Schema.isMaxLength(1024)),
  secure: Schema.Boolean,
  httpOnly: Schema.Boolean,
  sameSite: Schema.Literals(["unspecified", "no_restriction", "lax", "strict"]),
  /** Seconds since the UNIX epoch; absent for a session cookie. */
  expirationDate: Schema.optional(Schema.Number),
});
export type SharedBrowserCookie = typeof SharedBrowserCookie.Type;

/**
 * The owner brings sign-ins for the sites they picked into the shared browser. Owner-only on the
 * server. `includeGoogleAccount` is the owner's separate tick for the Google account; without it
 * no google.com cookie is accepted.
 */
export const ComputerImportSignInsInput = Schema.Struct({
  sites: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(253))).check(
    Schema.isMaxLength(50),
  ),
  includeGoogleAccount: Schema.Boolean,
  cookies: Schema.Array(SharedBrowserCookie).check(Schema.isMaxLength(5000)),
});
export type ComputerImportSignInsInput = typeof ComputerImportSignInsInput.Type;

/**
 * What the shared browser shows for a site after its tab reloaded. `sign_in_page`: the page still
 * asks for a password, a code, or is a sign-in address. `no_sign_in_form`: none of that, which
 * usually means signed in. `unknown`: the page did not load in time.
 */
export const SignInPageState = Schema.Literals(["no_sign_in_form", "sign_in_page", "unknown"]);
export type SignInPageState = typeof SignInPageState.Type;

export const ComputerImportSignInsSiteResult = Schema.Struct({
  site: Schema.String,
  imported: Schema.Int,
  skipped: Schema.Int,
  page: SignInPageState,
  pageTitle: Schema.optional(Schema.String),
});
export type ComputerImportSignInsSiteResult = typeof ComputerImportSignInsSiteResult.Type;

export const ComputerImportSignInsResult = Schema.Struct({
  sites: Schema.Array(ComputerImportSignInsSiteResult),
});
export type ComputerImportSignInsResult = typeof ComputerImportSignInsResult.Type;

export const ComputerErrorReason = Schema.Literals([
  /** Agent computers are switched off. */
  "disabled",
  /** podman is missing, or the storage folders are not set up. */
  "setup_needed",
  /** The storage or socket folders could be read by other users; nothing starts until fixed. */
  "storage_unsafe",
  /** The most computers allowed are already running. */
  "at_capacity",
  "not_running",
  "start_failed",
  /** The desktop inside did not answer. */
  "unreachable",
  "invalid_request",
]);
export type ComputerErrorReason = typeof ComputerErrorReason.Type;

export class ComputerError extends Schema.TaggedError<ComputerError>()("ComputerError", {
  reason: ComputerErrorReason,
  message: TrimmedNonEmptyString,
}) {}

/** Path of an agent computer's live view WebSocket (RFB frames, for noVNC). */
export const computerLiveViewPath = (agentId: string) =>
  `/api/computers/${encodeURIComponent(agentId)}/rfb`;
export const COMPUTER_LIVE_VIEW_ROUTE = "/api/computers/:agentId/rfb";
/**
 * The live view's socket closes with this when a viewer asked for the control they had before a
 * dropped connection and it is no longer theirs. They can still watch, or take control anew.
 */
export const COMPUTER_CONTROL_NOT_RETURNED_CLOSE_CODE = 4409;

export const COMPUTER_CLIPBOARD_MAX_TEXT_BYTES = 2 * 1024 * 1024;
export const COMPUTER_CLIPBOARD_MAX_IMAGE_BYTES = 16 * 1024 * 1024;

export const ComputerClipboardContent = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("empty"),
    hash: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("text"),
    text: Schema.String,
    hash: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("image"),
    mimeType: Schema.Literal("image/png"),
    imagePngBase64: Schema.String,
    hash: Schema.String,
  }),
]);
export type ComputerClipboardContent = typeof ComputerClipboardContent.Type;

export const ComputerClipboardWriteInput = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("text"),
    text: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("image"),
    imagePngBase64: Schema.String,
  }),
]);
export type ComputerClipboardWriteInput = typeof ComputerClipboardWriteInput.Type;

export const ComputerClipboardWriteResult = Schema.Struct({
  hash: Schema.String,
});
export type ComputerClipboardWriteResult = typeof ComputerClipboardWriteResult.Type;

/** Path of an agent computer's clipboard sync HTTP endpoint (GET / POST). */
export const computerClipboardPath = (agentId: string) =>
  `/api/computers/${encodeURIComponent(agentId)}/clipboard`;
export const COMPUTER_CLIPBOARD_ROUTE = "/api/computers/:agentId/clipboard";
