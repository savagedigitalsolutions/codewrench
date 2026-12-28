import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { ExternalMcpServerConfig } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { JsonObject, ListedTool, ToolContent } from "./voiceAppPolicy.ts";

/**
 * Why an app could not be used. It carries no cause on purpose: what an app or its transport says
 * when it fails can hold an address, a header or a key, and nothing here may be logged or spoken.
 */
export class AppSessionError extends Schema.TaggedError<AppSessionError>()("AppSessionError", {
  /**
   * `closed` means the connection was gone or the app says it is. A look-up may be tried again on a
   * new one; something that changes data may not, because an app can say so after it did the work.
   */
  reason: Schema.Literals(["unreachable", "sign_in", "refused", "closed"]),
}) {
  override get message(): string {
    return `The connected app is unavailable (${this.reason}).`;
  }
}

/** One open connection to an app. */
export interface AppSession {
  readonly listTools: Effect.Effect<ReadonlyArray<ListedTool>, AppSessionError>;
  readonly callTool: (
    name: string,
    args: JsonObject,
  ) => Effect.Effect<ToolContent & { readonly isError: boolean }, AppSessionError>;
  readonly isOpen: () => boolean;
  readonly close: Effect.Effect<void>;
}

export type OpenAppSession = (
  server: ExternalMcpServerConfig,
) => Effect.Effect<AppSession, AppSessionError>;

/** The service that uses a session times it out; this only keeps a forgotten request from staying. */
const LONGEST_REQUEST_MS = 60_000;
const MAX_PAGES = 5;

const reasonOf = (error: unknown): AppSessionError["reason"] => {
  const code =
    typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  if (code === 401 || code === 403) return "sign_in";
  if (error instanceof Error && error.name === "UnauthorizedError") return "sign_in";
  // The app has dropped this session.
  if (code === 404) return "closed";
  if (typeof code === "number" && code <= -32600 && code >= -32700) return "refused";
  return "unreachable";
};
const attempt = <A>(run: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (error) => new AppSessionError({ reason: reasonOf(error) }),
  });

/** Loaded when the first app is used, so a server with none never pays for it. */
const loadSdk = attempt(async () => {
  const [{ Client }, stdio, http, sse, types] = await Promise.all([
    import("@modelcontextprotocol/sdk/client/index.js"),
    import("@modelcontextprotocol/sdk/client/stdio.js"),
    import("@modelcontextprotocol/sdk/client/streamableHttp.js"),
    import("@modelcontextprotocol/sdk/client/sse.js"),
    import("@modelcontextprotocol/sdk/types.js"),
  ]);
  return { Client, ...stdio, ...http, ...sse, ...types };
});

const MAX_REDIRECTS = 3;
/**
 * An app's keys go to the address the person set, and nowhere else. `fetch` only takes Authorization
 * off when it is sent to another server, so an `X-Api-Key` would go along. A move within the same
 * server, such as `/mcp` to `/mcp/`, is followed; anything else fails.
 */
const fetchAtHome = async (url: string | URL, init?: RequestInit): Promise<Response> => {
  let address = new URL(url);
  for (let moves = 0; moves <= MAX_REDIRECTS; moves += 1) {
    // @effect-diagnostics-next-line globalFetch:off - the MCP SDK takes a plain `fetch`, streams included.
    const response = await fetch(address, { ...init, redirect: "manual" });
    if (response.type !== "opaqueredirect" && (response.status < 300 || response.status > 399))
      return response;
    const location = response.headers.get("location");
    await response.body?.cancel();
    const next = location === null ? null : new URL(location, address);
    // Only these two keep the request as it was. The others turn it into a plain GET.
    const keepsRequest = response.status === 307 || response.status === 308;
    if (!next || !keepsRequest || next.origin !== address.origin) break;
    address = next;
  }
  throw new Error("redirected");
};

const openWithSdk: OpenAppSession = Effect.fn("voiceAppSession.open")(function* (server) {
  const sdk = yield* loadSdk;
  const transport = yield* Effect.try({
    try: () => {
      if (server.transport === "stdio") {
        if (!server.command) throw new Error("no command");
        return new sdk.StdioClientTransport({
          command: server.command,
          args: [...(server.args ?? [])],
          // Added to the few safe variables the SDK passes on. The server's own keys never are.
          env: { ...sdk.getDefaultEnvironment(), ...server.env },
          // What an app prints about itself can hold keys.
          stderr: "ignore",
        });
      }
      const url = new URL(server.url ?? "");
      const options = { requestInit: { headers: { ...server.headers } }, fetch: fetchAtHome };
      return server.transport === "sse"
        ? new sdk.SSEClientTransport(url, options)
        : new sdk.StreamableHTTPClientTransport(url, options);
    },
    catch: () => new AppSessionError({ reason: "unreachable" }),
  });
  // No sampling, roots or questions are offered, so an app has no way to ask for anything.
  const client = new sdk.Client({ name: "codewrench-director", version: "1.0.0" });
  let open = true;
  client.onclose = () => {
    open = false;
  };
  client.onerror = () => undefined;
  const close = Effect.promise(async () => {
    open = false;
    await client.close().catch(() => undefined);
  });
  yield* attempt((signal) =>
    // The SDK's own classes only miss its interface by how they spell "optional".
    client.connect(transport as Transport, { signal, timeout: LONGEST_REQUEST_MS }),
  ).pipe(
    // A stdio app that never answers is a running process by now.
    Effect.onExit((exit) => (exit._tag === "Failure" ? close : Effect.void)),
  );
  return {
    listTools: Effect.gen(function* () {
      const tools: ListedTool[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const listed = yield* attempt((signal) =>
          client.request(
            { method: "tools/list", params: cursor === undefined ? {} : { cursor } },
            sdk.ListToolsResultSchema,
            { signal, timeout: LONGEST_REQUEST_MS },
          ),
        );
        tools.push(...listed.tools);
        cursor = listed.nextCursor;
        if (cursor === undefined) break;
      }
      return tools;
    }),
    callTool: (name, args) =>
      Effect.suspend(() =>
        open
          ? attempt((signal) =>
              client.request(
                { method: "tools/call", params: { name, arguments: { ...args } } },
                sdk.CallToolResultSchema,
                { signal, timeout: LONGEST_REQUEST_MS },
              ),
            )
          : Effect.fail(new AppSessionError({ reason: "closed" })),
      ).pipe(
        Effect.map((result) => ({
          content: result.content,
          structuredContent: result.structuredContent,
          isError: result.isError === true,
        })),
      ),
    isOpen: () => open,
    close,
  };
});

/** How a session is opened. Tests replace it to stand in for an app that hangs. */
export class AppSessions extends Context.Reference<OpenAppSession>("t3/voice/AppSessions", {
  defaultValue: () => openWithSdk,
}) {}
