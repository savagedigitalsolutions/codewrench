// @effect-diagnostics nodeBuiltinImport:off globalDate:off preferSchemaOverJson:off - a stub computerd listens on a real unix socket in a temp folder, and podman's JSON is faked by hand.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import {
  AGENT_LABEL,
  CONTAINER_LABEL,
  MEMORY_LABEL,
  MEMORY_SWAP_LABEL,
  PIDS_LABEL,
  SHARED_BROWSER_AGENT_ID,
  type ComputerLayoutConfig,
} from "./computerLayout.ts";
import * as ComputerService from "./ComputerService.ts";
import { RFB_UPGRADE } from "./ComputerSocketProxy.ts";
import { Podman } from "./Podman.ts";

const IMAGE_ID = "f".repeat(64);

interface FakeContainer {
  State: string;
  Labels: Record<string, string>;
  ImageID: string;
  StartedAt: number;
  socket: string;
  server?: NodeHttp.Server | undefined;
  streams: Set<NodeStream.Duplex>;
  actions: string[];
}

/** podman as far as the service uses it, with a stub computerd per running container. */
const makeFakePodman = () => {
  const containers = new Map<string, FakeContainer>();
  const calls: string[][] = [];
  let imageId = IMAGE_ID;

  const startStub = (container: FakeContainer) =>
    new Promise<void>((resolve) => {
      NodeFS.rmSync(container.socket, { force: true });
      const files = new Map<string, Buffer>();
      const server = NodeHttp.createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          const url = new URL(request.url ?? "/", "http://computer");
          if (url.pathname === "/health") return response.writeHead(200).end("{}");
          if (url.pathname === "/actions") {
            const action = JSON.parse(Buffer.concat(chunks).toString()) as { _tag: string };
            container.actions.push(action._tag);
            return response
              .writeHead(200)
              .end(JSON.stringify({ _tag: "done", cursor: { x: 1, y: 2 } }));
          }
          if (url.pathname === "/files") {
            const path = url.searchParams.get("path") ?? "";
            if (request.method === "PUT") {
              files.set(path, Buffer.concat(chunks));
              return response.writeHead(200).end("{}");
            }
            const file = files.get(path);
            return file === undefined
              ? response.writeHead(404).end()
              : response.writeHead(200).end(file);
          }
          response.writeHead(404).end("{}");
        });
      });
      server.on("upgrade", (request, socket) => {
        container.streams.add(socket);
        socket.write(
          `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ${request.headers.upgrade}\r\n\r\nRFB 003.008\n`,
        );
      });
      container.server = server;
      container.State = "running";
      container.StartedAt = Math.floor(Date.now() / 1000);
      server.listen(container.socket, () => resolve());
    });

  const stopStub = (container: FakeContainer) =>
    new Promise<void>((resolve) => {
      container.State = "exited";
      if (container.server === undefined) return resolve();
      container.server.closeAllConnections();
      for (const stream of container.streams) stream.destroy();
      container.streams.clear();
      container.server.close(() => resolve());
      container.server = undefined;
    });

  const run = (args: ReadonlyArray<string>) =>
    Effect.promise(async () => {
      calls.push([...args]);
      const ok = (stdout = "") => ({ stdout, stderr: "", code: 0 });
      switch (args[0]) {
        case "ps":
          return ok(
            JSON.stringify(
              [...containers].map(([name, container]) => ({
                Names: [name],
                State: container.State,
                ImageID: container.ImageID,
                Labels: container.Labels,
                StartedAt: container.StartedAt,
              })),
            ),
          );
        case "image":
          return ok(`${imageId}\n`);
        case "run": {
          const name = args[args.indexOf("--name") + 1] as string;
          const labels: Record<string, string> = {};
          args.forEach((arg, index) => {
            if (arg !== "--label") return;
            const [key, value] = (args[index + 1] as string).split("=", 2);
            labels[key as string] = value as string;
          });
          const runVolume = args.find((arg) => arg.endsWith(":/run/computer:rw")) as string;
          const container: FakeContainer = {
            State: "created",
            Labels: labels,
            ImageID: imageId,
            StartedAt: 0,
            socket: NodePath.join(runVolume.split(":")[0] as string, "computerd.sock"),
            streams: new Set(),
            actions: [],
          };
          containers.set(name, container);
          await startStub(container);
          return ok("id\n");
        }
        case "start": {
          const container = containers.get(args[1] as string);
          if (container === undefined)
            return { stdout: "", stderr: "no such container", code: 125 };
          await startStub(container);
          return ok();
        }
        case "stop": {
          const container = containers.get(args.at(-1) as string);
          if (container === undefined)
            return { stdout: "", stderr: "no such container", code: 125 };
          await stopStub(container);
          return ok();
        }
        case "update":
          return containers.has(args.at(-1) as string)
            ? ok()
            : { stdout: "", stderr: "no such container", code: 125 };
        case "rm": {
          const name = args.at(-1) as string;
          const container = containers.get(name);
          if (container !== undefined) await stopStub(container);
          containers.delete(name);
          return ok();
        }
        default:
          return { stdout: "", stderr: `unexpected ${args[0]}`, code: 125 };
      }
    });

  return {
    containers,
    calls,
    rebuildImage: () => {
      imageId = "e".repeat(64);
    },
    closeAll: () => Promise.all([...containers.values()].map(stopStub)),
    layer: Layer.succeed(Podman, Podman.of({ run })),
  };
};

