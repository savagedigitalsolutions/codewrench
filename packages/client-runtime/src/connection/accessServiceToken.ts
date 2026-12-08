import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import type * as Socket from "effect/unstable/socket/Socket";

export const CF_ACCESS_CLIENT_ID_HEADER = "CF-Access-Client-Id";
export const CF_ACCESS_CLIENT_SECRET_HEADER = "CF-Access-Client-Secret";

/** Header names Effect redacts when logging HTTP requests. */
export const ACCESS_SERVICE_TOKEN_REDACTED_HEADER_NAMES = [
  "cf-access-client-secret",
  CF_ACCESS_CLIENT_SECRET_HEADER,
] as const;

export class AccessServiceTokenCredential extends Schema.TaggedClass<AccessServiceTokenCredential>()(
  "AccessServiceTokenCredential",
  {
    clientId: Schema.String,
    clientSecret: Schema.String,
  },
) {}

export interface AccessServiceToken {
  readonly clientId: string;
  readonly clientSecret: string;
}

export interface AccessServiceTokenPublicView {
  readonly clientId: string;
  readonly hasSecret: true;
}

export interface AccessServiceTokenCatalogBinding {
  readonly origin: string;
  readonly token: AccessServiceToken;
}

function isAccessServiceToken(
  value: AccessServiceToken | AccessServiceTokenCredential | null | undefined,
): value is AccessServiceToken {
  return Boolean(value?.clientId && value.clientSecret);
}

export function accessServiceTokenHeaders(
  token: AccessServiceToken | AccessServiceTokenCredential | null | undefined,
): Record<string, string> {
  if (!isAccessServiceToken(token)) {
    return {};
  }
  return {
    [CF_ACCESS_CLIENT_ID_HEADER]: token.clientId,
    [CF_ACCESS_CLIENT_SECRET_HEADER]: token.clientSecret,
  };
}

function originOfUrl(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** HTTP and WS origins for the same host share one Access token. */
export function accessOriginKey(url: string): string | null {
  const origin = originOfUrl(url);
  if (origin === null) {
    return null;
  }
  if (origin.startsWith("wss://")) {
    return `https://${origin.slice("wss://".length)}`;
  }
  if (origin.startsWith("ws://")) {
    return `http://${origin.slice("ws://".length)}`;
  }
  return origin;
}

/** Fields safe to put on a log or span. Never includes the secret. */
export function accessServiceTokenLogFields(
  token: AccessServiceToken | AccessServiceTokenCredential | null | undefined,
): { readonly hasAccessServiceToken: boolean } {
  return { hasAccessServiceToken: isAccessServiceToken(token) };
}

export function accessServiceTokenPublicView(
  token: AccessServiceToken | AccessServiceTokenCredential | null | undefined,
): AccessServiceTokenPublicView | null {
  if (!isAccessServiceToken(token)) {
    return null;
  }
  return { clientId: token.clientId, hasSecret: true };
}

export function parseAccessServiceTokenDraft(input: {
  readonly clientId: string;
  readonly clientSecret: string;
}): AccessServiceToken | null {
  const clientId = input.clientId.trim();
  const clientSecret = input.clientSecret.trim();
  if (clientId === "" && clientSecret === "") {
    return null;
  }
  if (clientId === "" || clientSecret === "") {
    throw new Error("Cloudflare Access needs both the client ID and the client secret.");
  }
  return { clientId, clientSecret };
}

function requestUrlOf(input: RequestInfo | URL): string {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.href;
  }
  return input.url;
}

function mergeHeaders(
  ...sources: Array<HeadersInit | Record<string, string> | undefined>
): Headers {
  const headers = new Headers();
  for (const source of sources) {
    if (source === undefined) {
      continue;
    }
    new Headers(source).forEach((value, key) => {
      headers.set(key, value);
    });
  }
  return headers;
}

export function wrapFetchWithAccessServiceTokens(
  fetchFn: typeof globalThis.fetch,
  registry: AccessServiceTokenRegistry["Service"],
): typeof globalThis.fetch {
  return (input, init) => {
    const headers = accessServiceTokenHeaders(registry.lookup(requestUrlOf(input)));
    if (Object.keys(headers).length === 0) {
      return fetchFn(input, init);
    }
    if (input instanceof Request) {
      return fetchFn(
        new Request(input, { headers: mergeHeaders(input.headers, init?.headers, headers) }),
        init,
      );
    }
    return fetchFn(input, { ...init, headers: mergeHeaders(init?.headers, headers) });
  };
}

