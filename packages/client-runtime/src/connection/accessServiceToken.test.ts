import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { ACCESS_SERVICE_TOKEN_REDACTED_HEADER_NAMES } from "@t3tools/shared/httpObservability";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts";

import { remoteHttpClientLayer } from "../rpc/http.ts";
import {
  ACCESS_SERVICE_TOKEN_REDACTED_HEADER_NAMES as CLIENT_REDACTED_NAMES,
  AccessServiceTokenCredential,
  CF_ACCESS_CLIENT_ID_HEADER,
  CF_ACCESS_CLIENT_SECRET_HEADER,
  accessServiceTokenHeaders,
  accessServiceTokenLogFields,
  accessServiceTokenPublicView,
  accessOriginKey,
  catalogBindingsFromDocument,
  createReactNativeWebSocketConstructor,
  makeAccessServiceTokenRegistry,
  parseAccessServiceTokenDraft,
  wrapFetchWithAccessServiceTokens,
  wrapWebSocketConstructorWithAccessServiceTokens,
} from "./accessServiceToken.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";

const TOKEN = {
  clientId: "access-client-id",
  clientSecret: "access-client-secret-value",
};

function headerValue(init: RequestInit | undefined, name: string): string | null {
  return new Headers(init?.headers).get(name);
}

