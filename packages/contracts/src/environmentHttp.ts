import * as Effect from "effect/Effect";
import { DictationPolishInput, DictationPolishResult } from "./dictationPolish.ts";
import { AccountSyncExportRequest, AccountSyncSnapshot, AccountSyncResult } from "./accountSync.ts";
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as HttpApi from "effect/unstable/httpapi/HttpApi";
import * as HttpApiEndpoint from "effect/unstable/httpapi/HttpApiEndpoint";
import * as HttpApiGroup from "effect/unstable/httpapi/HttpApiGroup";
import * as HttpApiMiddleware from "effect/unstable/httpapi/HttpApiMiddleware";
import * as HttpApiSchema from "effect/unstable/httpapi/HttpApiSchema";
import * as HttpServerRespondable from "effect/unstable/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/unstable/http/HttpServerResponse";

import {
  AuthAccessTokenResult,
  AuthBrowserSessionRequest,
  AuthBrowserSessionResult,
  AuthLogoutResult,
  AuthClientSession,
  AuthCreatePairingCredentialInput,
  AuthPairingCredentialResult,
  AuthPairingLink,
  AuthRevokeClientSessionInput,
  AuthRevokePairingLinkInput,
  AuthEnvironmentScope,
  AuthTokenExchangeRequest,
  AuthSessionState,
  AuthWebSocketTicketResult,
  ServerAuthSessionMethod,
} from "./auth.ts";
import {
  ExecutionEnvironmentDescriptor,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
} from "./environment.ts";
import {
  DpopFailureReason,
  AuthSessionId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadBoundedSnapshot,
  OrchestrationV2ThreadDetailSnapshot,
  OrchestrationV2ThreadHistoryPage,
} from "./orchestrationV2.ts";
import {
  ModelShareCreateInput,
  ModelShareCreateResult,
  ModelShareRevokeInput,
  ModelShareRevokeResult,
  ModelShareSnapshot,
} from "./modelShare.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { Project, ProjectMutation, ProjectSnapshot } from "./project.ts";
import { DirectorBoardWire, DirectorEventsPageWire } from "./directorBoard.ts";
import { HostComputerDeviceId } from "./hostComputer.ts";
import { RelayApnsEnvironment } from "./relay.ts";
import { ReviewDiffPreviewResult } from "./review.ts";
import {
  PullRequestDiffInput,
  PullRequestDiffResult,
  PullRequestOperationError,
  PullRequestUnavailableError,
} from "./pullRequest.ts";
import {
  RelayCloudEnvironmentHealthRequest,
  RelayCloudMintCredentialRequest,
  RelayEnvironmentConfigRequest,
  RelayEnvironmentHealthResponse,
  RelayEnvironmentLinkProof,
  RelayEnvironmentMintResponse,
  RelayLinkProofRequest,
} from "./relay.ts";

const OptionalBearerHeaders = Schema.Struct({
  authorization: Schema.optionalKey(Schema.String),
  dpop: Schema.optionalKey(Schema.String),
});

const OrchestrationProtocolHeaders = Schema.Struct({
  authorization: Schema.optionalKey(Schema.String),
  dpop: Schema.optionalKey(Schema.String),
  [ORCHESTRATION_PROTOCOL_HEADER]: Schema.Literal(ORCHESTRATION_PROTOCOL_VERSION_TEXT),
});

const OptionalDpopProofHeaders = Schema.Struct({
  dpop: Schema.optionalKey(Schema.String),
});

export const EnvironmentRequestInvalidReason = Schema.Literals([
  "invalid_scope",
  "scope_not_granted",
  "invalid_command",
  "invalid_history_cursor",
  "provider_not_shareable",
  "model_share_email_invalid",
  "model_share_sign_in_required",
  "model_share_email_limit",
  "model_share_email_unavailable",
]);
export type EnvironmentRequestInvalidReason = typeof EnvironmentRequestInvalidReason.Type;

export const EnvironmentAuthInvalidReason = Schema.Literals([
  "missing_credential",
  "invalid_credential",
]);
export type EnvironmentAuthInvalidReason = typeof EnvironmentAuthInvalidReason.Type;

/** Why a pairing code was refused, when the server can tell. */
export const PairingFailureReason = Schema.Literals(["expired", "used", "revoked"]);
export type PairingFailureReason = typeof PairingFailureReason.Type;

export const EnvironmentOperationForbiddenReason = Schema.Literals([
  "current_session_revoke_not_allowed",
]);
export type EnvironmentOperationForbiddenReason = typeof EnvironmentOperationForbiddenReason.Type;

export const EnvironmentInternalErrorReason = Schema.Literals([
  "bootstrap_validation_failed",
  "browser_session_issuance_failed",
  "browser_session_cookie_failed",
  "access_token_issuance_failed",
  "websocket_ticket_issuance_failed",
  "pairing_credential_issuance_failed",
  "pairing_links_load_failed",
  "pairing_link_revoke_failed",
  "client_sessions_load_failed",
  "client_session_revoke_failed",
  "model_shares_failed",
  "project_snapshot_failed",
  "project_mutation_failed",
  "orchestration_snapshot_failed",
  "orchestration_thread_snapshot_failed",
  "orchestration_thread_bounded_snapshot_failed",
  "orchestration_thread_history_failed",
  "director_read_failed",
  "internal_error",
]);
export type EnvironmentInternalErrorReason = typeof EnvironmentInternalErrorReason.Type;

export class EnvironmentRequestInvalidError extends Schema.TaggedError<EnvironmentRequestInvalidError>()(
  "EnvironmentRequestInvalidError",
  {
    code: Schema.Literal("invalid_request"),
    reason: EnvironmentRequestInvalidReason,
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 400 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(EnvironmentRequestInvalidError)(this, { status: 400 });
  }

  override get message(): string {
    return `The environment rejected the request (${this.reason}).`;
  }
}

export class EnvironmentAuthInvalidError extends Schema.TaggedError<EnvironmentAuthInvalidError>()(
  "EnvironmentAuthInvalidError",
  {
    code: Schema.Literal("auth_invalid"),
    reason: EnvironmentAuthInvalidReason,
    // Older servers do not send a DPoP failure category.
    dpopFailureReason: Schema.optionalKey(DpopFailureReason),
    // Older servers report every refused pairing code the same way.
    pairingFailureReason: Schema.optionalKey(PairingFailureReason),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 401 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(EnvironmentAuthInvalidError)(this, { status: 401 });
  }

  override get message(): string {
    return `The environment rejected this client's credentials (${this.reason}).`;
  }
}

export class EnvironmentScopeRequiredError extends Schema.TaggedError<EnvironmentScopeRequiredError>()(
  "EnvironmentScopeRequiredError",
  {
    code: Schema.Literal("insufficient_scope"),
    requiredScope: AuthEnvironmentScope,
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 403 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(EnvironmentScopeRequiredError)(this, { status: 403 });
  }

  override get message(): string {
    return `This request needs the ${this.requiredScope} scope, which this client does not have.`;
  }
}

export class EnvironmentOperationForbiddenError extends Schema.TaggedError<EnvironmentOperationForbiddenError>()(
  "EnvironmentOperationForbiddenError",
  {
    code: Schema.Literal("operation_forbidden"),
    reason: EnvironmentOperationForbiddenReason,
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 403 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(EnvironmentOperationForbiddenError)(this, { status: 403 });
  }

  override get message(): string {
    return `The environment refused this operation (${this.reason}).`;
  }
}

