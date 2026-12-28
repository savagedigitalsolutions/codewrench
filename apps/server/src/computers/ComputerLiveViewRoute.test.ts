// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - a stub desktop listens on a real unix socket, and the browser side is a real WebSocket.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  COMPUTER_CONTROL_NOT_RETURNED_CLOSE_CODE,
  type AuthEnvironmentScope,
  ComputerError,
} from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { HttpRouter } from "effect/unstable/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { computerLiveViewRouteLayer, holdControl } from "./ComputerLiveViewRoute.ts";
import { ComputerService } from "./ComputerService.ts";

let dir = "";
let desktopPath = "";
let desktop: NodeNet.Server;
let received: Buffer[] = [];
const disposers: Array<() => Promise<void>> = [];

beforeEach(async () => {
  dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cw-live-view-"));
  desktopPath = NodePath.join(dir, "desktop.sock");
  received = [];
  desktop = NodeNet.createServer((socket) => {
    // A refused viewer is gone before the desktop has greeted them.
    socket.on("error", () => {});
    socket.write("RFB 003.008\n");
    socket.on("data", (chunk) => received.push(chunk));
  });
  await new Promise<void>((resolve) => desktop.listen(desktopPath, resolve));
});

afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
  await new Promise<void>((resolve) => desktop.close(() => resolve()));
  NodeFS.rmSync(dir, { recursive: true, force: true });
});

const fakeComputers = (options: { running: boolean; returns?: boolean }) => {
  let controller: string | null = null;
  const events: string[] = [];
  const service = {
    openStream: () =>
      options.running
        ? Effect.acquireRelease(
            Effect.sync(() => NodeNet.connect(desktopPath)),
            (socket) => Effect.sync(() => socket.destroy()),
          )
        : Effect.fail(new ComputerError({ reason: "not_running", message: "Start it first." })),
    takeControl: (_agentId: string, viewerId: string) =>
      Effect.sync(() => {
        controller = viewerId;
        events.push("take");
      }),
    returnControl: (_agentId: string, viewerId: string) =>
      Effect.sync(() => {
        events.push("return");
        if (options.returns) controller = viewerId;
        return options.returns === true;
      }),
    releaseControl: (_agentId: string, viewerId: string) =>
      Effect.sync(() => {
        if (controller === viewerId) controller = null;
        events.push("release");
      }),
    hasControl: (_agentId: string, viewerId: string) => controller === viewerId,
    resumeControl: (_agentId: string, viewerId: string) => (controller ??= viewerId) === viewerId,
  } as unknown as ComputerService["Service"];
  return { service, events, inControl: () => controller !== null };
};

const servicesLayer = (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  computers: ComputerService["Service"],
  subject = "owner",
) =>
  Layer.merge(
    Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
      authenticateWebSocketUpgrade: () =>
        Effect.succeed({
          sessionId: AuthSessionId.make("session-1"),
          subject,
          method: "browser-session-cookie",
          scopes,
        }),
    } as unknown as EnvironmentAuth.EnvironmentAuth["Service"]),
    Layer.succeed(ComputerService, computers),
  );

const routeLayer = (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  computers: ComputerService["Service"],
  subject?: string,
) => computerLiveViewRouteLayer.pipe(Layer.provideMerge(servicesLayer(scopes, computers, subject)));

const statusFor = async (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  query: string,
  running = true,
  subject?: string,
) => {
  const { handler, dispose } = HttpRouter.toWebHandler(
    routeLayer(scopes, fakeComputers({ running }).service, subject),
    { disableLogger: true },
  );
  disposers.push(dispose);
  const response = await handler(
    new Request(`http://t3.test/api/computers/agent-1/rfb${query}`, {
      headers: { upgrade: "websocket" },
    }),
  );
  return response.status;
};

const OWNER = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope, AuthAccessWriteScope];
const STANDARD = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];

