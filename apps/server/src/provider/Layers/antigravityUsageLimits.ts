import { HostProcessArchitecture, HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as NodeCrypto from "node:crypto";
import type {
  AntigravityAuthMethod,
  ServerProviderAuthExpiry,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "../providerUsageLimits.ts";
import { computeAuthExpiry } from "../providerAuthExpiry.ts";

const DEFAULT_PROD_CCPA_ENDPOINT = "https://cloudcode-pa.googleapis.com";
const DEFAULT_DAILY_CCPA_ENDPOINT = "https://daily-cloudcode-pa.googleapis.com";
const DEFAULT_TOKEN_URI = "https://oauth2.googleapis.com/token";
const GOOGLE_USERINFO_URL = "https://www.googleapis.com/oauth2/v2/userinfo";
const TOKEN_EXPIRY_SKEW_MS = 2 * 60_000;
const DEFAULT_ACCESS_TOKEN_TTL_MS = 55 * 60_000;
const SESSION_WINDOW_MINS = 5 * 60;
const WEEKLY_WINDOW_MINS = 7 * 24 * 60;
const REQUEST_TIMEOUT = "10 seconds";

const AntigravityTokenFile = Schema.Struct({
  client_id: Schema.optional(Schema.String),
  client_secret: Schema.optional(Schema.String),
  refresh_token: Schema.optional(Schema.String),
  token_uri: Schema.optional(Schema.String),
  token: Schema.optional(Schema.String),
  expiry: Schema.optional(Schema.String),
  project_id: Schema.optional(Schema.String),
});
const decodeTokenFile = Schema.decodeEffect(Schema.fromJsonString(AntigravityTokenFile));

const OAuthTokenResponse = Schema.Struct({
  access_token: Schema.String,
  expires_in: Schema.optional(Schema.Number),
});

const CodeAssistTier = Schema.Struct({
  id: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  usesGcpTos: Schema.optional(Schema.Boolean),
});

const LoadCodeAssistResponse = Schema.Struct({
  currentTier: Schema.optional(CodeAssistTier),
  paidTier: Schema.optional(CodeAssistTier),
  cloudaicompanionProject: Schema.optional(Schema.String),
});

const QuotaSummaryBucket = Schema.Struct({
  bucketId: Schema.optional(Schema.String),
  displayName: Schema.optional(Schema.String),
  window: Schema.optional(Schema.String),
  resetTime: Schema.optional(Schema.String),
  remainingFraction: Schema.optional(Schema.Number),
  disabled: Schema.optional(Schema.Boolean),
});

const QuotaSummaryGroup = Schema.Struct({
  displayName: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  buckets: Schema.optional(Schema.Array(QuotaSummaryBucket)),
});

export const AntigravityQuotaSummaryResponse = Schema.Struct({
  groups: Schema.optional(Schema.Array(QuotaSummaryGroup)),
  buckets: Schema.optional(Schema.Array(QuotaSummaryBucket)),
});
export type AntigravityQuotaSummary = typeof AntigravityQuotaSummaryResponse.Type;

const GoogleUserInfoResponse = Schema.Struct({
  email: Schema.optional(Schema.String),
});

export interface CachedAntigravityAccessToken {
  readonly accessToken: string;
  readonly expiresAtMs: number;
}

export interface AntigravityAccountSnapshot {
  readonly email: string | undefined;
  readonly plan: string | undefined;
  readonly usageLimits: ServerProviderUsageLimits | undefined;
  readonly authExpiry?: ServerProviderAuthExpiry | undefined;
}

export function buildAntigravityUserAgent(input?: {
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly version?: string;
}): string {
  const platform = input?.platform ?? HostProcessPlatform.defaultValue();
  const arch = input?.arch ?? HostProcessArchitecture.defaultValue();
  const osType =
    platform === "darwin"
      ? "darwin"
      : platform === "win32"
        ? "windows"
        : platform === "linux"
          ? "linux"
          : String(platform);
  const archName = arch === "x64" ? "x86_64" : arch;
  const version = input?.version?.trim() || "unknown";
  // Cloud Code Private API attributes requests to ClientType_ANTIGRAVITY from
  // the `antigravity` product token; omitting it yields UNSUPPORTED_CLIENT.
  return `antigravity/acp/${version} (aidev_client; os_type=${osType}; arch=${archName}; host_path=codewrench/unknown; proxy_client=antigravity/sdk)`;
}

export function resolveAntigravityCcpaEndpoint(
  environment: NodeJS.ProcessEnv,
  paidTierUsesGcpTos: boolean | undefined,
): string {
  const override = environment.AGY_ACP_CCPA_BASE_URL?.trim();
  if (override) {
    return override.replace(/\/+$/, "");
  }
  return paidTierUsesGcpTos === true ? DEFAULT_PROD_CCPA_ENDPOINT : DEFAULT_DAILY_CCPA_ENDPOINT;
}

function groupPrefix(groupDisplayName: string | undefined, bucketId: string): string | undefined {
  const lowerId = bucketId.toLowerCase();
  const display = groupDisplayName?.trim();
  if (lowerId.startsWith("gemini-") || (display && /\bgemini\b/i.test(display))) {
    return "Gemini";
  }
  if (lowerId.startsWith("3p-") || (display && /\b(?:claude|gpt)\b/i.test(display))) {
    return "Claude & GPT";
  }
  return display || undefined;
}

function mapBucket(
  bucket: typeof QuotaSummaryBucket.Type,
  groupDisplayName: string | undefined,
): ServerProviderUsageWindow | undefined {
  if (bucket.disabled === true) return undefined;
  const id = bucket.bucketId?.trim();
  const remaining = bucket.remainingFraction;
  if (!id || remaining === undefined || !Number.isFinite(remaining)) return undefined;

  const rawWindow = bucket.window?.trim().toLowerCase();
  const kind: ServerProviderUsageWindow["kind"] =
    rawWindow === "5h" ? "session" : rawWindow === "weekly" ? "weekly" : "other";
  const windowDurationMins =
    kind === "session" ? SESSION_WINDOW_MINS : kind === "weekly" ? WEEKLY_WINDOW_MINS : undefined;
  const prefix = groupPrefix(groupDisplayName, id);
  const suffix =
    kind === "session"
      ? "5h"
      : kind === "weekly"
        ? "Weekly"
        : bucket.displayName?.trim() || bucket.window?.trim() || id;
  const label = prefix ? `${prefix} · ${suffix}` : suffix;
  const reset = bucket.resetTime ? DateTime.make(bucket.resetTime) : Option.none();

  return {
    id,
    kind,
    label,
    usedPercent: clampPercent(Math.round((1 - remaining) * 10_000) / 100),
    ...(Option.isSome(reset) ? { resetsAt: DateTime.formatIso(reset.value) } : {}),
    ...(windowDurationMins !== undefined ? { windowDurationMins } : {}),
  };
}

export function antigravityQuotaSummaryToLimits(
  summary: AntigravityQuotaSummary,
  input: {
    readonly checkedAt: string;
    readonly credentialFingerprint?: string;
  },
): ServerProviderUsageLimits {
  const windows: ServerProviderUsageWindow[] = [];
  const seen = new Set<string>();

  const pushBucket = (
    bucket: typeof QuotaSummaryBucket.Type,
    groupDisplayName: string | undefined,
  ) => {
    const mapped = mapBucket(bucket, groupDisplayName);
    if (!mapped || seen.has(mapped.id)) return;
    seen.add(mapped.id);
    windows.push(mapped);
  };

  if (summary.groups && summary.groups.length > 0) {
    for (const group of summary.groups) {
      for (const bucket of group.buckets ?? []) {
        pushBucket(bucket, group.displayName);
      }
    }
  } else if (summary.buckets && summary.buckets.length > 0) {
    for (const bucket of summary.buckets) {
      pushBucket(bucket, undefined);
    }
  }

  if (windows.length === 0) {
    return makeUnavailableUsageLimits({
      checkedAt: input.checkedAt,
      reason: "probeFailed",
      message: "Antigravity did not report usage windows.",
    });
  }

  return {
    ...makeUsageLimits({ checkedAt: input.checkedAt, windows }),
    ...(input.credentialFingerprint ? { credentialFingerprint: input.credentialFingerprint } : {}),
  };
}

function tokenFingerprint(tokenFile: typeof AntigravityTokenFile.Type): string | undefined {
  const secret = tokenFile.refresh_token?.trim() || tokenFile.token?.trim();
  if (!secret) return undefined;
  return NodeCrypto.createHash("sha256").update(secret).digest("hex");
}

function cachedOrStoredAccessToken(
  tokenFile: typeof AntigravityTokenFile.Type,
  fingerprint: string | undefined,
  tokenCache: Map<string, CachedAntigravityAccessToken> | undefined,
  nowMs: number,
): string | undefined {
  if (fingerprint && tokenCache) {
    const cached = tokenCache.get(fingerprint);
    if (cached && cached.expiresAtMs - TOKEN_EXPIRY_SKEW_MS > nowMs) {
      return cached.accessToken;
    }
  }
  const stored = tokenFile.token?.trim();
  if (!stored) return undefined;
  const expiry = tokenFile.expiry ? DateTime.make(tokenFile.expiry) : Option.none();
  if (
    Option.isSome(expiry) &&
    DateTime.toEpochMillis(expiry.value) - TOKEN_EXPIRY_SKEW_MS > nowMs
  ) {
    return stored;
  }
  return undefined;
}

class UnauthorizedStatusError extends Data.TaggedError("UnauthorizedStatusError")<{}> {}

class AntigravityTokenRefreshError extends Data.TaggedError("AntigravityTokenRefreshError")<{
  readonly message: string;
}> {}

const refreshAccessToken = Effect.fn("refreshAntigravityAccessToken")(function* (
  tokenFile: typeof AntigravityTokenFile.Type,
  fingerprint: string | undefined,
  tokenCache: Map<string, CachedAntigravityAccessToken> | undefined,
  nowMs: number,
) {
  const clientId = tokenFile.client_id?.trim();
  const clientSecret = tokenFile.client_secret?.trim();
  const refreshToken = tokenFile.refresh_token?.trim();
  if (!clientId || !clientSecret || !refreshToken) {
    return yield* new AntigravityTokenRefreshError({
      message: "Missing OAuth refresh credentials.",
    });
  }
  const tokenUri = tokenFile.token_uri?.trim() || DEFAULT_TOKEN_URI;
  const form = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  });
  const client = yield* HttpClient.HttpClient;
  const response = yield* client.execute(
    HttpClientRequest.post(tokenUri).pipe(
      HttpClientRequest.setHeader("accept", "application/json"),
      HttpClientRequest.bodyText(form.toString(), "application/x-www-form-urlencoded"),
    ),
  );
  const body = yield* HttpClientResponse.schemaBodyJson(OAuthTokenResponse)(
    yield* HttpClientResponse.filterStatusOk(response),
  );
  const accessToken = body.access_token.trim();
  if (!accessToken) {
    return yield* new AntigravityTokenRefreshError({
      message: "OAuth token refresh returned an empty access token.",
    });
  }
  const ttlMs =
    body.expires_in !== undefined && Number.isFinite(body.expires_in) && body.expires_in > 0
      ? body.expires_in * 1000
      : DEFAULT_ACCESS_TOKEN_TTL_MS;
  if (fingerprint && tokenCache) {
    tokenCache.set(fingerprint, { accessToken, expiresAtMs: nowMs + ttlMs });
  }
  return accessToken;
});