let dir = "";
let layout: ComputerLayoutConfig;
let enabled = true;
let fake = makeFakePodman();

beforeEach(() => {
  dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cw-computers-"));
  const storageRoot = NodePath.join(dir, "storage");
  NodeFS.mkdirSync(storageRoot, { mode: 0o700 });
  layout = {
    storageRoot,
    runRoot: NodePath.join(dir, "run"),
    image: "localhost/codewrench-agent-computer:latest",
    cpus: 2,
    memory: "4g",
    memorySwap: "5g",
    sharedBrowserMemory: "6g",
    sharedBrowserMemorySwap: "7g",
    pidsLimit: 1024,
    sharedBrowserPidsLimit: 4096,
  };
  enabled = true;
  fake = makeFakePodman();
});

afterEach(async () => {
  await fake.closeAll();
  NodeFS.rmSync(dir, { recursive: true, force: true });
});

const withService = <A, E>(
  use: (service: ComputerService.ComputerService["Service"]) => Effect.Effect<A, E>,
  options: Partial<ComputerService.ComputerServiceOptions> = {},
) =>
  Effect.gen(function* () {
    const service = yield* ComputerService.make({
      isEnabled: Effect.sync(() => enabled),
      layout,
      uid: process.getuid?.() ?? -1,
      ...options,
    });
    return yield* use(service);
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(fake.layer, NodeServices.layer)));

const runCount = () => fake.calls.filter((args) => args[0] === "run").length;
const mode = (path: string) => NodeFS.statSync(path).mode & 0o777;