export class EnvironmentInternalError extends Schema.TaggedError<EnvironmentInternalError>()(
  "EnvironmentInternalError",
  {
    code: Schema.Literal("internal_error"),
    reason: EnvironmentInternalErrorReason,
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 500 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(EnvironmentInternalError)(this, { status: 500 });
  }

  override get message(): string {
    return `The environment failed to answer this request (${this.reason}).`;
  }
}

export const EnvironmentResourceNotFoundReason = Schema.Literals(["thread_not_found"]);
export type EnvironmentResourceNotFoundReason = typeof EnvironmentResourceNotFoundReason.Type;

export class EnvironmentResourceNotFoundError extends Schema.TaggedError<EnvironmentResourceNotFoundError>()(
  "EnvironmentResourceNotFoundError",
  {
    code: Schema.Literal("not_found"),
    reason: EnvironmentResourceNotFoundReason,
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 404 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(EnvironmentResourceNotFoundError)(this, { status: 404 });
  }

  override get message(): string {
    return `The environment could not find what this request named (${this.reason}).`;
  }
}

/**
 * An account other than the one linked to this environment tried to sign in. The body carries no
 * environment name and no owner detail: a client maps it to "this machine belongs to someone else".
 */
export class EnvironmentAccountNotOwnerError extends Schema.TaggedError<EnvironmentAccountNotOwnerError>()(
  "EnvironmentAccountNotOwnerError",
  {
    code: Schema.Literal("account_not_owner"),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 403 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(EnvironmentAccountNotOwnerError)(this, { status: 403 });
  }

  override get message(): string {
    return "This account cannot open this environment.";
  }
}

/** Account sign-in is switched off here, or has no owner account to check against. */
export class EnvironmentAccountSignInUnavailableError extends Schema.TaggedError<EnvironmentAccountSignInUnavailableError>()(
  "EnvironmentAccountSignInUnavailableError",
  {
    code: Schema.Literal("account_sign_in_unavailable"),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 404 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(EnvironmentAccountSignInUnavailableError)(this, {
      status: 404,
    });
  }

  override get message(): string {
    return "Account sign-in is not available on this environment.";
  }
}

export class EnvironmentAccountSignInRateLimitedError extends Schema.TaggedError<EnvironmentAccountSignInRateLimitedError>()(
  "EnvironmentAccountSignInRateLimitedError",
  {
    code: Schema.Literal("account_sign_in_rate_limited"),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 429 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(EnvironmentAccountSignInRateLimitedError)(this, {
      status: 429,
    });
  }

  override get message(): string {
    return "Too many account sign-in attempts. Try again in a minute.";
  }
}

export const EnvironmentHttpCommonError = Schema.Union([
  EnvironmentRequestInvalidError,
  EnvironmentAuthInvalidError,
  EnvironmentScopeRequiredError,
  EnvironmentOperationForbiddenError,
  EnvironmentResourceNotFoundError,
  EnvironmentAccountNotOwnerError,
  EnvironmentAccountSignInUnavailableError,
  EnvironmentAccountSignInRateLimitedError,
  EnvironmentInternalError,
]);
export type EnvironmentHttpCommonError = typeof EnvironmentHttpCommonError.Type;

const EnvironmentAuthenticationErrors = [
  EnvironmentAuthInvalidError,
  EnvironmentInternalError,
] as const;

export class EnvironmentHttpBadRequestError extends Schema.TaggedError<EnvironmentHttpBadRequestError>()(
  "EnvironmentHttpBadRequestError",
  {
    message: Schema.String,
  },
  { httpApiStatus: 400 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(EnvironmentHttpBadRequestError)(this, { status: 400 });
  }
}

export class EnvironmentHttpUnauthorizedError extends Schema.TaggedError<EnvironmentHttpUnauthorizedError>()(
  "EnvironmentHttpUnauthorizedError",
  {
    message: Schema.String,
  },
  { httpApiStatus: 401 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(EnvironmentHttpUnauthorizedError)(this, { status: 401 });
  }
}

export class EnvironmentHttpForbiddenError extends Schema.TaggedError<EnvironmentHttpForbiddenError>()(
  "EnvironmentHttpForbiddenError",
  {
    message: Schema.String,
  },
  { httpApiStatus: 403 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(EnvironmentHttpForbiddenError)(this, { status: 403 });
  }
}

export class EnvironmentHttpInternalServerError extends Schema.TaggedError<EnvironmentHttpInternalServerError>()(
  "EnvironmentHttpInternalServerError",
  {
    message: Schema.String,
  },
  { httpApiStatus: 500 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(EnvironmentHttpInternalServerError)(this, { status: 500 });
  }
}

export class EnvironmentHttpConflictError extends Schema.TaggedError<EnvironmentHttpConflictError>()(
  "EnvironmentHttpConflictError",
  {
    message: Schema.String,
  },
  { httpApiStatus: 409 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(EnvironmentHttpConflictError)(this, { status: 409 });
  }
}

export class EnvironmentCloudEndpointUnavailableError extends Schema.TaggedError<EnvironmentCloudEndpointUnavailableError>()(
  "EnvironmentCloudEndpointUnavailableError",
  {
    message: Schema.String,
    endpointRuntimeStatus: Schema.Unknown,
  },
  { httpApiStatus: 503 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(EnvironmentCloudEndpointUnavailableError)(this, {
      status: 503,
    });
  }
}
const EnvironmentSessionCreationErrors = [
  EnvironmentAuthInvalidError,
  EnvironmentInternalError,
] as const;
const EnvironmentAccountSessionErrors = [
  EnvironmentAuthInvalidError,
  EnvironmentAccountNotOwnerError,
  EnvironmentAccountSignInUnavailableError,
  EnvironmentAccountSignInRateLimitedError,
  EnvironmentInternalError,
] as const;
const EnvironmentTokenExchangeErrors = [
  EnvironmentRequestInvalidError,
  EnvironmentAuthInvalidError,
  EnvironmentAccountNotOwnerError,
  EnvironmentAccountSignInUnavailableError,
  EnvironmentAccountSignInRateLimitedError,
  EnvironmentInternalError,
] as const;
const EnvironmentScopedOperationErrors = [
  EnvironmentScopeRequiredError,
  EnvironmentInternalError,
] as const;
const EnvironmentPairingCredentialErrors = [
  EnvironmentRequestInvalidError,
  ...EnvironmentScopedOperationErrors,
] as const;
const EnvironmentSessionRevokeErrors = [
  EnvironmentScopeRequiredError,
  EnvironmentOperationForbiddenError,
  EnvironmentInternalError,
] as const;
const EnvironmentProjectSnapshotErrors = [
  EnvironmentScopeRequiredError,
  EnvironmentInternalError,
] as const;
const EnvironmentOrchestrationSnapshotErrors = [
  EnvironmentScopeRequiredError,
  EnvironmentInternalError,
] as const;
const EnvironmentOrchestrationThreadSnapshotErrors = [
  EnvironmentScopeRequiredError,
  EnvironmentResourceNotFoundError,
  EnvironmentInternalError,
] as const;
const EnvironmentProjectMutationErrors = [
  EnvironmentRequestInvalidError,
  EnvironmentScopeRequiredError,
  EnvironmentInternalError,
] as const;

