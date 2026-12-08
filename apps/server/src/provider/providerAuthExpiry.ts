/**
 * Non-sensitive OAuth token expiry metadata helpers for provider snapshots.
 *
 * Strictly extracts/computes expiry timestamps and remaining days — never
 * reads, stores, or returns access tokens, refresh tokens, or other secrets.
 *
 * @module provider/providerAuthExpiry
 */
import type { ServerProviderAuthExpiry, ServerProviderAuthExpiryKind } from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export const MS_PER_DAY = 24 * 60 * 60 * 1000;
export const DEFAULT_REFRESH_TOKEN_TTL_DAYS = 30;
export const DEFAULT_REFRESH_TOKEN_TTL_MS = DEFAULT_REFRESH_TOKEN_TTL_DAYS * MS_PER_DAY;

const formatEpochMsIso = (epochMs: number): string | undefined => {
  const dt = DateTime.make(epochMs);
  return Option.isSome(dt) ? DateTime.formatIso(dt.value) : undefined;
};

const parseEpochMs = (value: string | number): number | undefined => {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? value : undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
};

/**
 * Computes non-sensitive expiry metadata for a provider snapshot.
 * `daysRemaining` is clamped at `0` and rounded to 1 decimal place.
 */
export const computeAuthExpiry = (input: {
  readonly expiresAt: string | number;
  readonly kind: ServerProviderAuthExpiryKind;
  readonly nowMs: number;
}): ServerProviderAuthExpiry | undefined => {
  if (!Number.isFinite(input.nowMs)) return undefined;
  const expiresAtMs = parseEpochMs(input.expiresAt);
  if (expiresAtMs === undefined) return undefined;
  const expiresAtIso = formatEpochMsIso(expiresAtMs);
  if (expiresAtIso === undefined) return undefined;
  const remainingDaysRaw = (expiresAtMs - input.nowMs) / MS_PER_DAY;
  const daysRemaining = remainingDaysRaw <= 0 ? 0 : Math.round(remainingDaysRaw * 10) / 10;
  return {
    expiresAt: expiresAtIso,
    kind: input.kind,
    daysRemaining,
  };
};

/**
 * Computes default `refreshExpiresAt` ISO timestamp when a refresh token is
 * present. Uses an explicit `refreshTokenExpiresInSeconds` when provided,
 * otherwise defaults to `authenticatedAtMs + 30 days`.
 */
export const computeRefreshExpiresAtIso = (input: {
  readonly authenticatedAtMs: number;
  readonly hasRefreshToken: boolean;
  readonly refreshTokenExpiresInSeconds?: number;
}): string | undefined => {
  if (!input.hasRefreshToken || !Number.isFinite(input.authenticatedAtMs)) {
    return undefined;
  }
  const ttlMs =
    input.refreshTokenExpiresInSeconds !== undefined &&
    Number.isFinite(input.refreshTokenExpiresInSeconds) &&
    input.refreshTokenExpiresInSeconds > 0
      ? input.refreshTokenExpiresInSeconds * 1000
      : DEFAULT_REFRESH_TOKEN_TTL_MS;
  return formatEpochMsIso(input.authenticatedAtMs + ttlMs);
};

export interface CodexAuthExpirySource {
  readonly expiresAt: number;
  readonly refreshToken: string | null;
  readonly authenticatedAt?: string;
  readonly refreshExpiresAt?: string;
}

/**
 * Derives non-sensitive `ServerProviderAuthExpiry` for managed Codex OAuth
 * credentials. Prefers persisted `refreshExpiresAt`, falls back to
 * `authenticatedAt + 30 days` when a refresh token exists, and finally falls
 * back to the access-token session `expiresAt` for legacy stored records.
 */
export const computeCodexAuthExpiry = (
  credentials: CodexAuthExpirySource,
  nowMs: number,
): ServerProviderAuthExpiry | undefined => {
  if (credentials.refreshExpiresAt) {
    const refreshExpiry = computeAuthExpiry({
      expiresAt: credentials.refreshExpiresAt,
      kind: "refresh",
      nowMs,
    });
    if (refreshExpiry) return refreshExpiry;
  }

  if (credentials.refreshToken && credentials.authenticatedAt) {
    const authMs = parseEpochMs(credentials.authenticatedAt);
    if (authMs !== undefined) {
      const derived = computeAuthExpiry({
        expiresAt: authMs + DEFAULT_REFRESH_TOKEN_TTL_MS,
        kind: "refresh",
        nowMs,
      });
      if (derived) return derived;
    }
  }

  return computeAuthExpiry({
    expiresAt: credentials.expiresAt,
    kind: "session",
    nowMs,
  });
};

const ClaudeCredentialsExpirySchema = Schema.Struct({
  claudeAiOauth: Schema.optional(
    Schema.Struct({
      expiresAt: Schema.optional(Schema.Union([Schema.Finite, Schema.String])),
    }),
  ),
});
const decodeClaudeCredentialsExpiry = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ClaudeCredentialsExpirySchema),
);

/**
 * Reads only the non-sensitive OAuth `expiresAt` timestamp from Claude CLI's
 * `.credentials.json` (on non-darwin platforms where the file exists).
 * Never extracts or exposes tokens or secrets.
 */
export const readClaudeAuthExpiry = Effect.fn("readClaudeAuthExpiry")(function* (
  configDir: string,
): Effect.fn.Return<
  ServerProviderAuthExpiry | undefined,
  never,
  FileSystem.FileSystem | Path.Path
> {
  if ((yield* HostProcessPlatform) === "darwin") return undefined;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const raw = yield* fs
    .readFileString(path.join(configDir, ".credentials.json"))
    .pipe(Effect.orElseSucceed(() => undefined));
  if (!raw) return undefined;
  const parsed = yield* decodeClaudeCredentialsExpiry(raw).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  const expiresAt = parsed?.claudeAiOauth?.expiresAt;
  if (expiresAt === undefined) return undefined;
  const nowMs = yield* Clock.currentTimeMillis;
  return computeAuthExpiry({
    expiresAt,
    kind: "session",
    nowMs,
  });
});