describe("ComputerService", () => {
  it.live("starts a computer in private folders with the isolation flags", () =>
    withService((service) =>
      Effect.gen(function* () {
        const status = yield* service.start("grok-bot:abc");
        expect(status).toMatchObject({
          agentId: "grok-bot:abc",
          computerId: "grok-bot-abc",
          state: "running",
          storage: "shared",
          humanInControl: false,
        });
        expect(mode(NodePath.join(layout.storageRoot, "grok-bot-abc"))).toBe(0o700);
        expect(mode(NodePath.join(layout.storageRoot, "grok-bot-abc", "home"))).toBe(0o700);
        expect(mode(layout.runRoot)).toBe(0o700);
        expect(mode(NodePath.join(layout.runRoot, "grok-bot-abc", "run"))).toBe(0o700);

        const args = fake.calls.find((call) => call[0] === "run") ?? [];
        for (const flag of [
          "--read-only",
          "--cap-drop=all",
          "--security-opt=no-new-privileges",
          "--network=pasta",
          "--cpus=2",
          "--memory=4g",
          "--memory-swap=5g",
          "--pids-limit=1024",
          "--userns=keep-id:uid=1000,gid=1000",
        ]) {
          expect(args).toContain(flag);
        }
        expect(args.some((arg) => arg.startsWith("--publish") || arg === "-p")).toBe(false);
        expect(args).toContain(`${CONTAINER_LABEL}=1`);
        expect(args).toContain(`${AGENT_LABEL}=grok-bot:abc`);

        // Starting a running computer does not run another container.
        yield* service.start("grok-bot:abc");
        expect(runCount()).toBe(1);
      }),
    ),
  );

  it.live("does nothing while switched off", () =>
    withService((service) =>
      Effect.gen(function* () {
        enabled = false;
        const exit = yield* Effect.exit(service.start("agent-1"));
        expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("disabled");
        expect(fake.calls.filter((args) => args[0] !== "ps")).toEqual([]);
      }),
    ),
  );

  it.live("refuses storage other users can open", () =>
    withService((service) =>
      Effect.gen(function* () {
        NodeFS.chmodSync(layout.storageRoot, 0o750);
        const exit = yield* Effect.exit(service.start("agent-1"));
        expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("storage_unsafe");
        expect(runCount()).toBe(0);
      }),
    ),
  );

  it.live("names the exact storage path when it is missing, before anyone presses Start", () =>
    withService((service) =>
      Effect.gen(function* () {
        NodeFS.rmSync(layout.storageRoot, { recursive: true });
        expect((yield* service.list).setupNeeded).toContain(`(${layout.storageRoot})`);

        const exit = yield* Effect.exit(service.start("agent-1"));
        expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("setup_needed");
        expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain(layout.storageRoot);
        expect(runCount()).toBe(0);
      }),
    ),
  );

  it.live("still lists a running computer when its storage goes missing", () =>
    withService((service) =>
      Effect.gen(function* () {
        yield* service.start("agent-1");
        NodeFS.rmSync(layout.storageRoot, { recursive: true });
        const list = yield* service.list;
        expect(list.setupNeeded).toContain(layout.storageRoot);
        expect(list.computers.map((computer) => computer.state)).toEqual(["running"]);
      }),
    ),
  );

  it.live("treats a symlink to nowhere as missing, and follows a good one", () =>
    withService((service) =>
      Effect.gen(function* () {
        const dataset = NodePath.join(dir, "dataset");
        NodeFS.rmSync(layout.storageRoot, { recursive: true });
        NodeFS.symlinkSync(dataset, layout.storageRoot);
        expect((yield* service.list).setupNeeded).toContain(layout.storageRoot);

        NodeFS.mkdirSync(dataset, { mode: 0o700 });
        expect((yield* service.list).setupNeeded).toBeNull();
        expect((yield* service.start("agent-1")).state).toBe("running");
        expect(mode(NodePath.join(dataset, "agent-1", "home"))).toBe(0o700);
      }),
    ),
  );

  describe.each([{ envVar: "unset" }, { envVar: "set" }])(
    "with T3CODE_COMPUTERS_STORAGE_ROOT $envVar",
    ({ envVar }) => {
      it.live("starts in the path it reports", () => {
        const baseDir = NodePath.join(dir, "base");
        const expected =
          envVar === "set"
            ? NodePath.join(dir, "elsewhere")
            : NodePath.join(baseDir, "computer-storage");
        vi.stubEnv("T3CODE_COMPUTERS_STORAGE_ROOT", envVar === "set" ? expected : undefined);
        return Effect.gen(function* () {
          const service = yield* ComputerService.ComputerService;
          expect((yield* service.list).setupNeeded).toContain(`(${expected})`);

          NodeFS.mkdirSync(expected, { recursive: true, mode: 0o700 });
          expect((yield* service.list).setupNeeded).toBeNull();
          expect((yield* service.start("agent-1")).state).toBe("running");
          expect(mode(NodePath.join(expected, "agent-1", "home"))).toBe(0o700);
        }).pipe(
          Effect.provide(
            ComputerService.layer({ isEnabled: Effect.succeed(true) }).pipe(
              Layer.provide(Layer.merge(fake.layer, ServerConfig.layerTest(dir, baseDir))),
              Layer.provideMerge(NodeServices.layer),
            ),
          ),
          Effect.scoped,
          Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())),
        );
      });
    },
  );

  it.live("keeps at most four running", () =>
    withService((service) =>
      Effect.gen(function* () {
        yield* Effect.forEach(["a1", "a2", "a3", "a4"], (agentId) => service.start(agentId));
        const exit = yield* Effect.exit(service.start("a5"));
        expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("at_capacity");
        yield* service.stop("a1");
        expect((yield* service.start("a5")).state).toBe("running");
      }),
    ),
  );

  it.live("restarts a stopped computer, and replaces it after the image is rebuilt", () =>
    withService((service) =>
      Effect.gen(function* () {
        yield* service.start("agent-1");
        expect((yield* service.stop("agent-1")).state).toBe("stopped");
        yield* service.start("agent-1");
        expect(fake.calls.filter((args) => args[0] === "start")).toHaveLength(1);

        yield* service.stop("agent-1");
        fake.rebuildImage();
        yield* service.start("agent-1");
        expect(fake.calls.some((args) => args[0] === "rm")).toBe(true);
        expect(runCount()).toBe(2);
      }),
    ),
  );

  it.live("gives the shared browser room for every thread's tabs and caps container swap", () =>
    withService(
      (service) =>
        Effect.gen(function* () {
          yield* service.start(SHARED_BROWSER_AGENT_ID);
          yield* service.start("agent-1");
          const runs = fake.calls.filter((call) => call[0] === "run");
          expect(runs[0]).toContain("--pids-limit=4096");
          expect(runs[0]).toContain(`${PIDS_LABEL}=4096`);
          expect(runs[0]).toContain("--memory=6g");
          expect(runs[0]).toContain("--memory-swap=7g");
          expect(runs[0]).toContain(`${MEMORY_LABEL}=6g`);
          expect(runs[0]).toContain(`${MEMORY_SWAP_LABEL}=7g`);
          // One agent's own computer keeps the smaller limit.
          expect(runs[1]).toContain("--pids-limit=1024");
          expect(runs[1]).toContain(`${PIDS_LABEL}=1024`);
          expect(runs[1]).toContain("--memory=4g");
          expect(runs[1]).toContain("--memory-swap=5g");
          expect(runs[1]).toContain(`${MEMORY_LABEL}=4g`);
          expect(runs[1]).toContain(`${MEMORY_SWAP_LABEL}=5g`);
        }),
      { sharedBrowserEnabled: Effect.succeed(true) },
    ),
  );

  it.live("replaces a stopped shared browser that was created with the old limit", () =>
    withService(
      (service) =>
        Effect.gen(function* () {
          yield* service.start(SHARED_BROWSER_AGENT_ID);
          yield* service.start("agent-1");
          // Containers from before the pids label: both were created with 1024.
          for (const container of fake.containers.values()) delete container.Labels[PIDS_LABEL];
          yield* service.stop(SHARED_BROWSER_AGENT_ID);
          yield* service.stop("agent-1");
          yield* service.start(SHARED_BROWSER_AGENT_ID);
          yield* service.start("agent-1");
          // The shared browser is run again with the new limit; the agent's computer just starts.
          const runs = fake.calls.filter((call) => call[0] === "run");
          expect(runs).toHaveLength(3);
          expect(runs[2]).toContain("--pids-limit=4096");
          expect(fake.calls.filter((call) => call[0] === "start")).toEqual([
            ["start", "codewrench-computer-agent-1"],
          ]);
        }),
      { sharedBrowserEnabled: Effect.succeed(true) },
    ),
  );

  it.live("replaces stopped computers created without the memory-swap label", () =>
    withService(
      (service) =>
        Effect.gen(function* () {
          yield* service.start(SHARED_BROWSER_AGENT_ID);
          yield* service.start("agent-1");
          for (const container of fake.containers.values()) {
            delete container.Labels[MEMORY_LABEL];
            delete container.Labels[MEMORY_SWAP_LABEL];
          }
          yield* service.stop(SHARED_BROWSER_AGENT_ID);
          yield* service.stop("agent-1");
          yield* service.start(SHARED_BROWSER_AGENT_ID);
          yield* service.start("agent-1");
          const runs = fake.calls.filter((call) => call[0] === "run");
          expect(runs).toHaveLength(4);
          expect(runs[2]).toContain("--memory=6g");
          expect(runs[2]).toContain("--memory-swap=7g");
          expect(runs[3]).toContain("--memory=4g");
          expect(runs[3]).toContain("--memory-swap=5g");
        }),
      { sharedBrowserEnabled: Effect.succeed(true) },
    ),
  );

  it.live(
    "replaces a stopped computer with a stale memory-swap label when memorySwap is omitted",
    () => {
      const {
        memorySwap: _droppedSwap,
        sharedBrowserMemorySwap: _droppedSharedSwap,
        ...noSwapLayout
      } = layout;
      layout = noSwapLayout;
      return withService((service) =>
        Effect.gen(function* () {
          yield* service.start("agent-1");
          yield* service.start("agent-2");
          yield* service.stop("agent-1");
          yield* service.stop("agent-2");

          // agent-1 carries a stale swap cap label; agent-2 has none.
          fake.containers.get("codewrench-computer-agent-1")!.Labels[MEMORY_SWAP_LABEL] = "5g";
          delete fake.containers.get("codewrench-computer-agent-2")!.Labels[MEMORY_SWAP_LABEL];

          yield* service.start("agent-1");
          yield* service.start("agent-2");

          expect(fake.calls.filter((args) => args[0] === "rm")).toEqual([
            ["rm", "--force", "codewrench-computer-agent-1"],
          ]);
          expect(fake.calls.filter((args) => args[0] === "start")).toEqual([
            ["start", "codewrench-computer-agent-2"],
          ]);
          const runs = fake.calls.filter((call) => call[0] === "run");
          expect(runs).toHaveLength(3);
          expect(runs[2]!.some((arg) => arg.startsWith("--memory-swap="))).toBe(false);
        }),
      );
    },
  );

  it.live("raises the limit of a shared browser left running by an older release, once", () =>
    withService(
      (service) =>
        Effect.gen(function* () {
          yield* service.start(SHARED_BROWSER_AGENT_ID);
          yield* service.start("agent-1");
          const updates = () => fake.calls.filter((call) => call[0] === "update");
          // Created by this release: nothing to raise.
          yield* service.start(SHARED_BROWSER_AGENT_ID);
          expect(updates()).toEqual([]);
          for (const container of fake.containers.values()) delete container.Labels[PIDS_LABEL];
          yield* service.start(SHARED_BROWSER_AGENT_ID);
          yield* service.start(SHARED_BROWSER_AGENT_ID);
          yield* service.start("agent-1");
          expect(updates()).toEqual([
            ["update", "--pids-limit=4096", "codewrench-computer-shared-browser"],
          ]);
        }),
      { sharedBrowserEnabled: Effect.succeed(true) },
    ),
  );

  it.live("counts live viewers and holds control for one of them", () =>
    withService((service) =>
      Effect.gen(function* () {
        yield* service.start("agent-1");
        yield* Effect.scoped(
          Effect.gen(function* () {
            const socket = yield* service.openStream("agent-1", RFB_UPGRADE);
            const greeting = yield* Effect.promise(
              () =>
                new Promise<string>((resolve) => {
                  socket.once("data", (chunk: Buffer) => resolve(chunk.toString()));
                  socket.resume();
                }),
            );
            expect(greeting).toBe("RFB 003.008\n");
            expect((yield* service.status("agent-1")).viewers).toBe(1);

            yield* service.takeControl("agent-1", "viewer-a");
            expect(service.humanInControl("agent-1")).toBe(true);
            yield* service.releaseControl("agent-1", "viewer-b");
            expect(service.hasControl("agent-1", "viewer-a")).toBe(true);
            expect(service.resumeControl("agent-1", "viewer-b")).toBe(false);
            yield* service.releaseControl("agent-1", "viewer-a");
            expect(service.humanInControl("agent-1")).toBe(false);
            expect(service.resumeControl("agent-1", "viewer-b")).toBe(true);
            expect(service.hasControl("agent-1", "viewer-b")).toBe(true);
            yield* service.releaseControl("agent-1", "viewer-b");
          }),
        );
        expect((yield* service.status("agent-1")).viewers).toBe(0);
      }),
    ),
  );

  it.live(
    "runs agent actions, starting the computer, and refuses them while a human has control",
    () =>
      withService((service) =>
        Effect.gen(function* () {
          const first = yield* service.act("agent-1", { _tag: "cursor_position" });
          expect(first).toEqual({ _tag: "done", cursor: { x: 1, y: 2 } });
          expect(runCount()).toBe(1);

          yield* service.takeControl("agent-1", "viewer-a");
          const refused = yield* service.act("agent-1", {
            _tag: "left_click",
            at: { x: 5, y: 5 },
          });
          expect(refused).toMatchObject({ _tag: "refused", reason: "human_in_control" });
          const container = [...fake.containers.values()][0];
          expect(container?.actions).toEqual(["cursor_position"]);

          yield* service.releaseControl("agent-1", "viewer-a");
          expect((yield* service.act("agent-1", { _tag: "screenshot" }))._tag).toBe("done");
        }),
      ),
  );

  describe("control after a dropped connection", () => {
    const viewer = (view: string, connection: number) =>
      ComputerService.computerViewerId("session-1", view, connection);
    const dropped = viewer("window-a", 1);
    const returning = viewer("window-a", 2);
    /** The first window has control and its connection drops. */
    const drop = (service: ComputerService.ComputerService["Service"]) =>
      Effect.andThen(
        service.takeControl("agent-1", dropped),
        service.releaseControl("agent-1", dropped),
      );

    it.effect("comes back to the same window within two minutes, and not after", () =>
      withService((service) =>
        Effect.gen(function* () {
          yield* drop(service);
          yield* TestClock.adjust(Duration.seconds(119));
          expect(yield* service.returnControl("agent-1", returning)).toBe(true);
          expect(service.hasControl("agent-1", returning)).toBe(true);
          expect(service.agentMayAct("agent-1")).toBe(false);

          yield* service.releaseControl("agent-1", returning);
          yield* TestClock.adjust(Duration.seconds(121));
          expect(yield* service.returnControl("agent-1", viewer("window-a", 3))).toBe(false);
          expect(service.humanInControl("agent-1")).toBe(false);
        }),
      ),
    );

    it.effect("comes back while the dropped connection still looks open here", () =>
      withService((service) =>
        Effect.gen(function* () {
          yield* service.takeControl("agent-1", dropped);
          expect(yield* service.returnControl("agent-1", returning)).toBe(true);
          // The old socket is noticed as gone only now, and takes nothing with it.
          yield* service.releaseControl("agent-1", dropped);
          expect(service.hasControl("agent-1", returning)).toBe(true);
        }),
      ),
    );

    it.effect("stays with whoever took it meanwhile, and is over once they leave", () =>
      withService((service) =>
        Effect.gen(function* () {
          yield* drop(service);
          const other = viewer("window-b", 2);
          yield* service.takeControl("agent-1", other);
          expect(yield* service.returnControl("agent-1", returning)).toBe(false);
          expect(service.hasControl("agent-1", other)).toBe(true);
          yield* service.releaseControl("agent-1", other);
          expect(yield* service.returnControl("agent-1", returning)).toBe(false);
        }),
      ),
    );

    it.effect("does not come back once the agent has carried on", () =>
      withService((service) =>
        Effect.gen(function* () {
          yield* drop(service);
          expect(service.agentMayAct("agent-1")).toBe(true);
          expect(yield* service.returnControl("agent-1", returning)).toBe(false);
        }),
      ),
    );

    it.effect("an agent refused while someone has control does not end their claim", () =>
      withService((service) =>
        Effect.gen(function* () {
          yield* service.takeControl("agent-1", dropped);
          expect(service.agentMayAct("agent-1")).toBe(false);
          yield* service.releaseControl("agent-1", dropped);
          expect(yield* service.returnControl("agent-1", returning)).toBe(true);
        }),
      ),
    );

    it.effect("does not come back from another session or window, or after a restart", () =>
      withService((service) =>
        Effect.gen(function* () {
          // A server that just started knows of nobody.
          expect(yield* service.returnControl("agent-1", returning)).toBe(false);
          yield* drop(service);
          const elsewhere = ComputerService.computerViewerId("session-2", "window-a", 2);
          expect(yield* service.returnControl("agent-1", elsewhere)).toBe(false);
          expect(yield* service.returnControl("agent-1", viewer("window-b", 2))).toBe(false);
          expect(yield* service.returnControl("agent-1", returning)).toBe(true);
        }),
      ),
    );

    it.live("an agent action ends the claim, and so does stopping the computer", () =>
      withService((service) =>
        Effect.gen(function* () {
          yield* service.start("agent-1");
          yield* drop(service);
          yield* service.act("agent-1", { _tag: "screenshot" });
          expect(yield* service.returnControl("agent-1", returning)).toBe(false);
          yield* drop(service);
          yield* service.stop("agent-1");
          expect(yield* service.returnControl("agent-1", returning)).toBe(false);
        }),
      ),
    );
  });

  it.live("moves files in and out of the computer's home", () =>
    withService((service) =>
      Effect.gen(function* () {
        yield* service.putFile("agent-1", "Downloads/a.txt", new TextEncoder().encode("hi"));
        const bytes = yield* service.getFile("agent-1", "Downloads/a.txt");
        expect(new TextDecoder().decode(bytes)).toBe("hi");
        const missing = yield* Effect.exit(service.getFile("agent-1", "nope.txt"));
        expect(Exit.isFailure(missing)).toBe(true);
      }),
    ),
  );

  it.live("refuses a live view of a stopped computer", () =>
    withService((service) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(Effect.scoped(service.openStream("agent-1", RFB_UPGRADE)));
        expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("not_running");
      }),
    ),
  );
});