export interface EnvironmentSessionPrincipalShape {
  readonly sessionId: AuthSessionId;
  readonly subject: string;
  readonly method: ServerAuthSessionMethod;
  readonly scopes: ReadonlySet<AuthEnvironmentScope>;
  readonly proofKeyThumbprint?: string;
  readonly expiresAt?: DateTime.DateTime;
}

export class EnvironmentAuthenticatedPrincipal extends Context.Service<
  EnvironmentAuthenticatedPrincipal,
  EnvironmentSessionPrincipalShape
>()("@t3tools/contracts/environmentHttp/EnvironmentAuthenticatedPrincipal") {}

export class EnvironmentAuthenticatedAuth extends HttpApiMiddleware.Service<
  EnvironmentAuthenticatedAuth,
  { provides: EnvironmentAuthenticatedPrincipal }
>()("EnvironmentAuthenticatedAuth", {
  error: EnvironmentAuthenticationErrors,
}) {}

const EnvironmentHttpCloudErrors = [
  EnvironmentHttpBadRequestError,
  EnvironmentHttpUnauthorizedError,
  EnvironmentHttpForbiddenError,
  EnvironmentHttpConflictError,
  EnvironmentHttpInternalServerError,
  EnvironmentScopeRequiredError,
] as const;

export const EnvironmentCloudRelayConfigResult = Schema.Struct({
  ok: Schema.Boolean,
  endpointRuntimeStatus: Schema.Unknown,
});
export type EnvironmentCloudRelayConfigResult = typeof EnvironmentCloudRelayConfigResult.Type;

export const EnvironmentCloudLinkStateResult = Schema.Struct({
  linked: Schema.Boolean,
  cloudUserId: Schema.NullOr(Schema.String),
  relayUrl: Schema.NullOr(Schema.String),
  relayIssuer: Schema.NullOr(Schema.String),
  // A managed Cloudflare tunnel is provisioned for this link. False for a
  // publish-only link (activity publishing without a relay-managed tunnel), so
  // clients can present the two capabilities as independent settings.
  // Optional so newer clients tolerate older environment servers.
  managedTunnelActive: Schema.optional(Schema.Boolean),
  publishAgentActivity: Schema.Boolean,
});
export type EnvironmentCloudLinkStateResult = typeof EnvironmentCloudLinkStateResult.Type;

export const EnvironmentCloudPreferencesRequest = Schema.Struct({
  publishAgentActivity: Schema.Boolean,
});
export type EnvironmentCloudPreferencesRequest = typeof EnvironmentCloudPreferencesRequest.Type;

export const AuthPairingLinkRevokeResult = Schema.Struct({
  revoked: Schema.Boolean,
});
export type AuthPairingLinkRevokeResult = typeof AuthPairingLinkRevokeResult.Type;

export const AuthClientSessionRevokeResult = Schema.Struct({
  revoked: Schema.Boolean,
});
export type AuthClientSessionRevokeResult = typeof AuthClientSessionRevokeResult.Type;

export const AuthOtherClientSessionsRevokeResult = Schema.Struct({
  revokedCount: Schema.Number,
});
export type AuthOtherClientSessionsRevokeResult = typeof AuthOtherClientSessionsRevokeResult.Type;

class EnvironmentMetadataHttpApi extends HttpApiGroup.make("metadata").add(
  HttpApiEndpoint.get("descriptor", "/.well-known/t3/environment", {
    success: ExecutionEnvironmentDescriptor,
  }),
) {}

