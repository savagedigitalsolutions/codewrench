// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalFetch:off globalConsole:off preferSchemaOverJson:off - Host-side compatibility probe.
/**
 * Starts a disposable CodeWrench server build (any version) in a fresh home and base directory,
 * then talks to it with THIS checkout's RPC contracts, as a new client would:
 *   node apps/server/scripts/verify-sidebar-text-size-compat.ts <path/to/apps/server/dist/bin.mjs> <out.json>
 * Records whether settings load, whether a save that includes sidebarTextSize succeeds, what the
 * server keeps, and whether the server advertises the sidebarTextSize capability.
 */
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Socket } from "effect/unstable/socket";
import { RpcClient, RpcSerialization } from "effect/unstable/rpc";
import {
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION,
  WsRpcGroup,
} from "@t3tools/contracts";

const [serverEntry, outFile] = process.argv.slice(2);
NodeAssert.ok(serverEntry && outFile, "usage: <server bin.mjs> <out.json>");
const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sidebar-text-size-compat-"));
const home = NodePath.join(scratch, "home");
const base = NodePath.join(scratch, "base");
NodeFS.mkdirSync(home);
const reservation = NodeNet.createServer();
await new Promise<void>((done) => reservation.listen(0, "127.0.0.1", done));
const address = reservation.address();
NodeAssert.ok(address && typeof address !== "string");
const port = address.port;
await new Promise<void>((done) => reservation.close(() => done()));
NodeAssert.notEqual(port, 3773, "never the live port");
let origin = `http://127.0.0.1:${port}`;
const bootstrap = NodeCrypto.randomUUID();
const server = NodeChildProcess.spawn(
  process.execPath,
  [
    serverEntry,
    "serve",
    "--bootstrap-fd",
    "3",
    "--base-dir",
    base,
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
    "--no-browser",
    scratch,
  ],
  {
    cwd: scratch,
    detached: true,
    // Only what a server needs to start; nothing from the calling session (relay, push, telemetry).
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      XDG_CONFIG_HOME: NodePath.join(home, ".config"),
      TMPDIR: scratch,
    },
    stdio: ["ignore", "pipe", "pipe", "pipe"],
  },
);
const bootstrapPipe = server.stdio[3];
NodeAssert.ok(bootstrapPipe && "write" in bootstrapPipe);
bootstrapPipe.end(
  JSON.stringify({
    mode: "desktop",
    noBrowser: true,
    port,
    t3Home: base,
    host: "127.0.0.1",
    desktopBootstrapToken: bootstrap,
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  }),
);
let output = "";
const ready = Promise.withResolvers<void>();
for (const pipe of [server.stdout, server.stderr])
  pipe?.on("data", (data: Buffer) => {
    output = (output + data.toString().replaceAll(bootstrap, "[REDACTED]")).slice(-16384);
    const listening = /Listening on (http:\/\/127\.0\.0\.1:(\d+))/.exec(output);
    if (listening) {
      origin = listening[1]!;
      ready.resolve();
    }
  });
server.once("exit", (code) => ready.reject(new Error(`Server exited ${code}: ${output}`)));
const deadline = setTimeout(() => ready.reject(new Error("startup timed out")), 90_000);
const result: Record<string, unknown> = { serverEntry, port, scratch };
try {
  await ready.promise;
  clearTimeout(deadline);
  result.origin = origin;
  NodeAssert.notEqual(new URL(origin).port, "3773", "never the live port");
  let environment: { serverVersion?: string; capabilities?: Record<string, unknown> } = {};
  for (let attempt = 0; attempt < 60; attempt++) {
    const response = await fetch(`${origin}/.well-known/t3/environment`).catch(() => null);
    if (response?.ok) {
      environment = (await response.json()) as typeof environment;
      break;
    }
    await new Promise((done) => setTimeout(done, 500));
  }
  result.serverVersion = environment.serverVersion;
  result.sidebarTextSizeCapability = environment.capabilities?.sidebarTextSize ?? null;
  const tokenResponse = await fetch(`${origin}/oauth/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: bootstrap,
      subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
    }),
  });
  NodeAssert.ok(tokenResponse.ok, `auth failed ${tokenResponse.status}`);
  const token = Schema.decodeUnknownSync(Schema.Struct({ access_token: Schema.String }))(
    await tokenResponse.json(),
  );
  const ticketResponse = await fetch(`${origin}/api/auth/websocket-ticket`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token.access_token}`,
      [ORCHESTRATION_PROTOCOL_HEADER]: String(ORCHESTRATION_PROTOCOL_VERSION),
    },
  });
  NodeAssert.ok(ticketResponse.ok, `ticket failed ${ticketResponse.status}`);
  const ticket = Schema.decodeUnknownSync(Schema.Struct({ ticket: Schema.String }))(
    await ticketResponse.json(),
  );
  const socket = Socket.layerWebSocket(
    `${origin.replace("http:", "ws:")}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket.ticket)}`,
  ).pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal));
  const protocol = RpcClient.layerProtocolSocket().pipe(
    Layer.provide(socket),
    Layer.provide(RpcSerialization.layerJson),
  );
  const program = Effect.gen(function* () {
    const client = yield* RpcClient.make(WsRpcGroup);
    const before = yield* client["server.getSettings"]({});
    result.loadedSettings = { sidebarTextSize: before.sidebarTextSize };
    const textOnly = yield* client["server.updateSettings"]({
      patch: { sidebarTextSize: "large" },
    }).pipe(Effect.result);
    result.saveTextSizeOnly =
      textOnly._tag === "Success"
        ? { ok: true, returnedSidebarTextSize: textOnly.success.sidebarTextSize }
        : { ok: false, error: String(textOnly.failure) };
    const mixed = yield* client["server.updateSettings"]({
      patch: {
        sidebarTextSize: "small",
        sidebarAutoSettleOnMerge: !before.sidebarAutoSettleOnMerge,
      },
    }).pipe(Effect.result);
    result.saveMixedPatch =
      mixed._tag === "Success"
        ? {
            ok: true,
            returnedSidebarTextSize: mixed.success.sidebarTextSize,
            otherKeyApplied:
              mixed.success.sidebarAutoSettleOnMerge === !before.sidebarAutoSettleOnMerge,
          }
        : { ok: false, error: String(mixed.failure) };
    const after = yield* client["server.getSettings"]({});
    result.reloadedSettings = { sidebarTextSize: after.sidebarTextSize };
    const settingsFile = NodePath.join(base, "userdata", "settings.json");
    result.settingsFileHasSidebarTextSize = NodeFS.existsSync(settingsFile)
      ? NodeFS.readFileSync(settingsFile, "utf8").includes("sidebarTextSize")
      : null;
  });
  await Effect.runPromise(
    program.pipe(Effect.scoped, Effect.provide(protocol), Effect.timeout("60 seconds")),
  );
  result.passed = true;
} catch (error) {
  result.passed = false;
  result.error = String(error);
  result.serverOutputTail = output.slice(-3000);
} finally {
  try {
    process.kill(-server.pid!, "SIGTERM");
  } catch {}
  await new Promise((done) => setTimeout(done, 2000));
  result.portClosedAfterStop = await new Promise<boolean>((done) => {
    const probe = NodeNet.connect(Number(new URL(origin).port), "127.0.0.1");
    probe.once("connect", () => (probe.destroy(), done(false)));
    probe.once("error", () => done(true));
  });
  // The scratch folder holds the disposable server's auth state.
  NodeFS.rmSync(scratch, { recursive: true, force: true });
  NodeFS.writeFileSync(outFile, JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify(result, null, 2));
}