describe("computer names", () => {
  it.live("names a thread's computer after the thread and the shared one plainly", () =>
    withService(
      (service) =>
        Effect.gen(function* () {
          yield* service.start("secret-thread:abc");
          yield* service.start("grok-bot:abc");
          const status = yield* service.status("secret-thread:abc");
          expect(status.title).toBe("SOCIAL GROWTH");
          // Old clients decode the same record: the id they show is unchanged.
          expect(status.computerId).toBe("secret-thread-abc");
          expect((yield* service.status("grok-bot:abc")).title).toBeUndefined();
          expect((yield* service.status(SHARED_BROWSER_AGENT_ID)).title).toBe("Shared browser");
        }),
      {
        threadTitle: (agentId) =>
          Effect.succeed(agentId === "secret-thread:abc" ? "SOCIAL GROWTH" : undefined),
      },
    ),
  );
});

describe("idle stop", () => {
  it.effect("stops a computer nobody used for 20 minutes, but not one being watched", () =>
    withService((service) =>
      Effect.gen(function* () {
        yield* service.start("idle");
        yield* service.start("watched");
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* service.openStream("watched", RFB_UPGRADE);
            yield* TestClock.adjust(Duration.minutes(21));
            yield* service.checkIdle;
            expect((yield* service.status("idle")).state).toBe("stopped");
            expect((yield* service.status("watched")).state).toBe("running");
          }),
        );
      }),
    ),
  );

  it.effect(
    "keeps a computer up while a sign-in card waits, then gives it a full idle period",
    () => {
      let held: ReadonlySet<string> = new Set(["signing-in"]);
      return withService(
        (service) =>
          Effect.gen(function* () {
            yield* service.start("signing-in");
            yield* service.start("idle");
            yield* TestClock.adjust(Duration.minutes(21));
            yield* service.checkIdle;
            expect((yield* service.status("signing-in")).state).toBe("running");
            expect((yield* service.status("idle")).state).toBe("stopped");

            // The card is answered: the agent gets time to carry on, then the normal rule applies.
            held = new Set();
            yield* TestClock.adjust(Duration.minutes(5));
            yield* service.checkIdle;
            expect((yield* service.status("signing-in")).state).toBe("running");
            yield* TestClock.adjust(Duration.minutes(16));
            yield* service.checkIdle;
            expect((yield* service.status("signing-in")).state).toBe("stopped");
          }),
        { signInHolds: Effect.sync(() => held) },
      );
    },
  );

  it.effect("starts a stopped computer a waiting card needs, so old apps can open it", () =>
    withService(
      (service) =>
        Effect.gen(function* () {
          yield* service.start("signing-in");
          yield* service.stop("signing-in");
          yield* service.checkIdle;
          expect((yield* service.status("signing-in")).state).toBe("running");
        }),
      { signInHolds: Effect.succeed(new Set(["signing-in"])) },
    ),
  );

  it.effect("does not bring back the shared browser after it is switched off", () =>
    withService(
      (service) =>
        Effect.gen(function* () {
          yield* service.checkIdle;
          expect((yield* service.list).computers.map((computer) => computer.agentId)).not.toContain(
            SHARED_BROWSER_AGENT_ID,
          );
        }),
      {
        sharedBrowserEnabled: Effect.succeed(false),
        signInHolds: Effect.succeed(new Set([SHARED_BROWSER_AGENT_ID])),
      },
    ),
  );

  it.effect("a failed start for a waiting card does not end the sweep", () =>
    withService(
      (service) =>
        Effect.gen(function* () {
          enabled = false;
          yield* service.checkIdle;
          enabled = true;
          expect((yield* service.status("signing-in")).state).toBe("absent");
        }),
      { signInHolds: Effect.succeed(new Set(["signing-in"])) },
    ),
  );
});

