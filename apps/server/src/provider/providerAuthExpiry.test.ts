import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId, ServerProvider } from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_REFRESH_TOKEN_TTL_DAYS,
  MS_PER_DAY,
  computeAuthExpiry,
  computeCodexAuthExpiry,
  computeRefreshExpiresAtIso,
  readClaudeAuthExpiry,
} from "./providerAuthExpiry.ts";
import { hydrateCachedProvider } from "./providerStatusCache.ts";

const NOW_ISO = "2026-06-01T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const decodeServerProvider = Schema.decodeSync(ServerProvider);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const toIso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

describe("providerAuthExpiry", () => {
  it("computes authExpiry for ISO timestamps, epoch millis, fractional days, and expired tokens", () => {
    const thirtyDaysLater = toIso(NOW_MS + 30 * MS_PER_DAY);
    assert.deepStrictEqual(
      computeAuthExpiry({ expiresAt: thirtyDaysLater, kind: "refresh", nowMs: NOW_MS }),
      {
        expiresAt: thirtyDaysLater,
        kind: "refresh",
        daysRemaining: 30,
      },
    );

    const sixHoursLaterMs = NOW_MS + 6 * 60 * 60 * 1000;
    assert.deepStrictEqual(
      computeAuthExpiry({ expiresAt: sixHoursLaterMs, kind: "session", nowMs: NOW_MS }),
      {
        expiresAt: toIso(sixHoursLaterMs),
        kind: "session",
        daysRemaining: 0.3,
      },
    );

    const expiredIso = toIso(NOW_MS - 2 * MS_PER_DAY);
    assert.deepStrictEqual(
      computeAuthExpiry({ expiresAt: expiredIso, kind: "refresh", nowMs: NOW_MS }),
      {
        expiresAt: expiredIso,
        kind: "refresh",
        daysRemaining: 0,
      },
    );

    assert.isUndefined(
      computeAuthExpiry({ expiresAt: "not-a-date", kind: "session", nowMs: NOW_MS }),
    );
    assert.isUndefined(
      computeAuthExpiry({ expiresAt: Number.NaN, kind: "session", nowMs: NOW_MS }),
    );
    assert.isUndefined(
      computeAuthExpiry({ expiresAt: Number.MAX_SAFE_INTEGER, kind: "session", nowMs: NOW_MS }),
    );
  });

  it("computes refreshExpiresAt defaulting to authenticatedAt + 30 days and honoring explicit TTL", () => {
    assert.strictEqual(
      computeRefreshExpiresAtIso({ authenticatedAtMs: NOW_MS, hasRefreshToken: true }),
      toIso(NOW_MS + DEFAULT_REFRESH_TOKEN_TTL_DAYS * MS_PER_DAY),
    );

    assert.strictEqual(
      computeRefreshExpiresAtIso({
        authenticatedAtMs: NOW_MS,
        hasRefreshToken: true,
        refreshTokenExpiresInSeconds: 14 * 24 * 60 * 60,
      }),
      toIso(NOW_MS + 14 * MS_PER_DAY),
    );

    assert.isUndefined(
      computeRefreshExpiresAtIso({ authenticatedAtMs: NOW_MS, hasRefreshToken: false }),
    );
  });

  it("derives Codex authExpiry without leaking any secret tokens", () => {
    const secretAccess = "eyJ-super-secret-access-token";
    const secretRefresh = "rt_super_secret_refresh_token";

    // Explicit refreshExpiresAt
    const refreshExpiresAt = toIso(NOW_MS + 25 * MS_PER_DAY);
    const withExplicit = computeCodexAuthExpiry(
      {
        expiresAt: NOW_MS + 3600_000,
        refreshToken: secretRefresh,
        authenticatedAt: toIso(NOW_MS - 5 * MS_PER_DAY),
        refreshExpiresAt,
      },
      NOW_MS,
    );
    assert.deepStrictEqual(withExplicit, {
      expiresAt: refreshExpiresAt,
      kind: "refresh",
      daysRemaining: 25,
    });
    assert.notInclude(encodeJson(withExplicit), secretAccess);
    assert.notInclude(encodeJson(withExplicit), secretRefresh);
    assert.sameMembers(Object.keys(withExplicit!), ["expiresAt", "kind", "daysRemaining"]);

    // Derived from authenticatedAt + 30 days when refreshExpiresAt omitted
    const derived = computeCodexAuthExpiry(
      {
        expiresAt: NOW_MS + 3600_000,
        refreshToken: secretRefresh,
        authenticatedAt: toIso(NOW_MS - 10 * MS_PER_DAY),
      },
      NOW_MS,
    );
    assert.deepStrictEqual(derived, {
      expiresAt: toIso(NOW_MS + 20 * MS_PER_DAY),
      kind: "refresh",
      daysRemaining: 20,
    });

    // Legacy stored credential without authenticatedAt or refreshExpiresAt falls back to session expiry
    const legacy = computeCodexAuthExpiry(
      {
        expiresAt: NOW_MS + 12 * 60 * 60 * 1000,
        refreshToken: secretRefresh,
      },
      NOW_MS,
    );
    assert.deepStrictEqual(legacy, {
      expiresAt: toIso(NOW_MS + 12 * 60 * 60 * 1000),
      kind: "session",
      daysRemaining: 0.5,
    });
  });

  it.effect("reads Claude .credentials.json expiresAt without exposing tokens", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "claude-expiry-" });
      const expiresAtMs = NOW_MS + 48 * 60 * 60 * 1000;
      const secretAccess = "sk-ant-oat01-secret-access";
      const secretRefresh = "sk-ant-ort01-secret-refresh";

      yield* TestClock.setTime(NOW_MS);
      yield* fs.writeFileString(
        path.join(dir, ".credentials.json"),
        encodeJson({
          claudeAiOauth: {
            accessToken: secretAccess,
            refreshToken: secretRefresh,
            expiresAt: expiresAtMs,
          },
        }),
      );

      const linuxResult = yield* readClaudeAuthExpiry(dir).pipe(
        Effect.provideService(HostProcessPlatform, "linux"),
      );
      assert.deepStrictEqual(linuxResult, {
        expiresAt: toIso(expiresAtMs),
        kind: "session",
        daysRemaining: 2,
      });
      assert.notInclude(encodeJson(linuxResult), secretAccess);
      assert.notInclude(encodeJson(linuxResult), secretRefresh);

      const darwinResult = yield* readClaudeAuthExpiry(dir).pipe(
        Effect.provideService(HostProcessPlatform, "darwin"),
      );
      assert.isUndefined(darwinResult);

      const missingResult = yield* readClaudeAuthExpiry(path.join(dir, "missing")).pipe(
        Effect.provideService(HostProcessPlatform, "linux"),
      );
      assert.isUndefined(missingResult);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("round-trips ServerProvider contract with authExpiry and preserves it through cache hydration", () => {
    const authExpiry = {
      expiresAt: "2026-07-01T12:00:00.000Z",
      kind: "refresh" as const,
      daysRemaining: 30,
    };
    const snapshot = decodeServerProvider({
      instanceId: ProviderInstanceId.make("codex"),
      driver: "codex",
      enabled: true,
      installed: true,
      version: "0.160.1",
      status: "ready",
      auth: { status: "authenticated", label: "ChatGPT" },
      authExpiry,
      checkedAt: NOW_ISO,
      models: [],
    });
    assert.deepStrictEqual(snapshot.authExpiry, authExpiry);

    const hydrated = hydrateCachedProvider({
      cachedProvider: snapshot,
      fallbackProvider: (({ authExpiry: _dropped, ...rest }) => rest)(snapshot),
    });
    assert.deepStrictEqual(hydrated.authExpiry, authExpiry);
  });
});