const fetchQuotaWithAccessToken = Effect.fn("fetchAntigravityQuotaWithAccessToken")(
  function* (input: {
    readonly accessToken: string;
    readonly environment: NodeJS.ProcessEnv;
    readonly userAgent: string;
    readonly fallbackProjectId: string | undefined;
    readonly checkedAt: string;
    readonly credentialFingerprint: string | undefined;
  }) {
    const client = yield* HttpClient.HttpClient;
    const bootstrapEndpoint =
      input.environment.AGY_ACP_CCPA_BASE_URL?.trim().replace(/\/+$/, "") ||
      DEFAULT_PROD_CCPA_ENDPOINT;

    const postCcpa = <S extends Schema.Top & { readonly DecodingServices: never }>(
      url: string,
      payload: Record<string, unknown>,
      schema: S,
    ) =>
      Effect.gen(function* () {
        const response = yield* client.execute(
          HttpClientRequest.post(url).pipe(
            HttpClientRequest.bearerToken(input.accessToken),
            HttpClientRequest.setHeader("user-agent", input.userAgent),
            HttpClientRequest.bodyJsonUnsafe(payload),
          ),
        );
        if (response.status === 401) {
          return yield* new UnauthorizedStatusError();
        }
        const ok = yield* HttpClientResponse.filterStatusOk(response);
        return yield* HttpClientResponse.schemaBodyJson(schema)(ok);
      });

    const onboard = yield* postCcpa(
      `${bootstrapEndpoint}/v1internal:loadCodeAssist`,
      { metadata: { ideType: "ANTIGRAVITY" } },
      LoadCodeAssistResponse,
    );
    const plan = onboard.paidTier?.name?.trim() || onboard.currentTier?.name?.trim() || undefined;
    const project = onboard.cloudaicompanionProject?.trim() || input.fallbackProjectId;
    const quotaEndpoint = resolveAntigravityCcpaEndpoint(
      input.environment,
      onboard.paidTier?.usesGcpTos,
    );

    const [quota, email] = yield* Effect.all(
      [
        postCcpa(
          `${quotaEndpoint}/v1internal:retrieveUserQuotaSummary`,
          project ? { project } : {},
          AntigravityQuotaSummaryResponse,
        ),
        client
          .execute(
            HttpClientRequest.get(GOOGLE_USERINFO_URL).pipe(
              HttpClientRequest.bearerToken(input.accessToken),
            ),
          )
          .pipe(
            Effect.flatMap(HttpClientResponse.filterStatusOk),
            Effect.flatMap(HttpClientResponse.schemaBodyJson(GoogleUserInfoResponse)),
            Effect.map((info) => info.email?.trim() || undefined),
            Effect.orElseSucceed(() => undefined),
          ),
      ],
      { concurrency: "unbounded" },
    );

    return {
      email,
      plan,
      usageLimits: antigravityQuotaSummaryToLimits(quota, {
        checkedAt: input.checkedAt,
        ...(input.credentialFingerprint
          ? { credentialFingerprint: input.credentialFingerprint }
          : {}),
      }),
    } satisfies AntigravityAccountSnapshot;
  },
);