describe("accessServiceToken", () => {
  it("builds both Cloudflare Access headers when a token is set", () => {
    expect(accessServiceTokenHeaders(TOKEN)).toEqual({
      [CF_ACCESS_CLIENT_ID_HEADER]: TOKEN.clientId,
      [CF_ACCESS_CLIENT_SECRET_HEADER]: TOKEN.clientSecret,
    });
  });

  it("treats https and wss origins as the same Access host", () => {
    expect(accessOriginKey("wss://remote.example.test/ws")).toBe("https://remote.example.test");
    expect(accessOriginKey("https://remote.example.test/oauth/token")).toBe(
      "https://remote.example.test",
    );
    expect(accessOriginKey("ws://localhost:8080/ws")).toBe("http://localhost:8080");
  });

  it("builds no headers when a token is unset", () => {
    expect(accessServiceTokenHeaders(null)).toEqual({});
    expect(accessServiceTokenHeaders(undefined)).toEqual({});
    expect(accessServiceTokenHeaders({ clientId: "", clientSecret: TOKEN.clientSecret })).toEqual(
      {},
    );
  });

  it("never includes the secret in log fields or the public view", () => {
    const logged = accessServiceTokenLogFields(TOKEN);
    const publicView = accessServiceTokenPublicView(TOKEN);
    expect(Object.keys(logged)).toEqual(["hasAccessServiceToken"]);
    expect(logged).toEqual({ hasAccessServiceToken: true });
    expect(publicView).toEqual({
      clientId: TOKEN.clientId,
      hasSecret: true,
    });
    expect(publicView).not.toHaveProperty("clientSecret");
    expect(accessServiceTokenPublicView(null)).toBeNull();
  });

  it("redacts the Access client secret header name for HTTP logs", () => {
    expect(ACCESS_SERVICE_TOKEN_REDACTED_HEADER_NAMES).toContain("cf-access-client-secret");
    expect(CLIENT_REDACTED_NAMES).toContain("cf-access-client-secret");
  });

  it("parses a complete draft and rejects a half-filled one", () => {
    expect(parseAccessServiceTokenDraft({ clientId: "", clientSecret: "" })).toBeNull();
    expect(
      parseAccessServiceTokenDraft({
        clientId: ` ${TOKEN.clientId} `,
        clientSecret: ` ${TOKEN.clientSecret} `,
      }),
    ).toEqual(TOKEN);
    expect(() =>
      parseAccessServiceTokenDraft({ clientId: TOKEN.clientId, clientSecret: "" }),
    ).toThrow(/both/);
  });

  it("wraps fetch so Access headers are present when set and absent when unset", async () => {
    const calls: Array<{ readonly url: string; readonly init?: RequestInit }> = [];
    const registry = makeAccessServiceTokenRegistry();
    const fetchFn = wrapFetchWithAccessServiceTokens(
      ((input, init) => {
        calls.push(init === undefined ? { url: String(input) } : { url: String(input), init });
        return Promise.resolve(new Response("ok"));
      }) satisfies typeof fetch,
      registry,
    );

    await fetchFn("https://remote.example.test/oauth/token");
    expect(headerValue(calls[0]?.init, CF_ACCESS_CLIENT_ID_HEADER)).toBeNull();
    expect(headerValue(calls[0]?.init, CF_ACCESS_CLIENT_SECRET_HEADER)).toBeNull();

    registry.bindSession("https://remote.example.test", TOKEN);
    await fetchFn("https://remote.example.test/api/auth/session");
    expect(headerValue(calls[1]?.init, CF_ACCESS_CLIENT_ID_HEADER)).toBe(TOKEN.clientId);
    expect(headerValue(calls[1]?.init, CF_ACCESS_CLIENT_SECRET_HEADER)).toBe(TOKEN.clientSecret);

    expect(calls.every((call) => !call.url.includes(TOKEN.clientSecret))).toBe(true);
  });

  it("wraps a WebSocket constructor so upgrade headers are present when set", () => {
    const opened: Array<{ readonly url: string; readonly options: unknown }> = [];
    const registry = makeAccessServiceTokenRegistry();
    const makeWs = wrapWebSocketConstructorWithAccessServiceTokens((url, options) => {
      opened.push({ url, options });
      return { close: () => undefined } as unknown as WebSocket;
    }, registry);

    makeWs("wss://remote.example.test/ws");
    expect(opened[0]?.options).toBeUndefined();

    registry.bindSession("https://remote.example.test", TOKEN);
    makeWs("wss://remote.example.test/ws");
    expect(opened[1]?.options).toEqual({
      headers: {
        [CF_ACCESS_CLIENT_ID_HEADER]: TOKEN.clientId,
        [CF_ACCESS_CLIENT_SECRET_HEADER]: TOKEN.clientSecret,
      },
    });
  });

  it("passes Access headers to React Native WebSocket as the third argument", () => {
    const opened: Array<{
      readonly url: string;
      readonly protocols: unknown;
      readonly options: unknown;
    }> = [];
    function FakeReactNativeWebSocket(url: string, protocols?: unknown, options?: unknown) {
      opened.push({ url, protocols, options });
    }
    const previous = globalThis.WebSocket;
    globalThis.WebSocket = FakeReactNativeWebSocket as unknown as typeof WebSocket;
    try {
      const registry = makeAccessServiceTokenRegistry();
      const makeWs = createReactNativeWebSocketConstructor(registry);
      makeWs("wss://remote.example.test/ws");
      expect(opened[0]?.options).toBeUndefined();

      registry.bindSession("https://remote.example.test", TOKEN);
      makeWs("wss://remote.example.test/ws");
      expect(opened[1]?.options).toEqual({
        headers: {
          [CF_ACCESS_CLIENT_ID_HEADER]: TOKEN.clientId,
          [CF_ACCESS_CLIENT_SECRET_HEADER]: TOKEN.clientSecret,
        },
      });
    } finally {
      globalThis.WebSocket = previous;
    }
  });

  it.effect("sends Access headers on pairing HTTP when a token is bound", () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
      const registry = makeAccessServiceTokenRegistry();
      registry.bindSession("https://remote.example.test", TOKEN);
      const fetchFn = ((input, init = {}) => {
        calls.push({ url: String(input), init });
        return Promise.resolve(
          Response.json({
            environmentId: "environment-paired",
            label: "Paired environment",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0-test",
            orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
            capabilities: { repositoryIdentity: true },
          }),
        );
      }) satisfies typeof fetch;

      yield* fetchRemoteEnvironmentDescriptor({
        httpBaseUrl: "https://remote.example.test/",
      }).pipe(Effect.provide(remoteHttpClientLayer(fetchFn, { accessServiceTokens: registry })));

      expect(calls).toHaveLength(1);
      expect(headerValue(calls[0]?.init, CF_ACCESS_CLIENT_ID_HEADER)).toBe(TOKEN.clientId);
      expect(headerValue(calls[0]?.init, CF_ACCESS_CLIENT_SECRET_HEADER)).toBe(TOKEN.clientSecret);
      expect(Object.keys(accessServiceTokenLogFields(TOKEN))).toEqual(["hasAccessServiceToken"]);
    }),
  );

  it.effect("does not send Access headers when no token is bound", () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
      const fetchFn = ((input, init = {}) => {
        calls.push({ url: String(input), init });
        return Promise.resolve(
          Response.json({
            environmentId: "environment-paired",
            label: "Paired environment",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0-test",
            orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
            capabilities: { repositoryIdentity: true },
          }),
        );
      }) satisfies typeof fetch;

      yield* fetchRemoteEnvironmentDescriptor({
        httpBaseUrl: "https://remote.example.test/",
      }).pipe(Effect.provide(remoteHttpClientLayer(fetchFn)));

      expect(headerValue(calls[0]?.init, CF_ACCESS_CLIENT_ID_HEADER)).toBeNull();
      expect(headerValue(calls[0]?.init, CF_ACCESS_CLIENT_SECRET_HEADER)).toBeNull();
    }),
  );

  it("binds catalog secrets by origin and forgets them when the catalog is empty", () => {
    const registry = makeAccessServiceTokenRegistry();
    registry.replaceCatalog(
      catalogBindingsFromDocument({
        profiles: [
          {
            _tag: "BearerConnectionProfile",
            connectionId: "bearer:1",
            httpBaseUrl: "https://code.example.test/",
          },
        ],
        accessServiceTokens: [
          {
            connectionId: "bearer:1",
            credential: new AccessServiceTokenCredential(TOKEN),
          },
        ],
      }),
    );
    expect(registry.lookup("https://code.example.test/oauth/token")).toEqual(TOKEN);
    expect(registry.lookup("wss://code.example.test/ws")).toEqual(TOKEN);
    expect(registry.lookup("https://other.example.test/")).toBeNull();
    registry.replaceCatalog([]);
    expect(registry.lookup("https://code.example.test/oauth/token")).toBeNull();
  });
});