describe("computer live view route", () => {
  it("refuses a bare session cookie: a ticket is required", async () => {
    expect(await statusFor(OWNER, "")).toBe(401);
  });

  it("needs the operate scope to watch", async () => {
    expect(await statusFor([AuthOrchestrationReadScope], "?wsTicket=t")).toBe(403);
  });

  it("lets only the owner take control", async () => {
    expect(await statusFor(STANDARD, "?wsTicket=t&control=1")).toBe(403);
  });

  it("lets the owner take control from a relay device, which has no administrative scope", async () => {
    const relay = "cloud-connect:https%3A%2F%2Frelay.example:account-1";
    expect(await statusFor(STANDARD, "?wsTicket=t&control=1", true, relay)).not.toBe(403);
    expect(await statusFor(STANDARD, "?wsTicket=t&control=1", true, relay)).toBe(
      await statusFor(OWNER, "?wsTicket=t&control=1"),
    );
  });

  it("answers a stopped computer before upgrading", async () => {
    expect(await statusFor(OWNER, "?wsTicket=t", false)).toBe(409);
  });
});

const handshake = Buffer.concat([Buffer.from("RFB 003.008\n", "latin1"), Buffer.from([1, 1])]);
const pointer = Buffer.from([5, 1, 0, 10, 0, 20]);

/** A minimal WebSocket client over a unix socket: masked binary frames out, unmasked in. */
const openWebSocket = (socketPath: string, path: string) =>
  new Promise<{ readonly socket: NodeNet.Socket; readonly first: Buffer }>((resolve, reject) => {
    const socket = NodeNet.connect(socketPath, () =>
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: t3.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
          "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
      ),
    );
    let buffered = Buffer.alloc(0);
    socket.on("error", reject);
    socket.on("data", function onData(chunk: Buffer) {
      buffered = Buffer.concat([buffered, chunk]);
      const end = buffered.indexOf("\r\n\r\n");
      if (end === -1) return;
      const head = buffered.subarray(0, end).toString();
      if (!head.startsWith("HTTP/1.1 101")) return reject(new Error(head));
      // The first server frame (the RFB greeting) may follow the head in the same chunk.
      const frame = buffered.subarray(end + 4);
      if (frame.length < 2) return;
      socket.off("data", onData);
      const length = (frame[1] as number) & 0x7f;
      resolve({ socket, first: frame.subarray(2, 2 + length) });
    });
  });

const sendFrame = (socket: NodeNet.Socket, payload: Buffer) => {
  const mask = Buffer.from([1, 2, 3, 4]);
  const masked = Buffer.from(payload.map((byte, index) => byte ^ (mask[index % 4] as number)));
  socket.write(Buffer.concat([Buffer.from([0x82, 0x80 | payload.length]), mask, masked]));
};

/** Opens the live view over a real WebSocket. */
const openLiveView = (fake: ReturnType<typeof fakeComputers>, query = "") =>
  Effect.gen(function* () {
    const serverPath = NodePath.join(dir, "server.sock");
    yield* HttpRouter.serve(computerLiveViewRouteLayer, {
      disableListenLog: true,
      disableLogger: true,
    }).pipe(
      Layer.provide(NodeHttpServer.layer(() => NodeHttp.createServer(), { path: serverPath })),
      Layer.provide(servicesLayer(OWNER, fake.service)),
      Layer.build,
    );
    return yield* Effect.promise(() =>
      openWebSocket(serverPath, `/api/computers/agent-1/rfb?wsTicket=t${query}`),
    );
  });

/** Opens the live view and sends the handshake plus one pointer move. */
const watchAndPoint = (control: boolean) =>
  Effect.gen(function* () {
    const fake = fakeComputers({ running: true });
    const { socket, first } = yield* openLiveView(fake, control ? "&control=1" : "");
    sendFrame(socket, Buffer.concat([handshake, pointer]));
    const expected = handshake.length + (control ? pointer.length : 0);
    // A watcher's pointer is dropped, so after the handshake there is nothing more to wait for.
    yield* Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          const check = () =>
            Buffer.concat(received).length >= expected ? resolve() : setTimeout(check, 5);
          check();
        }),
    );
    const heldControl = fake.inControl();
    socket.destroy();
    return { greeting: first.toString("latin1"), fake, heldControl };
  }).pipe(Effect.scoped);

