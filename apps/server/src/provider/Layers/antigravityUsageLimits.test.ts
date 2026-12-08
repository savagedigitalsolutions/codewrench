import { describe, expect, it } from "@effect/vitest";
import { NodeServices } from "@effect/platform-node";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";
import {
  antigravityQuotaSummaryToLimits,
  buildAntigravityUserAgent,
  readAntigravityAccount,
  resolveAntigravityCcpaEndpoint,
  type CachedAntigravityAccessToken,
} from "./antigravityUsageLimits.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const withNodeServices = <A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>,
) => Effect.scoped(effect).pipe(Effect.provide(NodeServices.layer));

describe("Antigravity usage limits", () => {
  const checkedAt = "2026-11-26T08:00:00.000Z";

  it("maps Gemini and 3P 5h/weekly quota buckets with remaining fractions and reset times", () => {
    const limits = antigravityQuotaSummaryToLimits(
      {
        groups: [
          {
            displayName: "Gemini Models",
            buckets: [
              {
                bucketId: "gemini-weekly",
                displayName: "Weekly Limit Remaining",
                window: "weekly",
                resetTime: "2026-12-03T07:41:57Z",
                remainingFraction: 0.74,
              },
              {
                bucketId: "gemini-5h",
                displayName: "Five Hour Limit Remaining",
                window: "5h",
                resetTime: "2026-11-26T12:41:57Z",
                remainingFraction: 0.01,
              },
            ],
          },
          {
            displayName: "Claude and GPT models",
            buckets: [
              {
                bucketId: "3p-weekly",
                displayName: "Weekly Limit Remaining",
                window: "weekly",
                remainingFraction: 1,
              },
              {
                bucketId: "3p-5h",
                displayName: "Five Hour Limit Remaining",
                window: "5h",
                remainingFraction: 1,
              },
            ],
          },
        ],
      },
      { checkedAt, credentialFingerprint: "abc123" },
    );

    expect(limits.credentialFingerprint).toBe("abc123");
    expect(limits.unavailable).toBeUndefined();
    expect(limits.windows).toEqual([
      {
        id: "3p-5h",
        kind: "session",
        label: "Claude & GPT · 5h",
        usedPercent: 0,
        windowDurationMins: 300,
      },
      {
        id: "gemini-5h",
        kind: "session",
        label: "Gemini · 5h",
        usedPercent: 99,
        resetsAt: "2026-11-26T12:41:57.000Z",
        windowDurationMins: 300,
      },
      {
        id: "3p-weekly",
        kind: "weekly",
        label: "Claude & GPT · Weekly",
        usedPercent: 0,
        windowDurationMins: 10080,
      },
      {
        id: "gemini-weekly",
        kind: "weekly",
        label: "Gemini · Weekly",
        usedPercent: 26,
        resetsAt: "2026-12-03T07:41:57.000Z",
        windowDurationMins: 10080,
      },
    ]);
  });

  it("skips disabled buckets, supports top-level buckets fallback, and reports probeFailed when empty", () => {
    const fallback = antigravityQuotaSummaryToLimits(
      {
        buckets: [
          {
            bucketId: "gemini-5h",
            window: "5h",
            remainingFraction: 0.5,
            disabled: true,
          },
          {
            bucketId: "gemini-weekly",
            window: "weekly",
            remainingFraction: -0.2,
          },
        ],
      },
      { checkedAt },
    );
    expect(fallback.windows).toEqual([
      {
        id: "gemini-weekly",
        kind: "weekly",
        label: "Gemini · Weekly",
        usedPercent: 100,
        windowDurationMins: 10080,
      },
    ]);

    const empty = antigravityQuotaSummaryToLimits({ groups: [] }, { checkedAt });
    expect(empty.unavailable?.reason).toBe("probeFailed");
    expect(empty.windows).toEqual([]);
  });

  it("selects CCPA endpoint from env override or paidTier.usesGcpTos", () => {
    expect(resolveAntigravityCcpaEndpoint({}, false)).toBe(
      "https://daily-cloudcode-pa.googleapis.com",
    );
    expect(resolveAntigravityCcpaEndpoint({}, undefined)).toBe(
      "https://daily-cloudcode-pa.googleapis.com",
    );
    expect(resolveAntigravityCcpaEndpoint({}, true)).toBe("https://cloudcode-pa.googleapis.com");
    expect(
      resolveAntigravityCcpaEndpoint(
        { AGY_ACP_CCPA_BASE_URL: "https://custom-ccpa.example.test/" },
        false,
      ),
    ).toBe("https://custom-ccpa.example.test");
  });

  it("builds an Antigravity user agent that carries the antigravity client token", () => {
    expect(
      buildAntigravityUserAgent({ platform: "linux", arch: "x64", version: "1.1.1" }),
    ).toContain("antigravity/acp/1.1.1");
    expect(
      buildAntigravityUserAgent({ platform: "win32", arch: "arm64", version: "1.1.1" }),
    ).toContain("os_type=windows; arch=arm64");
  });

  it.effect("reports unsupported for non-personal auth methods without touching disk", () =>
    Effect.gen(function* () {
      const client = HttpClient.make(() => Effect.die(new Error("unexpected HTTP request")));
      for (const authMethod of ["gemini-api-key", "oauth-business", "agent-platform"] as const) {
        const result = yield* withNodeServices(
          readAntigravityAccount({
            profileDirectory: "/nonexistent/profile",
            authMethod,
          }).pipe(Effect.provideService(HttpClient.HttpClient, client)),
        );
        expect(result.email).toBeUndefined();
        expect(result.plan).toBeUndefined();
        expect(result.usageLimits?.unavailable?.reason).toBe("unsupported");
      }
    }),
  );

  it.effect("returns undefined limits when personal acp_token.json is missing", () =>
    Effect.gen(function* () {
      yield* withNodeServices(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const profileDirectory = yield* fs.makeTempDirectoryScoped();
          const client = HttpClient.make(() => Effect.die(new Error("unexpected HTTP request")));
          const result = yield* readAntigravityAccount({
            profileDirectory,
            authMethod: "oauth-personal",
          }).pipe(Effect.provideService(HttpClient.HttpClient, client));
          expect(result).toEqual({
            email: undefined,
            plan: undefined,
            usageLimits: undefined,
          });
        }),
      );
    }),
  );

  it.effect(
    "refreshes OAuth token, loads plan + project, fetches quota summary and email, and caches token",
    () =>
      Effect.gen(function* () {
        yield* withNodeServices(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const profileDirectory = yield* fs.makeTempDirectoryScoped();
            yield* fs.makeDirectory(path.join(profileDirectory, "antigravity-acp"), {
              recursive: true,
            });
            yield* fs.writeFileString(
              path.join(profileDirectory, "antigravity-acp", "acp_token.json"),
              encodeJson({
                client_id: "test-client-id",
                client_secret: "test-client-secret",
                refresh_token: "test-refresh-token",
                token_uri: "https://oauth2.googleapis.com/token",
              }),
            );

            const requests: Array<{ url: string; userAgent: string | undefined }> = [];
            let tokenRefreshCount = 0;

            const client = HttpClient.make((request) => {
              requests.push({
                url: request.url,
                userAgent: request.headers["user-agent"],
              });
              if (request.url === "https://oauth2.googleapis.com/token") {
                tokenRefreshCount += 1;
                return Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    Response.json({
                      access_token: `access-${tokenRefreshCount}`,
                      expires_in: 3600,
                    }),
                  ),
                );
              }
              if (request.url === "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist") {
                expect(request.headers["user-agent"]).toContain("antigravity/acp/1.1.1");
                expect(request.headers.authorization).toBe("Bearer access-1");
                return Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    Response.json({
                      currentTier: { id: "free-tier", name: "Antigravity" },
                      paidTier: { id: "g1-pro-tier", name: "Google AI Pro", usesGcpTos: false },
                      cloudaicompanionProject: "managed-project-123",
                    }),
                  ),
                );
              }
              if (
                request.url ===
                "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary"
              ) {
                expect(request.headers["user-agent"]).toContain("antigravity/acp/1.1.1");
                expect(request.headers.authorization).toBe("Bearer access-1");
                return Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    Response.json({
                      groups: [
                        {
                          displayName: "Gemini Models",
                          buckets: [
                            {
                              bucketId: "gemini-5h",
                              window: "5h",
                              resetTime: "2026-11-26T12:41:57Z",
                              remainingFraction: 0.4,
                            },
                            {
                              bucketId: "gemini-weekly",
                              window: "weekly",
                              resetTime: "2026-12-03T07:41:57Z",
                              remainingFraction: 0.8,
                            },
                          ],
                        },
                        {
                          displayName: "Claude and GPT models",
                          buckets: [
                            {
                              bucketId: "3p-5h",
                              window: "5h",
                              remainingFraction: 1,
                            },
                            {
                              bucketId: "3p-weekly",
                              window: "weekly",
                              remainingFraction: 0.9,
                            },
                          ],
                        },
                      ],
                    }),
                  ),
                );
              }
              if (request.url === "https://www.googleapis.com/oauth2/v2/userinfo") {
                return Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    Response.json({ email: "alice@example.com" }),
                  ),
                );
              }
              return Effect.die(new Error(`Unexpected request: ${request.url}`));
            });

            const tokenCache = new Map<string, CachedAntigravityAccessToken>();
            const first = yield* readAntigravityAccount({
              profileDirectory,
              authMethod: "oauth-personal",
              environment: {},
              version: "1.1.1",
              tokenCache,
            }).pipe(Effect.provideService(HttpClient.HttpClient, client));

            expect(first.email).toBe("alice@example.com");
            expect(first.plan).toBe("Google AI Pro");
            expect(first.usageLimits?.unavailable).toBeUndefined();
            expect(first.usageLimits?.credentialFingerprint).toHaveLength(64);
            expect(first.usageLimits?.windows.map((w) => [w.id, w.usedPercent])).toEqual([
              ["3p-5h", 0],
              ["gemini-5h", 60],
              ["3p-weekly", 10],
              ["gemini-weekly", 20],
            ]);
            expect(tokenRefreshCount).toBe(1);

            // Second probe reuses the cached access token without calling oauth2/token again.
            const second = yield* readAntigravityAccount({
              profileDirectory,
              authMethod: "oauth-personal",
              environment: {},
              version: "1.1.1",
              tokenCache,
            }).pipe(Effect.provideService(HttpClient.HttpClient, client));
            expect(second.plan).toBe("Google AI Pro");
            expect(tokenRefreshCount).toBe(1);
          }),
        );
      }),
  );

  it.effect("invalidates a stale cached access token on 401 and retries once", () =>
    Effect.gen(function* () {
      yield* withNodeServices(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const profileDirectory = yield* fs.makeTempDirectoryScoped();
          yield* fs.makeDirectory(path.join(profileDirectory, "antigravity-acp"), {
            recursive: true,
          });
          yield* fs.writeFileString(
            path.join(profileDirectory, "antigravity-acp", "acp_token.json"),
            encodeJson({
              client_id: "cid",
              client_secret: "csec",
              refresh_token: "rtok",
              token: "stale-access-token",
              expiry: "2099-01-01T00:00:00Z",
            }),
          );

          let refreshed = false;
          const client = HttpClient.make((request) => {
            if (request.url === "https://oauth2.googleapis.com/token") {
              refreshed = true;
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({ access_token: "fresh-access-token", expires_in: 3600 }),
                ),
              );
            }
            if (request.url === "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist") {
              if (request.headers.authorization === "Bearer stale-access-token") {
                return Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    new Response("Unauthorized", { status: 401 }),
                  ),
                );
              }
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    paidTier: { id: "gcp-tier", name: "Enterprise", usesGcpTos: true },
                    cloudaicompanionProject: "proj-1",
                  }),
                ),
              );
            }
            if (
              request.url ===
              "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary"
            ) {
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    groups: [
                      {
                        displayName: "Gemini Models",
                        buckets: [
                          { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.5 },
                        ],
                      },
                    ],
                  }),
                ),
              );
            }
            if (request.url === "https://www.googleapis.com/oauth2/v2/userinfo") {
              // Userinfo failure must not fail the quota read.
              return Effect.succeed(
                HttpClientResponse.fromWeb(request, new Response("Forbidden", { status: 403 })),
              );
            }
            return Effect.die(new Error(`Unexpected request: ${request.url}`));
          });

          const result = yield* readAntigravityAccount({
            profileDirectory,
            authMethod: "oauth-personal",
            environment: {},
          }).pipe(Effect.provideService(HttpClient.HttpClient, client));

          expect(refreshed).toBe(true);
          expect(result.email).toBeUndefined();
          expect(result.plan).toBe("Enterprise");
          expect(result.usageLimits?.windows).toEqual([
            {
              id: "gemini-weekly",
              kind: "weekly",
              label: "Gemini · Weekly",
              usedPercent: 50,
              windowDurationMins: 10080,
            },
          ]);
        }),
      );
    }),
  );

  it.effect("returns probeFailed when quota endpoint returns an HTTP error", () =>
    Effect.gen(function* () {
      yield* withNodeServices(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const profileDirectory = yield* fs.makeTempDirectoryScoped();
          yield* fs.makeDirectory(path.join(profileDirectory, "antigravity-acp"), {
            recursive: true,
          });
          yield* fs.writeFileString(
            path.join(profileDirectory, "antigravity-acp", "acp_token.json"),
            encodeJson({
              client_id: "cid",
              client_secret: "csec",
              refresh_token: "rtok",
            }),
          );
          const client = HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response("Server Error", { status: 500 })),
            ),
          );
          const result = yield* readAntigravityAccount({
            profileDirectory,
            authMethod: "oauth-personal",
            environment: {},
          }).pipe(Effect.provideService(HttpClient.HttpClient, client));
          expect(result.usageLimits?.unavailable?.reason).toBe("probeFailed");
        }),
      );
    }),
  );
});
