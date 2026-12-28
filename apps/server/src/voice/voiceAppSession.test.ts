// @effect-diagnostics nodeBuiltinImport:off - the app under test is a real process with a real log file.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Undici from "@effect/platform-node/Undici";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import type { ExternalMcpServerConfig } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";

import * as ServerSettings from "../serverSettings.ts";
import { AppSessions } from "./voiceAppSession.ts";
import * as VoiceDirectorApps from "./VoiceDirectorApps.ts";

const KEY = "sample-key-4711";
const app = (more: Partial<ExternalMcpServerConfig>): ExternalMcpServerConfig => ({
  id: "records",
  name: "Records",
  enabled: true,
  transport: "stdio",
  source: "manual",
  providerScopes: ["director"],
  ...more,
});
const readLog = (path: string): ReadonlyArray<Record<string, unknown>> =>
  NodeFS.readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

const FIND = {
  name: "find_record",
  inputSchema: { type: "object", properties: {} },
  annotations: { readOnlyHint: true },
};
const BASE = "https://records.example";
/**
 * An app on the web, over either kind of connection, that insists on its key. It answers in place of
 * the network, so everything up to the request itself is the real client.
 */
const webApp = () => {
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  const send = (event: string, data: string) =>
    stream?.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${data}\n\n`));
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const { pathname, origin } = new URL(input);
    const key = new Headers(init?.headers).get("x-key");
    if (origin !== BASE) throw new TypeError(`fetch failed for ${origin} with ${key}`);
    if (key !== KEY) return new Response(`No access with ${key}`, { status: 401 });
    if (init?.method !== "POST") {
      if (pathname !== "/sse") return new Response(null, { status: 405 });
      const body = new ReadableStream<Uint8Array>({
        start: (controller) => {
          stream = controller;
          send("endpoint", "/sse-in");
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }
    const { id, method, params } = JSON.parse(String(init.body));
    const result =
      method === "initialize"
        ? {
            protocolVersion: params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "web", version: "1.0.0" },
          }
        : method === "tools/list"
          ? { tools: [FIND] }
          : { content: [{ type: "text", text: "Found." }] };
    const answer = JSON.stringify({ jsonrpc: "2.0", id, result });
    if (id === undefined) return new Response(null, { status: 202 });
    if (pathname !== "/sse-in")
      return new Response(answer, { headers: { "content-type": "application/json" } });
    send("message", answer);
    return new Response(null, { status: 202 });
  });
};
afterEach(() => vi.unstubAllGlobals());

/**
 * Two real web servers, each on a socket file, so no port is needed. Requests for `home.example` and
 * `other.example` go to them through the same `fetch` that Node has built in. `home` sends every
 * request for `/to-other/<status>` to the other server, and `/moved` to `/mcp` on itself.
 */
const twoServers = (folder: string) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      webApp();
      const answer = globalThis.fetch;
      const arrived: Array<{ host: string; path: string; key: unknown }> = [];
      const serve = async (host: string) => {
        const server = NodeHttp.createServer(async (request, response) => {
          const path = request.url ?? "";
          arrived.push({ host, path, key: request.headers["x-key"] });
          const body = (await request.toArray()).join("");
          const [, status] = /^\/to-other\/(\d+)$/.exec(path) ?? [];
          if (host === "home.example" && (status || path === "/moved")) {
            const location = status ? "http://other.example/mcp" : "/mcp";
            response.writeHead(Number(status ?? 307), { location }).end();
            return;
          }
          // @effect-diagnostics-next-line globalFetch:off - the stand-in from `webApp`, not the network.
          const replied = await answer(`${BASE}${path}`, {
            method: request.method!,
            headers: { "x-key": String(request.headers["x-key"]) },
            ...(body ? { body } : {}),
          });
          response
            .writeHead(replied.status, Object.fromEntries(replied.headers))
            .end(await replied.text());
        });
        const socketPath = NodePath.join(folder, host);
        await new Promise<void>((resolve) => server.listen(socketPath, resolve));
        return { server, socketPath };
      };
      const servers = {
        "home.example": await serve("home.example"),
        "other.example": await serve("other.example"),
      };
      const dispatcher = new Undici.Agent({
        factory: (origin, options) =>
          new Undici.Pool(origin, {
            ...options,
            connect: {
              socketPath: servers[new URL(origin).host as keyof typeof servers].socketPath,
            },
          }),
      });
      vi.stubGlobal("fetch", (input: string | URL, init?: object) =>
        Undici.fetch(input, { ...init, dispatcher }),
      );
      return { arrived, dispatcher, servers: Object.values(servers) };
    }),
    ({ dispatcher, servers }) =>
      Effect.promise(async () => {
        await dispatcher.destroy();
        for (const { server } of servers) {
          server.closeAllConnections();
          server.close();
        }
      }),
  );
const inFolder = <A, E, R>(use: (folder: string) => Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "records-app-"));
    return use(folder).pipe(
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(folder, { recursive: true, force: true }))),
    );
  });
/** Ends once the process is gone, and fails when it stays. */
const isGone = (pid: number) =>
  Effect.try(() => process.kill(pid, 0)).pipe(
    Effect.flip,
    Effect.retry({ schedule: Schedule.spaced("50 millis"), times: 100 }),
  );

describe("a real connected app", () => {
  it.live(
    "started as a command, is looked up in and saves only what was confirmed",
    () => {
      const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "records-app-"));
      const log = NodePath.join(folder, "log");
      const entry = {
        title: "Florist visit",
        start: "2099-03-02T15:00",
        end: "2099-03-02T16:00",
        timeZone: "Europe/Paris",
      };
      const layer = VoiceDirectorApps.layer.pipe(
        Layer.provide(
          ServerSettings.layerTest({
            externalMcpServers: [
              app({
                command: process.execPath,
                args: [NodePath.join(import.meta.dirname, "testFixtures/recordsApp.mjs")],
                env: { RECORDS_LOG: log, RECORDS_KEY: KEY },
              }),
            ],
          }),
        ),
        Layer.provide(NodeCrypto.layer),
      );
      const turn = { callId: "call", now: Date.UTC(2026, 2, 4), heard: 1 };
      const ask = (text: string) => ({
        ...turn,
        text,
        timeZone: entry.timeZone,
        localText: undefined,
      });
      return Effect.gen(function* () {
        const apps = yield* VoiceDirectorApps.VoiceDirectorApps;
        // Nothing was opened ahead of time: the first words that name the app wait for it.
        const found = yield* apps.answer(ask("Look up Ada Moss in Records"));
        expect(found).toMatchObject({
          kind: "result",
          speech:
            "Records says: Ada Moss has one order, due on Friday. Facts are from this morning.",
        });
        const missing = yield* apps.answer(ask("Look up Nobody in Records"));
        expect(missing).toEqual({
          kind: "failed",
          reason: "refused",
          speech: "Records couldn't do that.",
        });
        const use = { ...turn, appId: "records" };
        expect(
          yield* apps.use({ ...use, tool: "delete_record", args: { name: "Ada" } }),
        ).toMatchObject({ kind: "proposal" });
        const readBack = yield* apps.prepare({ ...use, args: entry });
        expect(readBack.kind).toBe("read_back");
        if (readBack.kind !== "read_back") return;
        const { token } = readBack;
        expect(yield* apps.runConfirmed({ ...turn, heard: 2, token })).toMatchObject({
          kind: "done",
        });
      }).pipe(
        Effect.provide(layer),
        // The server is gone here, and the app has to be gone with it.
        Effect.andThen(
          Effect.sync(() => {
            const [started, ...rest] = readLog(log);
            expect(rest).toEqual([
              { tool: "find_record", args: { name: "Ada Moss" } },
              { tool: "find_record", args: { name: "Nobody" } },
              { tool: "add_private_calendar_entry", args: entry },
              { stopped: started?.started },
            ]);
            // Only its own settings and a few safe variables, never the rest of the server's.
            expect(started?.variables).toEqual(expect.arrayContaining(["PATH", "RECORDS_KEY"]));
            expect(started?.variables).not.toContain("VITEST");
          }),
        ),
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(folder, { recursive: true, force: true }))),
      );
    },
    30_000,
  );

  it.live(
    "on the web, is reached with its key over both kinds of connection",
    () =>
      Effect.gen(function* () {
        webApp();
        const open = yield* AppSessions;
        const headers = { "x-key": KEY };
        const used = (transport: "http" | "sse", url: string) =>
          Effect.gen(function* () {
            const session = yield* open(app({ transport, url, headers }));
            const tools = yield* session.listTools;
            const answer = yield* session.callTool("find_record", {});
            yield* session.close;
            return {
              tools: tools.map(({ name }) => name),
              answer: answer.content,
              after: session.isOpen(),
            };
          });
        const expected = {
          tools: ["find_record"],
          answer: [{ type: "text", text: "Found." }],
          after: false,
        };
        expect(yield* used("http", `${BASE}/mcp`)).toEqual(expected);
        expect(yield* used("sse", `${BASE}/sse`)).toEqual(expected);
      }),
    30_000,
  );

  it.live(
    "on the web, never has its key sent on to another server",
    () =>
      inFolder((folder) =>
        Effect.gen(function* () {
          const { arrived } = yield* twoServers(folder);
          const open = yield* AppSessions;
          const at = (transport: "http" | "sse", path: string) =>
            app({ transport, url: `http://home.example${path}`, headers: { "x-key": KEY } });
          for (const status of [301, 302, 303, 307, 308])
            for (const transport of ["http", "sse"] as const) {
              const error = yield* open(at(transport, `/to-other/${status}`)).pipe(Effect.flip);
              expect(error.reason).toBe("unreachable");
            }
          expect(arrived.length).toBeGreaterThanOrEqual(10);
          expect(arrived.filter(({ host }) => host !== "home.example")).toEqual([]);

          // A new address on the same server is still the app, and gets the key.
          const session = yield* open(at("http", "/moved"));
          expect((yield* session.callTool("find_record", {})).content).toEqual([
            { type: "text", text: "Found." },
          ]);
          yield* session.close;
          expect(arrived.at(-1)).toEqual({ host: "home.example", path: "/mcp", key: KEY });
        }).pipe(Effect.scoped),
      ),
    30_000,
  );

  it.live(
    "started as a command, is gone once it is closed",
    () =>
      inFolder((folder) =>
        Effect.gen(function* () {
          const log = NodePath.join(folder, "log");
          const open = yield* AppSessions;
          const session = yield* open(
            app({
              command: process.execPath,
              args: [NodePath.join(import.meta.dirname, "testFixtures/recordsApp.mjs")],
              env: { RECORDS_LOG: log },
            }),
          );
          yield* session.listTools;
          const pid = Number(readLog(log)[0]?.started);
          expect(process.kill(pid, 0)).toBe(true);
          yield* session.close;
          yield* isGone(pid);
          expect(session.isOpen()).toBe(false);
          expect((yield* session.callTool("find_record", {}).pipe(Effect.flip)).reason).toBe(
            "closed",
          );
        }),
      ),
    30_000,
  );

  it.live(
    "says why it cannot be used without any of its keys or addresses",
    () =>
      Effect.gen(function* () {
        webApp();
        const open = yield* AppSessions;
        const why = (more: Partial<ExternalMcpServerConfig>) => open(app(more)).pipe(Effect.flip);
        const headers = { "x-key": `wrong-${KEY}` };
        const errors = [
          yield* why({ transport: "http", url: `${BASE}/mcp`, headers }),
          yield* why({ transport: "sse", url: `${BASE}/sse`, headers }),
          yield* why({ transport: "http", url: "https://elsewhere.example/mcp", headers }),
          yield* why({ transport: "http", url: "not an address", headers }),
          yield* why({ command: `/nowhere/${KEY}` }),
          yield* why({ command: process.execPath, args: ["-e", "process.exit(1)"] }),
        ];
        expect(errors.map(({ reason }) => reason)).toEqual([
          "sign_in",
          "sign_in",
          "unreachable",
          "unreachable",
          "unreachable",
          "unreachable",
        ]);
        const everything = errors.map(
          (error) => `${error} ${error.stack} ${JSON.stringify(error)}`,
        );
        expect(everything.join("\n")).not.toMatch(new RegExp(`${KEY}|example`));
      }),
    30_000,
  );

  it.live(
    "that never answers is stopped when nobody waits for it any more",
    () => {
      const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "records-app-"));
      const file = NodePath.join(folder, "pid");
      const script = `require("node:fs").writeFileSync(process.env.PID_FILE, String(process.pid)); process.stdin.resume();`;
      return Effect.gen(function* () {
        const open = yield* AppSessions;
        const opened = yield* open(
          app({ command: process.execPath, args: ["-e", script], env: { PID_FILE: file } }),
        ).pipe(Effect.timeoutOption("3 seconds"));
        expect(opened._tag).toBe("None");
        yield* isGone(Number(NodeFS.readFileSync(file, "utf8")));
      }).pipe(
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(folder, { recursive: true, force: true }))),
      );
    },
    30_000,
  );
});