describe("stale containers", () => {
  it.effect("removes a computer stuck stopping, keeps a running one, and starts it again", () =>
    withService((service) =>
      Effect.gen(function* () {
        yield* service.start("stuck");
        yield* service.start("working");
        // podman's clock and the test clock must agree for ages to mean anything.
        for (const container of fake.containers.values()) container.StartedAt = 1;
        (fake.containers.get("codewrench-computer-stuck") as FakeContainer).State = "stopping";

        yield* TestClock.adjust(Duration.minutes(11));
        yield* service.removeStale;
        expect(fake.calls.filter((args) => args[0] === "rm")).toEqual([
          ["rm", "--force", "codewrench-computer-stuck"],
        ]);
        expect((yield* service.status("stuck")).state).toBe("absent");
        expect((yield* service.status("working")).state).toBe("running");

        yield* service.start("stuck");
        expect((yield* service.status("stuck")).state).toBe("running");
      }),
    ),
  );

  it.effect("leaves a stuck computer alone while someone watches it", () =>
    withService((service) =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* service.start("watched");
          yield* service.openStream("watched", RFB_UPGRADE);
          const container = fake.containers.get("codewrench-computer-watched") as FakeContainer;
          container.StartedAt = 1;
          container.State = "stopping";

          yield* TestClock.adjust(Duration.minutes(11));
          yield* service.removeStale;
          expect(fake.calls.filter((args) => args[0] === "rm")).toEqual([]);
        }),
      ),
    ),
  );
});