export function wrapWebSocketConstructorWithAccessServiceTokens(
  makeWebSocket: Socket.WebSocketConstructor["Service"],
  registry: AccessServiceTokenRegistry["Service"],
): Socket.WebSocketConstructor["Service"] {
  return (url, options) => {
    const headers = accessServiceTokenHeaders(registry.lookup(url));
    if (Object.keys(headers).length === 0) {
      return makeWebSocket(url, options);
    }
    if (typeof options === "string" || Array.isArray(options) || options === undefined) {
      return makeWebSocket(url, { headers });
    }
    return makeWebSocket(url, {
      ...options,
      headers: { ...options.headers, ...headers },
    });
  };
}

/**
 * React Native's `WebSocket` accepts headers on a third argument. Browser
 * `WebSocket` does not; Electron injects them in the main process instead.
 */
export function createReactNativeWebSocketConstructor(
  registry: AccessServiceTokenRegistry["Service"],
): Socket.WebSocketConstructor["Service"] {
  type ReactNativeWebSocket = {
    new (
      url: string,
      protocols?: string | Array<string>,
      options?: { readonly headers?: Record<string, string> },
    ): WebSocket;
  };
  const WebSocketConstructor = globalThis.WebSocket as unknown as ReactNativeWebSocket;
  return (url, options) => {
    const headers = accessServiceTokenHeaders(registry.lookup(url));
    const protocols = protocolsOfWebSocketOptions(options);
    if (Object.keys(headers).length === 0) {
      return new WebSocketConstructor(url, protocols);
    }
    return new WebSocketConstructor(url, protocols, { headers });
  };
}

function protocolsOfWebSocketOptions(
  options: Socket.WebSocketConstructorOptions | undefined,
): string | Array<string> | undefined {
  if (typeof options === "string" || Array.isArray(options)) {
    return options;
  }
  if (options === undefined || !("protocol" in options)) {
    return undefined;
  }
  const protocol = options.protocol;
  return typeof protocol === "string" || Array.isArray(protocol) ? protocol : undefined;
}

export class AccessServiceTokenRegistry extends Context.Service<
  AccessServiceTokenRegistry,
  {
    readonly bindSession: (origin: string, token: AccessServiceToken | null) => void;
    readonly replaceCatalog: (bindings: ReadonlyArray<AccessServiceTokenCatalogBinding>) => void;
    readonly lookup: (url: string) => AccessServiceToken | null;
  }
>()("@t3tools/client-runtime/connection/accessServiceToken/AccessServiceTokenRegistry") {}

export function makeAccessServiceTokenRegistry(): AccessServiceTokenRegistry["Service"] {
  const session = new Map<string, AccessServiceToken>();
  const catalog = new Map<string, AccessServiceToken>();
  return AccessServiceTokenRegistry.of({
    bindSession: (origin, token) => {
      const key = accessOriginKey(origin);
      if (key === null) {
        return;
      }
      if (token === null || !isAccessServiceToken(token)) {
        session.delete(key);
        return;
      }
      session.set(key, { clientId: token.clientId, clientSecret: token.clientSecret });
    },
    replaceCatalog: (bindings) => {
      catalog.clear();
      for (const binding of bindings) {
        const key = accessOriginKey(binding.origin);
        if (key !== null && isAccessServiceToken(binding.token)) {
          catalog.set(key, {
            clientId: binding.token.clientId,
            clientSecret: binding.token.clientSecret,
          });
        }
      }
    },
    lookup: (url) => {
      const origin = accessOriginKey(url);
      if (origin === null) {
        return null;
      }
      return session.get(origin) ?? catalog.get(origin) ?? null;
    },
  });
}

export function syncAccessServiceTokenRegistry(
  registry: AccessServiceTokenRegistry["Service"] | null | undefined,
  document: Parameters<typeof catalogBindingsFromDocument>[0],
): void {
  registry?.replaceCatalog(catalogBindingsFromDocument(document));
}

export function catalogBindingsFromDocument(document: {
  readonly profiles: ReadonlyArray<{
    readonly _tag: string;
    readonly connectionId: string;
    readonly httpBaseUrl?: string;
  }>;
  readonly accessServiceTokens: ReadonlyArray<{
    readonly connectionId: string;
    readonly credential: AccessServiceToken;
  }>;
}): ReadonlyArray<AccessServiceTokenCatalogBinding> {
  return document.accessServiceTokens.flatMap((entry) => {
    const profile = document.profiles.find(
      (candidate) =>
        candidate.connectionId === entry.connectionId &&
        candidate._tag === "BearerConnectionProfile" &&
        candidate.httpBaseUrl !== undefined,
    );
    const origin = profile?.httpBaseUrl ? accessOriginKey(profile.httpBaseUrl) : null;
    if (origin === null || !isAccessServiceToken(entry.credential)) {
      return [];
    }
    return [{ origin, token: entry.credential }];
  });
}