class EnvironmentAuthHttpApi extends HttpApiGroup.make("auth")
  .add(
    HttpApiEndpoint.get("session", "/api/auth/session", {
      headers: OptionalBearerHeaders,
      success: AuthSessionState,
      error: [EnvironmentInternalError],
    }),
  )
  .add(
    HttpApiEndpoint.post("browserSession", "/api/auth/browser-session", {
      payload: AuthBrowserSessionRequest,
      success: AuthBrowserSessionResult,
      error: EnvironmentSessionCreationErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("accountSession", "/api/auth/account-session", {
      // The account access token travels only in `Authorization: Bearer`, never in a URL or body.
      headers: OptionalBearerHeaders,
      success: AuthBrowserSessionResult,
      error: EnvironmentAccountSessionErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("logout", "/api/auth/logout", {
      // A browser is known by its cookie; a desktop or phone sends the bearer token it holds.
      headers: OptionalBearerHeaders,
      success: AuthLogoutResult,
      error: [EnvironmentInternalError],
    }),
  )
  .add(
    HttpApiEndpoint.post("token", "/oauth/token", {
      headers: OptionalDpopProofHeaders,
      payload: AuthTokenExchangeRequest,
      success: AuthAccessTokenResult,
      error: EnvironmentTokenExchangeErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("webSocketTicket", "/api/auth/websocket-ticket", {
      headers: OptionalBearerHeaders,
      success: AuthWebSocketTicketResult,
      error: [EnvironmentInternalError],
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.post("pairingCredential", "/api/auth/pairing-token", {
      headers: OptionalBearerHeaders,
      payload: AuthCreatePairingCredentialInput,
      success: AuthPairingCredentialResult,
      error: EnvironmentPairingCredentialErrors,
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.get("pairingLinks", "/api/auth/pairing-links", {
      headers: OptionalBearerHeaders,
      success: Schema.Array(AuthPairingLink),
      error: EnvironmentScopedOperationErrors,
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.post("revokePairingLink", "/api/auth/pairing-links/revoke", {
      headers: OptionalBearerHeaders,
      payload: AuthRevokePairingLinkInput,
      success: AuthPairingLinkRevokeResult,
      error: EnvironmentScopedOperationErrors,
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.get("clients", "/api/auth/clients", {
      headers: OptionalBearerHeaders,
      success: Schema.Array(AuthClientSession),
      error: EnvironmentScopedOperationErrors,
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.post("revokeClient", "/api/auth/clients/revoke", {
      headers: OptionalBearerHeaders,
      payload: AuthRevokeClientSessionInput,
      success: AuthClientSessionRevokeResult,
      error: EnvironmentSessionRevokeErrors,
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.post("revokeOtherClients", "/api/auth/clients/revoke-others", {
      headers: OptionalBearerHeaders,
      success: AuthOtherClientSessionsRevokeResult,
      error: EnvironmentScopedOperationErrors,
    }).middleware(EnvironmentAuthenticatedAuth),
  ) {}

const EnvironmentOrchestrationThreadSnapshotParams = Schema.Struct({
  threadId: ThreadId,
});

const EnvironmentOrchestrationThreadHistoryQuery = Schema.Struct({
  cursor: TrimmedNonEmptyString,
});

/** `threads=unsettled` leaves settled threads out (the phone loads them when it shows them). */
const EnvironmentOrchestrationShellSnapshotQuery = Schema.Struct({
  threads: Schema.optionalKey(Schema.Literal("unsettled")),
});

const EnvironmentOrchestrationThreadHistoryErrors = [
  EnvironmentRequestInvalidError,
  EnvironmentScopeRequiredError,
  EnvironmentResourceNotFoundError,
  EnvironmentInternalError,
] as const;

class EnvironmentOrchestrationHttpApi extends HttpApiGroup.make("orchestration")
  .add(
    HttpApiEndpoint.get("shellSnapshot", "/api/orchestration/shell", {
      headers: OrchestrationProtocolHeaders,
      query: EnvironmentOrchestrationShellSnapshotQuery,
      success: OrchestrationV2ShellSnapshot,
      error: EnvironmentOrchestrationSnapshotErrors,
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.get("threadSnapshot", "/api/orchestration/threads/:threadId", {
      headers: OrchestrationProtocolHeaders,
      params: EnvironmentOrchestrationThreadSnapshotParams,
      success: OrchestrationV2ThreadDetailSnapshot,
      error: EnvironmentOrchestrationThreadSnapshotErrors,
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.get("threadBoundedSnapshot", "/api/orchestration/threads/:threadId/bounded", {
      headers: OrchestrationProtocolHeaders,
      params: EnvironmentOrchestrationThreadSnapshotParams,
      success: OrchestrationV2ThreadBoundedSnapshot,
      error: EnvironmentOrchestrationThreadSnapshotErrors,
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.get("threadHistoryPage", "/api/orchestration/threads/:threadId/history", {
      headers: OrchestrationProtocolHeaders,
      params: EnvironmentOrchestrationThreadSnapshotParams,
      query: EnvironmentOrchestrationThreadHistoryQuery,
      success: OrchestrationV2ThreadHistoryPage,
      error: EnvironmentOrchestrationThreadHistoryErrors,
    }).middleware(EnvironmentAuthenticatedAuth),
  ) {}

class EnvironmentProjectsHttpApi extends HttpApiGroup.make("projects")
  .add(
    HttpApiEndpoint.get("snapshot", "/api/projects", {
      headers: OptionalBearerHeaders,
      success: ProjectSnapshot,
      error: EnvironmentProjectSnapshotErrors,
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.post("mutate", "/api/projects/mutate", {
      headers: OptionalBearerHeaders,
      payload: ProjectMutation,
      success: Project,
      error: EnvironmentProjectMutationErrors,
    }).middleware(EnvironmentAuthenticatedAuth),
  ) {}

/** Large, compressible pull-request payloads travel over HTTP rather than the RPC socket. */
class EnvironmentPullRequestsHttpApi extends HttpApiGroup.make("pullRequests").add(
  HttpApiEndpoint.post("diff", "/api/pull-requests/diff", {
    headers: OptionalBearerHeaders,
    payload: PullRequestDiffInput,
    success: PullRequestDiffResult,
    error: [
      PullRequestUnavailableError,
      PullRequestOperationError,
      EnvironmentAuthInvalidError,
      EnvironmentScopeRequiredError,
      EnvironmentInternalError,
    ],
  }).middleware(EnvironmentAuthenticatedAuth),
) {}

/** The thread exists, but the changes in its workspace cannot be read. */
export class ThreadChangesUnavailableError extends Schema.TaggedError<ThreadChangesUnavailableError>()(
  "ThreadChangesUnavailableError",
  {
    reason: Schema.Literals(["workspace_missing", "diff_failed"]),
    detail: Schema.String,
  },
  { httpApiStatus: 422 },
) {
  override get message(): string {
    return this.detail;
  }
}

/**
 * Reads the changes in a thread's own workspace. The caller names the thread and the server finds
 * the folder, so a session cannot point this at another path.
 */
class EnvironmentReviewHttpApi extends HttpApiGroup.make("review").add(
  HttpApiEndpoint.get("threadChanges", "/api/review/threads/:threadId/changes", {
    headers: OptionalBearerHeaders,
    params: EnvironmentOrchestrationThreadSnapshotParams,
    success: ReviewDiffPreviewResult,
    error: [
      ThreadChangesUnavailableError,
      EnvironmentResourceNotFoundError,
      EnvironmentAuthInvalidError,
      EnvironmentScopeRequiredError,
      EnvironmentInternalError,
    ],
  }).middleware(EnvironmentAuthenticatedAuth),
) {}

const EnvironmentDirectorReadErrors = [
  EnvironmentAuthInvalidError,
  EnvironmentScopeRequiredError,
  EnvironmentInternalError,
] as const;

/** The Director board and timeline for callers without a WebSocket. Reads only. */
class EnvironmentDirectorHttpApi extends HttpApiGroup.make("director")
  .add(
    HttpApiEndpoint.get("board", "/api/director/board", {
      headers: OptionalBearerHeaders,
      success: DirectorBoardWire,
      error: EnvironmentDirectorReadErrors,
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.get("events", "/api/director/events", {
      headers: OptionalBearerHeaders,
      query: Schema.Struct({
        /** Return events older than this sequence. Absent starts from the newest. */
        beforeSequence: Schema.optionalKey(
          Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThan(0)),
        ),
        kindPrefix: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(80))),
        limit: Schema.optionalKey(
          Schema.NumberFromString.check(
            Schema.isInt(),
            Schema.isBetween({ minimum: 1, maximum: 200 }),
          ),
        ),
      }),
      success: DirectorEventsPageWire,
      error: EnvironmentDirectorReadErrors,
    }).middleware(EnvironmentAuthenticatedAuth),
  ) {}

class EnvironmentConnectHttpApi extends HttpApiGroup.make("connect")
  .add(
    HttpApiEndpoint.post("accountSyncExport", "/api/connect/account-sync/export", {
      headers: OptionalBearerHeaders,
      payload: AccountSyncExportRequest,
      success: AccountSyncSnapshot,
      error: EnvironmentHttpCloudErrors,
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.post("accountSyncImport", "/api/connect/account-sync/import", {
      headers: OptionalBearerHeaders,
      payload: AccountSyncSnapshot,
      success: AccountSyncResult,
      error: EnvironmentHttpCloudErrors,
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.post("linkProof", "/api/connect/link-proof", {
      headers: OptionalBearerHeaders,
      payload: RelayLinkProofRequest,
      success: RelayEnvironmentLinkProof,
      error: EnvironmentHttpCloudErrors,
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.post("relayConfig", "/api/connect/relay-config", {
      headers: OptionalBearerHeaders,
      payload: RelayEnvironmentConfigRequest,
      success: EnvironmentCloudRelayConfigResult,
      error: [...EnvironmentHttpCloudErrors, EnvironmentCloudEndpointUnavailableError],
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.get("linkState", "/api/connect/link-state", {
      headers: OptionalBearerHeaders,
      success: EnvironmentCloudLinkStateResult,
      error: EnvironmentHttpCloudErrors,
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.post("unlink", "/api/connect/unlink", {
      headers: OptionalBearerHeaders,
      success: EnvironmentCloudRelayConfigResult,
      error: EnvironmentHttpCloudErrors,
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.post("preferences", "/api/connect/preferences", {
      headers: OptionalBearerHeaders,
      payload: EnvironmentCloudPreferencesRequest,
      success: EnvironmentCloudLinkStateResult,
      error: EnvironmentHttpCloudErrors,
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.post("health", "/api/t3-connect/health", {
      payload: RelayCloudEnvironmentHealthRequest,
      success: RelayEnvironmentHealthResponse,
      error: EnvironmentHttpCloudErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("mintCredential", "/api/connect/mint-credential", {
      payload: RelayCloudMintCredentialRequest,
      success: RelayEnvironmentMintResponse,
      error: EnvironmentHttpCloudErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("t3MintCredential", "/api/t3-connect/mint-credential", {
      payload: RelayCloudMintCredentialRequest,
      success: RelayEnvironmentMintResponse,
      error: EnvironmentHttpCloudErrors,
    }),
  ) {}

class EnvironmentModelSharesHttpApi extends HttpApiGroup.make("modelShares")
  .add(
    HttpApiEndpoint.get("snapshot", "/api/model-shares", {
      headers: OptionalBearerHeaders,
      success: ModelShareSnapshot,
      error: EnvironmentScopedOperationErrors,
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.post("create", "/api/model-shares", {
      headers: OptionalBearerHeaders,
      payload: ModelShareCreateInput,
      success: ModelShareCreateResult,
      error: EnvironmentPairingCredentialErrors,
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.post("revoke", "/api/model-shares/revoke", {
      headers: OptionalBearerHeaders,
      payload: ModelShareRevokeInput,
      success: ModelShareRevokeResult,
      error: EnvironmentScopedOperationErrors,
    }).middleware(EnvironmentAuthenticatedAuth),
  ) {}

/** Which model answers Director calls on this server, and what could when none does. */
export const DirectorCallModel = Schema.Struct({
  /** A call can be answered with what is set up now. */
  ready: Schema.Boolean,
  /** A local model is set up, working or not. Then nothing else is offered or used. */
  local: Schema.Boolean,
  /** The provider picked for calls, while it can still be used. */
  chosen: Schema.NullOr(ProviderInstanceId),
  choices: Schema.Array(
    Schema.Struct({
      instanceId: ProviderInstanceId,
      name: Schema.String,
      model: Schema.String,
      modelName: Schema.String,
    }),
  ),
});
export type DirectorCallModel = typeof DirectorCallModel.Type;

export const VoiceConversationStatus = Schema.Struct({
  configured: Schema.Boolean,
  elevenLabsConfigured: Schema.Boolean,
  geminiConfigured: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  localConfigured: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** The two halves of `localConfigured`. Absent from servers that only report them together. */
  localSpeaking: Schema.optionalKey(Schema.Boolean),
  localListening: Schema.optionalKey(Schema.Boolean),
  directorModel: Schema.optionalKey(DirectorCallModel),
});
export const VoiceLocalAudioMimeType = Schema.Literals([
  "audio/pcm",
  "audio/wav",
  "audio/m4a",
  "audio/mp4",
  "audio/webm",
  "audio/ogg",
]);
export type VoiceLocalAudioMimeType = typeof VoiceLocalAudioMimeType.Type;
export const VoiceLocalTranscribeInput = Schema.Struct({
  audioBase64: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4_500_000)),
  sampleRate: Schema.optional(
    Schema.Number.check(
      Schema.isInt(),
      Schema.isGreaterThanOrEqualTo(8000),
      Schema.isLessThanOrEqualTo(48000),
    ),
  ),
  mimeType: Schema.optional(VoiceLocalAudioMimeType),
});
export type VoiceLocalTranscribeInput = typeof VoiceLocalTranscribeInput.Type;
/** Speech heard during a call. `callId` ties it to that call, so speech nobody heard is counted. */
export const VoiceHearingInput = Schema.Struct({
  ...VoiceLocalTranscribeInput.fields,
  callId: Schema.optional(Schema.String.check(Schema.isMinLength(8), Schema.isMaxLength(100))),
  /** Not said to the Director. Apps from before calls named themselves send neither. */
  outsideCall: Schema.optional(Schema.Boolean),
});
export type VoiceHearingInput = typeof VoiceHearingInput.Type;
/**
 * Whose voice was heard, when the server knows one person's voice. `other` is somebody else, whose
 * words are left out; `unsure` is too short to tell, and `unchecked` could not be compared.
 */
export const VoiceSpeaker = Schema.Literals(["owner", "other", "unsure", "none", "unchecked"]);
export type VoiceSpeaker = typeof VoiceSpeaker.Type;
export const VoiceLocalTranscribeAnswer = Schema.Struct({
  text: Schema.String,
  /** Missing when no voice is enrolled, or when the answer came from a service that can't tell. */
  speaker: Schema.optional(VoiceSpeaker),
  /** The owner beyond doubt. Their words count without it, but only this stops the Director at once. */
  clear: Schema.optional(Schema.Boolean),
});
export type VoiceLocalTranscribeAnswer = typeof VoiceLocalTranscribeAnswer.Type;
/** What a client may know about the enrolled voice. The voiceprint itself never leaves the server. */
export const VoiceLockStatus = Schema.Struct({
  /** False when this server has no service that can compare voices. */
  available: Schema.Boolean,
  enrolled: Schema.Boolean,
  /** Calls listen to the enrolled voice only. */
  on: Schema.Boolean,
  enrolledAt: Schema.NullOr(Schema.String),
  /** The service can no longer use this recording, so calls listen to everyone until a new one is made. */
  unreadable: Schema.optional(Schema.Boolean),
});
export type VoiceLockStatus = typeof VoiceLockStatus.Type;
export const VoiceLockChange = Schema.Union([
  Schema.Struct({ action: Schema.Literal("enroll"), ...VoiceLocalTranscribeInput.fields }),
  Schema.Struct({ action: Schema.Literal("set"), on: Schema.Boolean }),
  Schema.Struct({ action: Schema.Literal("delete") }),
]);
export type VoiceLockChange = typeof VoiceLockChange.Type;
export const VoiceLockAnswer = Schema.Struct({
  status: VoiceLockStatus,
  /** Why a recording was turned down. Nothing that was saved before has changed. */
  problem: Schema.optional(Schema.Literals(["too_short", "unclear"])),
});
export type VoiceLockAnswer = typeof VoiceLockAnswer.Type;
export const VoiceLocalSpeakFormat = Schema.Literals(["pcm", "wav"]);
export type VoiceLocalSpeakFormat = typeof VoiceLocalSpeakFormat.Type;
/** Names one spoken reply. Everything said under the same name is said in the same voice. */
const VoiceReplyId = Schema.String.check(Schema.isPattern(/^[\w:.-]{1,80}$/));
export const VoiceLocalSpeakInput = Schema.Struct({
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2400)),
  voice: Schema.optional(Schema.String.check(Schema.isMaxLength(100))),
  format: Schema.optional(VoiceLocalSpeakFormat),
  speed: Schema.optional(
    Schema.Number.check(Schema.isGreaterThanOrEqualTo(0.75), Schema.isLessThanOrEqualTo(1.5)),
  ),
  /** Sent for a Director reply while the natural voice is on, which then replaces `voice`. */
  reply: Schema.optional(VoiceReplyId),
});
export type VoiceLocalSpeakInput = typeof VoiceLocalSpeakInput.Type;
export const VoiceLocalSpeakAnswer = Schema.Struct({
  audioBase64: Schema.String,
  sampleRate: Schema.Number,
  mimeType: Schema.optional(Schema.Literals(["audio/pcm", "audio/wav"])),
});
export type VoiceLocalSpeakAnswer = typeof VoiceLocalSpeakAnswer.Type;
export const VoiceTokenPurpose = Schema.Literals([
  "realtime_scribe",
  "tts_websocket",
  "gemini_live",
]);
export const VoiceTokenAnswer = Schema.Struct({
  token: Schema.String,
  endpoint: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
});
/** Who a call talks to: one agent's thread, or the Director over the whole board. */
export const VoiceConversationTarget = Schema.Literals(["thread", "director"]);
export const VoiceConversationCreate = Schema.Struct({
  sdp: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(65536)),
  agentName: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  target: Schema.optional(VoiceConversationTarget),
});
/** Opaque ids only, never words: they pass through Apple and sit on a locked phone. */
const DirectorRingId = Schema.String.check(Schema.isPattern(/^[\w:.-]{1,100}$/));
/**
 * A secret the phone makes once and keeps, so that only it can touch its address and its rings.
 * Nothing in a session can stand in for it: all paired clients share one subject, and pairing
 * again makes a new session.
 */
const DirectorPhoneKey = Schema.String.check(Schema.isPattern(/^[\w-]{32,100}$/));
/** How a ring ended. Every value but `answered` means the owner was not reached by ringing. */
export const DirectorRingOutcome = Schema.Literals([
  "answered",
  "declined",
  "missed",
  /** The phone was already on a call. */
  "busy",
  /** Do Not Disturb or a Focus kept it quiet. */
  "silenced",
  "cancelled",
  "failed",
  "expired",
]);
export type DirectorRingOutcome = typeof DirectorRingOutcome.Type;
/**
 * Ringing the owner's own iPhone. The address for calls is registered apart from the one for
 * notifications, so losing either leaves the other. `test` rings the phone that asks for it.
 */
export const DirectorRingRequest = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("register"),
    phoneKey: DirectorPhoneKey,
    token: Schema.String.check(Schema.isPattern(/^[0-9a-f]{32,400}$/)),
    bundleId: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9.-]{1,155}$/)),
    apsEnvironment: RelayApnsEnvironment,
  }),
  Schema.Struct({ action: Schema.Literal("unregister"), phoneKey: DirectorPhoneKey }),
  Schema.Struct({
    action: Schema.Literal("test"),
    phoneKey: DirectorPhoneKey,
    topicId: Schema.optional(DirectorRingId),
  }),
  Schema.Struct({
    action: Schema.Literal("outcome"),
    phoneKey: DirectorPhoneKey,
    ringId: DirectorRingId,
    outcome: DirectorRingOutcome,
  }),
  Schema.Struct({ action: Schema.Literal("last"), phoneKey: DirectorPhoneKey }),
]);
export type DirectorRingRequest = typeof DirectorRingRequest.Type;
export const DirectorRingAnswer = Schema.Struct({
  result: Schema.Literals([
    "ok",
    /** Goes out in `delaySeconds`. */
    "ringing",
    "switched_off",
    "too_soon",
    "too_many",
    /** This phone has not registered an address for calls. */
    "no_phone",
    /** This machine holds no Apple push key. */
    "not_configured",
  ]),
  delaySeconds: Schema.optional(Schema.Number),
  /** On `last`: this phone's newest ring. */
  last: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        ringId: Schema.String,
        requestedAt: Schema.String,
        outcome: Schema.NullOr(DirectorRingOutcome),
        /** Why Apple would not take it, in Apple's own word, such as `TopicDisallowed`,
         * or why this server never sent it, such as `ServerRestarted`. */
        refused: Schema.NullOr(Schema.String),
      }),
    ),
  ),
});
export type DirectorRingAnswer = typeof DirectorRingAnswer.Type;
/** The longest a client says a turn has been waiting. Also sent when it can't tell. */
export const VOICE_TURN_AGAIN_MAX_MS = 600_000;

/** One step of a Director call. `utterance` carries one finished piece of the owner's speech. */
export const VoiceDirectorTurn = Schema.Struct({
  callId: Schema.String.check(Schema.isMinLength(8), Schema.isMaxLength(100)),
  action: Schema.Literals(["start", "utterance", "check_in", "end"]),
  /** On start, prepare the loopback recognizer while the local call connects. */
  localSpeech: Schema.optional(Schema.Boolean),
  text: Schema.optional(Schema.String.check(Schema.isMaxLength(4000))),
  /** Where the device's clock is, such as `Europe/Paris`, so "at 3" means the person's own 3. */
  timeZone: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
  /** On `end`: the call's transcript, saved with its summary on the Director's timeline. */
  transcript: Schema.optional(Schema.String.check(Schema.isMaxLength(20000))),
  /**
   * The part of the previous reply the person heard before talking over it. Only sent after an
   * interruption; empty means they heard none of it.
   */
  heard: Schema.optional(Schema.String.check(Schema.isMaxLength(4000))),
  /**
   * Only the on-screen confirm button sends this: the `pendingToken` of the question whose whole
   * wording is on screen. Spoken and typed turns never carry it.
   */
  tapped: Schema.optional(Schema.String.check(Schema.isMaxLength(100))),
  /**
   * The words sent just before these, when the person only paused in the middle of a sentence:
   * they went on at once and heard nothing of the reply. The server may then take both as one.
   */
  continues: Schema.optional(Schema.String.check(Schema.isMaxLength(4000))),
  /**
   * The person said a confirmation before its question had been heard, so `text` asks for it again
   * instead. With nothing waiting there is nothing to ask, and the server can say so.
   */
  unheard: Schema.optional(Schema.Boolean),
  /** On `start`: opaque name of what to begin with. An unknown or finished one is ignored. */
  topicId: Schema.optional(DirectorRingId),
  /** The computer the person is speaking to, when its app can be driven. Computer commands act there. */
  deviceId: Schema.optional(HostComputerDeviceId),
  /**
   * Made by the client for one piece of speech and kept when it is sent again after a dropped
   * connection. A repeated name gets the answer the first one got, and never acts twice.
   */
  turnId: Schema.optional(Schema.String.check(Schema.isMinLength(8), Schema.isMaxLength(100))),
  /**
   * How long ago these words were first sent, when this is not the first time. A server that does
   * not know the name can tell from it whether it may have forgotten it.
   */
  againAfterMs: Schema.optional(
    Schema.Number.check(
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(VOICE_TURN_AGAIN_MAX_MS),
    ),
  ),
});
export type VoiceDirectorTurn = typeof VoiceDirectorTurn.Type;
export const VoiceDirectorScreenActionKind = Schema.Literals([
  "open_provider_auth",
  "open_sign_in",
  "open_visual",
  "open_item",
  "open_thread",
  "open_url",
  "open_today",
]);
export type VoiceDirectorScreenActionKind = typeof VoiceDirectorScreenActionKind.Type;
export const VoiceDirectorScreenAction = Schema.Struct({
  kind: VoiceDirectorScreenActionKind,
  label: Schema.String,
  detail: Schema.optional(Schema.NullOr(Schema.String)),
  /** When true, the client navigates/opens this surface immediately while keeping the call live. */
  autoOpen: Schema.optional(Schema.Boolean),
  providerId: Schema.optional(Schema.NullOr(Schema.String)),
  requestId: Schema.optional(Schema.NullOr(Schema.String)),
  itemId: Schema.optional(Schema.NullOr(Schema.String)),
  threadId: Schema.optional(Schema.NullOr(Schema.String)),
  tabId: Schema.optional(Schema.NullOr(Schema.String)),
  /** An agent computer whose live screen this opens, such as the shared browser. */
  computerId: Schema.optional(Schema.NullOr(Schema.String)),
  host: Schema.optional(Schema.NullOr(Schema.String)),
  url: Schema.optional(Schema.NullOr(Schema.String)),
  state: Schema.optional(Schema.NullOr(Schema.String)),
  question: Schema.optional(Schema.NullOr(Schema.String)),
});
export type VoiceDirectorScreenAction = typeof VoiceDirectorScreenAction.Type;
export const VoiceDirectorAgendaItem = Schema.Struct({
  id: Schema.String,
  // "externalInbox" is any client question. The name stays because phones with an older app decode it; what
  // is shown and said comes from the question's own `sourceLabel`.
  kind: Schema.Literals(["sign_in", "approval", "question", "pr", "externalInbox", "stopped"]),
  title: Schema.String,
  detail: Schema.String,
  urgent: Schema.Boolean,
  action: VoiceDirectorScreenAction,
});
export type VoiceDirectorAgendaItem = typeof VoiceDirectorAgendaItem.Type;
export const VoiceDirectorTriageState = Schema.Struct({
  /** 1-based position in the guided triage queue. */
  index: Schema.Number,
  /** Total open items in the guided triage queue. */
  total: Schema.Number,
  /** Active agenda item being triaged. */
  item: VoiceDirectorAgendaItem,
});
export type VoiceDirectorTriageState = typeof VoiceDirectorTriageState.Type;
export const VoiceComputerAction = Schema.Literals([
  "open_app",
  "switch_app",
  "type",
  "scroll",
  "close_window",
  "undo",
  "stop",
]);
export type VoiceComputerAction = typeof VoiceComputerAction.Type;
/**
 * `asked`: nothing happens until the owner answers a question. `waiting`: the owner is using the
 * computer, so nothing was sent. `unknown`: it may have happened, so it is never repeated.
 */
export const VoiceComputerOutcome = Schema.Literals([
  "working",
  "done",
  "nothing_done",
  "asked",
  "waiting",
  "unknown",
  "stopped",
]);
export type VoiceComputerOutcome = typeof VoiceComputerOutcome.Type;
/** One computer command. Never the words typed, a window title, an address or a path. */
export const VoiceComputerStep = Schema.Struct({
  action: VoiceComputerAction,
  app: Schema.NullOr(Schema.String),
  outcome: VoiceComputerOutcome,
  at: Schema.String,
});
export type VoiceComputerStep = typeof VoiceComputerStep.Type;
/** What a voice command is doing on the computer the person is speaking to. */
export const VoiceComputerState = Schema.Struct({
  deviceId: HostComputerDeviceId,
  app: Schema.NullOr(Schema.String),
  /** A fixed phrase, such as "Opening Notes". */
  step: Schema.String,
  state: VoiceComputerOutcome,
  /** The latest commands on this computer, newest first. Kept in memory only. */
  history: Schema.Array(VoiceComputerStep),
});
export type VoiceComputerState = typeof VoiceComputerState.Type;
export const VoiceDirectorReply = Schema.Struct({
  /** False when the words were not a board tool; the client sends them to the Director's thread. */
  handled: Schema.Boolean,
  /** What the voice says now. */
  speech: Schema.String,
  /** The rest of `speech`, for the screen only: words that would sound like the owner's go-ahead. */
  unspoken: Schema.optional(Schema.String),
  /** The tool that answered, for the transcript. */
  tool: Schema.NullOr(Schema.String),
  /** Set when the request must be finished on screen, never by voice. */
  screen: Schema.NullOr(Schema.Struct({ title: Schema.String, detail: Schema.String })),
  /** Interactive screen actions the Director wants to surface or open directly on the client. */
  actions: Schema.optional(Schema.Array(VoiceDirectorScreenAction)),
  /** Structured open issues waiting on the owner so the call UI stays interactive. */
  agenda: Schema.optional(Schema.Array(VoiceDirectorAgendaItem)),
  /** Contextual proactive follow-up prompts tailored to the current turn and board state. */
  suggestions: Schema.optional(Schema.Array(Schema.String)),
  /** Active 1-of-N guided triage step when stepping through open items. */
  triage: Schema.optional(Schema.NullOr(VoiceDirectorTriageState)),
  /** An action was read back and waits for a spoken yes. */
  pending: Schema.Boolean,
  /** Names the waiting question when `speech` holds all of it, so a button can answer exactly that. */
  pendingToken: Schema.optional(Schema.String),
  /** The words were heard and deliberately left alone, so the screen can say why nothing happens. */
  ignored: Schema.optional(Schema.Boolean),
  /** With `ignored`: finished talk in the room, so nothing said next goes on from it. */
  aside: Schema.optional(Schema.Boolean),
  /**
   * The words were left alone because they can't be told from what the Director was saying. If a
   * person did talk over it, the device can ask them to say it again.
   */
  echo: Schema.optional(Schema.Boolean),
  /** Set when a computer command answered this turn instead of the Director. */
  computer: Schema.optional(VoiceComputerState),
  /** The Director agent's own conversation, on `start`; null when none is chosen. */
  directorThreadId: Schema.NullOr(ThreadId),
  directorName: Schema.String,
});
export type VoiceDirectorReply = typeof VoiceDirectorReply.Type;
const VoiceMilliseconds = Schema.Number.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(600_000),
);
/** A Director turn answered as it is produced. Without `speech` the answer is text only. */
export const VoiceDirectorStreamInput = Schema.Struct({
  turn: VoiceDirectorTurn,
  speech: Schema.optional(
    Schema.Struct({
      voice: Schema.optional(Schema.String.check(Schema.isMaxLength(100))),
      speed: Schema.optional(
        Schema.Number.check(Schema.isGreaterThanOrEqualTo(0.75), Schema.isLessThanOrEqualTo(1.5)),
      ),
      /** `pcm` sends small pieces as they are made; `wav` sends one playable file per sentence. */
      format: VoiceLocalSpeakFormat,
    }),
  ),
  /** Measured by the client, from the last sound of the person's voice. Logged, never the words. */
  timing: Schema.optional(
    Schema.Struct({
      /** From their first sound to their last. Tells a pause in a sentence from later talk. */
      speechMs: Schema.optional(VoiceMilliseconds),
      transcriptReadyMs: Schema.optional(VoiceMilliseconds),
      requestSentMs: VoiceMilliseconds,
    }),
  ),
});
export type VoiceDirectorStreamInput = typeof VoiceDirectorStreamInput.Type;
/** The client heard its own speaker start. Measured from dialling, or from the person's last sound. */
export const VoiceSoundStarted = Schema.Struct({
  callId: VoiceDirectorTurn.fields.callId,
  kind: Schema.Literals(["greeting", "reply"]),
  firstAudioMs: VoiceMilliseconds,
});
export type VoiceSoundStarted = typeof VoiceSoundStarted.Type;
/** One line of a streamed Director turn. `index` ties a piece of audio to its sentence. */
export const VoiceDirectorStreamEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("sentence"),
    index: Schema.Number,
    text: Schema.String,
    /** A short sound of presence while a lookup runs. Not part of the answer or its history. */
    filler: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("audio"),
    index: Schema.Number,
    audioBase64: Schema.String,
    sampleRate: Schema.Number,
    mimeType: Schema.Literals(["audio/pcm", "audio/wav"]),
  }),
  /** Every piece of this sentence's audio was sent. `spoken` is false when none could be made. */
  Schema.Struct({
    type: Schema.Literal("spoken"),
    index: Schema.Number,
    spoken: Schema.Boolean,
    /** The natural voice answered but would not say it, so no other voice should either. */
    refused: Schema.optional(Schema.Boolean),
  }),
  /** The complete, validated answer. Screen actions and confirmations come only from here. */
  Schema.Struct({ type: Schema.Literal("reply"), reply: VoiceDirectorReply }),
  Schema.Struct({
    type: Schema.Literal("failed"),
    reason: Schema.Literals(["not_configured", "storage", "provider", "invalid_input", "disabled"]),
  }),
  Schema.Struct({ type: Schema.Literal("done") }),
]);
export type VoiceDirectorStreamEvent = typeof VoiceDirectorStreamEvent.Type;
/** The person paused: what they said so far, and whether they sound finished. */
export const VoiceTurnEndAnswer = Schema.Struct({
  text: Schema.String,
  /** False when no end-of-turn model answered in time; the client's own timer then decides. */
  scored: Schema.Boolean,
  complete: Schema.Boolean,
  /** How much silence, from the last sound, ends the turn if the person says nothing more. */
  silenceMs: Schema.Number,
  /** Whose voice the whole recording holds. Missing when no voice is enrolled. */
  speaker: Schema.optional(VoiceSpeaker),
  /** The owner beyond doubt. Their words count without it, but only this stops the Director at once. */
  clear: Schema.optional(Schema.Boolean),
  /** How long before the recording ended the enrolled person's own last word was. */
  quietMs: Schema.optional(Schema.Number),
  /** Somebody other than the enrolled person asked for quiet. Their words stay out of `text`. */
  stop: Schema.optional(Schema.Boolean),
});
export type VoiceTurnEndAnswer = typeof VoiceTurnEndAnswer.Type;
export const VoiceConversationAnswer = Schema.Struct({
  sessionId: Schema.String,
  sdp: Schema.String,
});
export class VoiceConversationError extends Schema.TaggedError<VoiceConversationError>()(
  "VoiceConversationError",
  {
    reason: Schema.Literals(["not_configured", "storage", "provider", "invalid_input", "disabled"]),
  },
  { httpApiStatus: 503 },
) {
  override get message(): string {
    return this.reason === "not_configured"
      ? "Connect an API key for the selected voice provider."
      : this.reason === "disabled"
        ? "Calling the Director is switched off on this machine."
        : this.reason === "provider"
          ? "Could not connect voice. Check API access and billing, then try again."
          : "Could not configure the voice connection.";
  }
}
class EnvironmentVoiceHttpApi extends HttpApiGroup.make("voice")
  .add(
    HttpApiEndpoint.post("polish", "/api/voice/polish", {
      headers: OptionalBearerHeaders,
      payload: DictationPolishInput,
      success: DictationPolishResult,
      error: [EnvironmentScopeRequiredError],
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.get("status", "/api/voice", {
      headers: OptionalBearerHeaders,
      success: VoiceConversationStatus,
      error: [EnvironmentScopeRequiredError, VoiceConversationError],
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.post("configure", "/api/voice/configure", {
      headers: OptionalBearerHeaders,
      payload: Schema.Struct({
        apiKey: Schema.String.check(Schema.isMaxLength(1024)),
        provider: Schema.optional(Schema.Literals(["openai", "elevenlabs", "gemini"])),
      }),
      success: VoiceConversationStatus,
      error: [EnvironmentScopeRequiredError, VoiceConversationError],
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.post("token", "/api/voice/elevenlabs-token", {
      headers: OptionalBearerHeaders,
      payload: Schema.Struct({ purpose: VoiceTokenPurpose }),
      success: VoiceTokenAnswer,
      error: [EnvironmentScopeRequiredError, VoiceConversationError],
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.post("create", "/api/voice/sessions", {
      headers: OptionalBearerHeaders,
      payload: VoiceConversationCreate,
      success: VoiceConversationAnswer,
      error: [EnvironmentScopeRequiredError, VoiceConversationError],
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.post("director", "/api/voice/director", {
      headers: OptionalBearerHeaders,
      payload: VoiceDirectorTurn,
      success: VoiceDirectorReply,
      error: [EnvironmentScopeRequiredError, VoiceConversationError],
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    // One JSON-encoded `VoiceDirectorStreamEvent` per line.
    HttpApiEndpoint.post("directorStream", "/api/voice/director-stream", {
      headers: OptionalBearerHeaders,
      payload: VoiceDirectorStreamInput,
      success: HttpApiSchema.StreamUint8Array({ contentType: "application/x-ndjson" }),
      error: [EnvironmentScopeRequiredError, VoiceConversationError],
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.post("turnEnd", "/api/voice/turn-end", {
      headers: OptionalBearerHeaders,
      payload: VoiceHearingInput,
      success: VoiceTurnEndAnswer,
      error: [EnvironmentScopeRequiredError, VoiceConversationError],
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.post("localTranscribe", "/api/voice/local-transcribe", {
      headers: OptionalBearerHeaders,
      payload: VoiceHearingInput,
      success: VoiceLocalTranscribeAnswer,
      error: [EnvironmentScopeRequiredError, VoiceConversationError],
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.get("voiceLock", "/api/voice/lock", {
      headers: OptionalBearerHeaders,
      success: VoiceLockStatus,
      error: [EnvironmentScopeRequiredError, VoiceConversationError],
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.post("changeVoiceLock", "/api/voice/lock", {
      headers: OptionalBearerHeaders,
      payload: VoiceLockChange,
      success: VoiceLockAnswer,
      error: [EnvironmentScopeRequiredError, VoiceConversationError],
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.post("localSpeak", "/api/voice/local-speak", {
      headers: OptionalBearerHeaders,
      payload: VoiceLocalSpeakInput,
      success: VoiceLocalSpeakAnswer,
      error: [EnvironmentScopeRequiredError, VoiceConversationError],
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.post("soundStarted", "/api/voice/sound-started", {
      headers: OptionalBearerHeaders,
      payload: VoiceSoundStarted,
      success: HttpApiSchema.NoContent,
      error: [EnvironmentScopeRequiredError, VoiceConversationError],
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.post("directorRing", "/api/voice/director-ring", {
      headers: OptionalBearerHeaders,
      payload: DirectorRingRequest,
      success: DirectorRingAnswer,
      error: [EnvironmentScopeRequiredError, VoiceConversationError],
    }).middleware(EnvironmentAuthenticatedAuth),
  ) {}

export class EnvironmentHttpApi extends HttpApi.make("environment")
  .add(EnvironmentMetadataHttpApi)
  .add(EnvironmentAuthHttpApi)
  .add(EnvironmentOrchestrationHttpApi)
  .add(EnvironmentPullRequestsHttpApi)
  .add(EnvironmentReviewHttpApi)
  .add(EnvironmentDirectorHttpApi)
  .add(EnvironmentProjectsHttpApi)
  .add(EnvironmentConnectHttpApi)
  .add(EnvironmentModelSharesHttpApi)
  .add(EnvironmentVoiceHttpApi) {}