/**
 * Reads the instance's saved Antigravity personal Google OAuth token and
 * queries Cloud Code Private API for its subscription quota summary, plan tier,
 * and email. Non-personal auth methods (API keys, enterprise, agent platform)
 * report `unsupported`. Missing personal credentials return no limits so
 * signed-out instances do not raise probe errors.
 */
export const readAntigravityAccount = Effect.fn("readAntigravityAccount")(function* (input: {
  readonly profileDirectory: string;
  readonly authMethod: AntigravityAuthMethod;
  readonly environment?: NodeJS.ProcessEnv;
  readonly version?: string;
  readonly tokenCache?: Map<string, CachedAntigravityAccessToken>;
}): Effect.fn.Return<
  AntigravityAccountSnapshot,
  never,
  HttpClient.HttpClient | FileSystem.FileSystem | Path.Path
> {
  const now = yield* DateTime.now;
  const checkedAt = DateTime.formatIso(now);
  const nowMs = DateTime.toEpochMillis(now);

  if (input.authMethod !== "oauth-personal") {
    return {
      email: undefined,
      plan: undefined,
      usageLimits: makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" }),
    };
  }

  const probeFailed: AntigravityAccountSnapshot = {
    email: undefined,
    plan: undefined,
    usageLimits: makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: "Antigravity could not read usage limits.",
    }),
  };

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tokenPath = path.join(input.profileDirectory, "antigravity-acp", "acp_token.json");
  const rawToken = yield* fs.readFileString(tokenPath).pipe(
    Effect.map((content) => ({ found: true as const, content })),
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound"
          ? Effect.succeed({ found: false as const, content: "" })
          : Effect.fail(error),
    }),
    Effect.option,
  );
  if (Option.isNone(rawToken)) {
    return probeFailed;
  }
  if (!rawToken.value.found) {
    return { email: undefined, plan: undefined, usageLimits: undefined };
  }

  const tokenFile = yield* decodeTokenFile(rawToken.value.content).pipe(Effect.option);
  if (Option.isNone(tokenFile)) {
    return probeFailed;
  }

  const fingerprint = tokenFingerprint(tokenFile.value);
  const environment = input.environment ?? process.env;
  const platform = yield* HostProcessPlatform;
  const arch = yield* HostProcessArchitecture;
  const userAgent = buildAntigravityUserAgent({
    platform,
    arch,
    ...(input.version ? { version: input.version } : {}),
  });
  const fallbackProjectId = tokenFile.value.project_id?.trim() || undefined;

  return yield* Effect.gen(function* () {
    const cachedToken = cachedOrStoredAccessToken(
      tokenFile.value,
      fingerprint,
      input.tokenCache,
      nowMs,
    );
    const initialToken =
      cachedToken ??
      (yield* refreshAccessToken(tokenFile.value, fingerprint, input.tokenCache, nowMs));
    const resolveAuthExpiry = (): ServerProviderAuthExpiry | undefined => {
      const cachedExpiry = fingerprint
        ? input.tokenCache?.get(fingerprint)?.expiresAtMs
        : undefined;
      const source = cachedExpiry ?? tokenFile.value.expiry;
      return source !== undefined
        ? computeAuthExpiry({ expiresAt: source, kind: "session", nowMs })
        : undefined;
    };

    const runFetch = (accessToken: string) =>
      fetchQuotaWithAccessToken({
        accessToken,
        environment,
        userAgent,
        fallbackProjectId,
        checkedAt,
        credentialFingerprint: fingerprint,
      }).pipe(
        Effect.map((snapshot) => {
          const authExpiry = resolveAuthExpiry();
          return authExpiry ? { ...snapshot, authExpiry } : snapshot;
        }),
      );

    return yield* runFetch(initialToken).pipe(
      Effect.catchIf(
        (error): error is UnauthorizedStatusError =>
          error instanceof UnauthorizedStatusError && cachedToken !== undefined,
        () =>
          Effect.gen(function* () {
            if (fingerprint) {
              input.tokenCache?.delete(fingerprint);
            }
            const refreshed = yield* refreshAccessToken(
              tokenFile.value,
              fingerprint,
              input.tokenCache,
              nowMs,
            );
            return yield* runFetch(refreshed);
          }),
      ),
    );
  }).pipe(
    Effect.timeout(REQUEST_TIMEOUT),
    Effect.orElseSucceed(() => probeFailed),
  );
});