describe("control nobody uses", () => {
  const minutes = (count: number) => TestClock.adjust(Duration.minutes(count));

  it.effect("goes back to the agents, and returns with the next click", () =>
    Effect.gen(function* () {
      const { service, inControl } = fakeComputers({ running: true });
      const click = (yield* holdControl(service, "agent-1", "phone"))!;
      yield* minutes(4);
      expect(click()).toBe(true);
      yield* minutes(5);
      expect(inControl()).toBe(true);
      yield* minutes(6);
      expect(inControl()).toBe(false);
      expect(click()).toBe(true);
      expect(inControl()).toBe(true);
      yield* minutes(11);
      expect(inControl()).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("stays with another viewer who took it in the meantime", () =>
    Effect.gen(function* () {
      const { service } = fakeComputers({ running: true });
      const click = (yield* holdControl(service, "agent-1", "phone"))!;
      yield* minutes(6);
      yield* service.takeControl("agent-1", "laptop");
      expect(click()).toBe(false);
      yield* minutes(6);
      expect(service.hasControl("agent-1", "laptop")).toBe(true);
      yield* service.releaseControl("agent-1", "laptop");
      expect(click()).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("does not come back by itself after another viewer took it", () =>
    Effect.gen(function* () {
      const { service } = fakeComputers({ running: true });
      const click = (yield* holdControl(service, "agent-1", "phone"))!;
      yield* service.takeControl("agent-1", "laptop");
      yield* minutes(11);
      yield* service.releaseControl("agent-1", "laptop");
      expect(click()).toBe(false);
    }).pipe(Effect.scoped),
  );
});

describe("computer live view stream", () => {
  it.live("shows the screen to a watcher but drops their mouse", () =>
    Effect.gen(function* () {
      const { greeting } = yield* watchAndPoint(false);
      expect(greeting).toBe("RFB 003.008\n");
      expect(Buffer.concat(received)).toEqual(handshake);
    }),
  );

  it.live("forwards the mouse of the viewer holding control", () =>
    Effect.gen(function* () {
      const { fake, heldControl } = yield* watchAndPoint(true);
      expect(Buffer.concat(received)).toEqual(Buffer.concat([handshake, pointer]));
      expect(heldControl).toBe(true);
      expect(fake.events[0]).toBe("take");
    }),
  );

  it.live("gives control back to a window that asks for what it had", () =>
    Effect.gen(function* () {
      const fake = fakeComputers({ running: true, returns: true });
      const { socket, first } = yield* openLiveView(fake, "&control=1&view=window-0001&back=1");
      expect(first.toString("latin1")).toBe("RFB 003.008\n");
      expect(fake.inControl()).toBe(true);
      expect(fake.events).toEqual(["return"]);
      socket.destroy();
    }).pipe(Effect.scoped),
  );

  it.live("closes with its own code when that control is no longer theirs", () =>
    Effect.gen(function* () {
      const fake = fakeComputers({ running: true });
      const { socket, first } = yield* openLiveView(fake, "&control=1&view=window-0001&back=1");
      expect(first.readUInt16BE(0)).toBe(COMPUTER_CONTROL_NOT_RETURNED_CLOSE_CODE);
      expect(fake.inControl()).toBe(false);
      expect(fake.events).not.toContain("take");
      socket.destroy();
    }).pipe(Effect.scoped),
  );

  it.live.each(["", "&view=", "&view=short", "&view=window%200001"])(
    "refuses a window that comes back for control without saying which it is (%s)",
    (view) =>
      Effect.gen(function* () {
        // Even control that would be handed back is not, as nobody can tell whose it was.
        const fake = fakeComputers({ running: true, returns: true });
        const { socket, first } = yield* openLiveView(fake, `&control=1&back=1${view}`);
        socket.destroy();
        expect(first.readUInt16BE(0)).toBe(COMPUTER_CONTROL_NOT_RETURNED_CLOSE_CODE);
        expect(fake.inControl()).toBe(false);
        expect(fake.events).not.toContain("take");
      }).pipe(Effect.scoped),
  );
});
