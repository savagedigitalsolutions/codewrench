/**
 * ComputerService - one desktop container per agent, run with rootless podman.
 *
 * Starts, stops and reports on agents' computers, stops idle ones, caps how many run at once, and
 * holds the live view's control lock: while someone has taken control, agent actions are refused
 * with `human_in_control`. Before anything starts it checks that the storage and socket folders
 * belong to the server user and that no one else can open them. See
 * docs/operations/agent-computers.md.
 *
 * @module ComputerService
 */
import {
  ComputerAction,
  ComputerActionResult,
  ComputerClipboardContent,
  ComputerClipboardWriteInput,
  ComputerClipboardWriteResult,
  type ComputerCommand,
  ComputerError,
  type ComputerListResult,
  type ComputerStatus,
  type ComputerStorage,
  SHARED_BROWSER_TITLE,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as NodeNet from "node:net";

import * as ServerConfig from "../config.ts";
import {
  AGENT_LABEL,
  computerIdFor,
  computerPaths,
  type ComputerLayoutConfig,
  SHARED_BROWSER_AGENT_ID,
  SHARED_BROWSER_POLICY,
  CONTAINER_LABEL,
  containerNameFor,
  createdMemory,
  createdMemorySwap,
  createdPidsLimit,
  memoryFor,
  memorySwapFor,
  pidsLimitFor,
  podmanRunArgs,
} from "./computerLayout.ts";
import * as ComputerSocketProxy from "./ComputerSocketProxy.ts";
import { parseContainers, Podman, PODMAN_SETUP_HINT, type PodmanContainer } from "./Podman.ts";
import { staleContainers } from "./staleContainers.ts";

const MAX_RUNNING = 4;
const IDLE_STOP_AFTER = Duration.minutes(20);
const HEALTH_TIMEOUT = Duration.seconds(2);
const START_TIMEOUT = Duration.seconds(60);
const STREAM_OPEN_TIMEOUT = Duration.seconds(10);
const CLIPBOARD_TIMEOUT = Duration.seconds(8);
const decodeClipboardContent = Schema.decodeUnknownOption(
  Schema.fromJsonString(ComputerClipboardContent),
);
const decodeClipboardWriteResult = Schema.decodeUnknownOption(
  Schema.fromJsonString(ComputerClipboardWriteResult),
);
const encodeClipboardWriteInput = Schema.encodeSync(
  Schema.fromJsonString(ComputerClipboardWriteInput),
);
const REAP_EVERY = Duration.minutes(1);
const FIRST_CLEANUP_AFTER = Duration.minutes(2);
const CLEANUP_EVERY = Duration.minutes(20);

export interface ComputerServiceOptions {
  /** The owner's switch (`director2.computers`). Read on every start, so turning it off takes effect at once. */
  readonly isEnabled: Effect.Effect<boolean>;
  /**
   * The shared browser's switch (`director2.sharedBrowser`). On, the shared computer may run
   * without `isEnabled` and one running slot is kept for it; no other computer is affected.
   */
  readonly sharedBrowserEnabled?: Effect.Effect<boolean>;
  /** Computers a waiting sign-in card needs. They stay up, and come back if they went down. */
  readonly signInHolds?: Effect.Effect<ReadonlySet<string>>;
  /** The title of the thread a computer belongs to, if it belongs to one. */
  readonly threadTitle?: (agentId: string) => Effect.Effect<string | undefined>;
  readonly layout: ComputerLayoutConfig;
  /** The server user's uid, which must own every folder a computer uses. */
  readonly uid: number;
}

export class ComputerService extends Context.Service<
  ComputerService,
  {
    readonly list: Effect.Effect<ComputerListResult, ComputerError>;
    /** The Computers view's one call: start or stop if asked, then the list. */
    readonly command: (input: ComputerCommand) => Effect.Effect<ComputerListResult, ComputerError>;
    readonly status: (agentId: string) => Effect.Effect<ComputerStatus, ComputerError>;
    /** Starts the computer if needed and waits until its desktop answers. */
    readonly start: (agentId: string) => Effect.Effect<ComputerStatus, ComputerError>;
    readonly stop: (agentId: string) => Effect.Effect<ComputerStatus, ComputerError>;
    /** The computer's socket, starting it first. Counts as use for the idle timer. */
    readonly socketFor: (agentId: string) => Effect.Effect<string, ComputerError>;
    /** A raw stream to a running computer; counts as a viewer until the scope closes. */
    readonly openStream: (
      agentId: string,
      kind: ComputerSocketProxy.ComputerStreamKind,
    ) => Effect.Effect<NodeNet.Socket, ComputerError, Scope.Scope>;
    /** Someone in the live view takes control; any earlier holder loses it. */
    readonly takeControl: (agentId: string, viewerId: string) => Effect.Effect<void>;
    readonly releaseControl: (agentId: string, viewerId: string) => Effect.Effect<void>;
    readonly hasControl: (agentId: string, viewerId: string) => boolean;
    /** Take control back after it was released for not being used. False when someone else has it. */
    readonly resumeControl: (agentId: string, viewerId: string) => boolean;
    /**
     * Give control back to a view whose connection dropped (see `computerViewerId`). False when
     * two minutes have passed, someone else took it, the agent has acted since, or the computer
     * or this server restarted.
     */
    readonly returnControl: (agentId: string, viewerId: string) => Effect.Effect<boolean>;
    readonly humanInControl: (agentId: string) => boolean;
    /**
     * Asked before anything the agent does on the screen. False while someone has control. A yes
     * also ends the claim of a viewer who dropped off, because the agent is now carrying on.
     */
    readonly agentMayAct: (agentId: string) => boolean;
    /**
     * One screen action by the agent, starting the computer if needed. Refused with
     * `human_in_control` while someone holds control in the live view.
     */
    readonly act: (
      agentId: string,
      action: ComputerAction,
    ) => Effect.Effect<ComputerActionResult, ComputerError>;
    /** Writes a file under the computer's home (relative path), starting it if needed. */
    readonly putFile: (
      agentId: string,
      path: string,
      bytes: Uint8Array,
    ) => Effect.Effect<void, ComputerError>;
    readonly getFile: (agentId: string, path: string) => Effect.Effect<Uint8Array, ComputerError>;
    /**
     * Reads the running computer's X11 clipboard (UTF-8 text or PNG image). Returns `null` when
     * `knownHash` matches the current clipboard so callers can skip unchanged payloads.
     */
    readonly readClipboard: (
      agentId: string,
      options?: { readonly knownHash?: string },
    ) => Effect.Effect<ComputerClipboardContent | null, ComputerError>;
    /** Writes UTF-8 text or a PNG image to the running computer's X11 clipboard. */
    readonly writeClipboard: (
      agentId: string,
      input: ComputerClipboardWriteInput,
    ) => Effect.Effect<ComputerClipboardWriteResult, ComputerError>;
    /** Stops computers idle past the limit. Runs every minute on its own. */
    readonly checkIdle: Effect.Effect<void, ComputerError>;
    /**
     * Removes containers stuck stopping or unused for an hour; the next start recreates them.
     * Runs shortly after the server starts, then every 20 minutes.
     */
    readonly removeStale: Effect.Effect<void, ComputerError>;
  }
>()("t3/computers/ComputerService") {}

interface Entry {
  readonly agentId: string;
  lastActiveAt: number | null;
  viewers: number;
  controller: string | null;
  /** Who last let go of control, and when. Null once the agent or another viewer moved on. */
  left: { readonly viewerId: string; readonly at: number } | null;
}

const CONTROL_RETURN_WITHIN_MS = Duration.toMillis(Duration.minutes(2));

/**
 * One connection of one view. The view's own part stays the same when it reconnects, so the
 * server can tell the person who dropped off from their other windows and devices.
 */
export const computerViewerId = (sessionId: string, view: string, connection: number) =>
  `${sessionId}:${view}:${connection}`;
const viewOf = (viewerId: string) => viewerId.slice(0, viewerId.lastIndexOf(":"));

const fail = (reason: ComputerError["reason"], message: string) =>
  new ComputerError({ reason, message });

const ACTION_TIMEOUT = Duration.seconds(90);
const FILE_TIMEOUT = Duration.minutes(2);
const decodeActionResult = Schema.decodeUnknownOption(Schema.fromJsonString(ComputerActionResult));
const encodeAction = Schema.encodeSync(Schema.fromJsonString(ComputerAction));

const HUMAN_IN_CONTROL_MESSAGE =
  "The owner has taken control of this computer in the live view. Wait until they hand it back, then look again with a screenshot.";

export const make = Effect.fn("ComputerService.make")(function* (options: ComputerServiceOptions) {
  const podman = yield* Podman;
  const fileSystem = yield* FileSystem.FileSystem;
  const { layout } = options;
  const entries = new Map<string, Entry>();
  // Admission (count running, then run) is one step, so two starts cannot both take the last slot.
  const admission = yield* Semaphore.make(1);
  const locks = new Map<string, Semaphore.Semaphore>();
  const lockFor = (computerId: string) => {
    let lock = locks.get(computerId);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      locks.set(computerId, lock);
    }
    return lock;
  };

  const entryFor = (agentId: string): Entry => {
    const computerId = computerIdFor(agentId);
    let entry = entries.get(computerId);
    if (entry === undefined) {
      entry = { agentId, lastActiveAt: null, viewers: 0, controller: null, left: null };
      entries.set(computerId, entry);
    }
    return entry;
  };

  const touch = (agentId: string) =>
    Clock.currentTimeMillis.pipe(
      Effect.map((now) => {
        entryFor(agentId).lastActiveAt = now;
      }),
    );

  const computerIdOrFail = (agentId: string) =>
    Effect.try({
      try: () => computerIdFor(agentId),
      catch: () => fail("invalid_request", "That agent id cannot name a computer."),
    });

  const requireEnabled = (agentId: string) =>
    Effect.gen(function* () {
      const shared = agentId === SHARED_BROWSER_AGENT_ID;
      const allowed = shared
        ? yield* options.sharedBrowserEnabled ?? Effect.succeed(false)
        : yield* options.isEnabled;
      if (!allowed) {
        return yield* fail(
          "disabled",
          "Agent computers are switched off. Turn them on in Settings, Director 2.0.",
        );
      }
    });

  /** A folder only the server user can open: owned by it, no group or other access. */
  const checkPrivate = (path: string, what: string) =>
    Effect.gen(function* () {
      const info = yield* fileSystem
        .stat(path)
        .pipe(
          Effect.mapError(() =>
            fail("setup_needed", `${what} (${path}) does not exist. ${PODMAN_SETUP_HINT}`),
          ),
        );
      const owner = Option.getOrUndefined(info.uid);
      if (info.type !== "Directory" || owner !== options.uid || (info.mode & 0o077) !== 0) {
        return yield* fail(
          "storage_unsafe",
          `${what} (${path}) must be a folder owned by the server user with mode 0700. Nothing starts until it is.`,
        );
      }
      return info;
    });

  const ensurePrivateDirectory = (path: string, what: string) =>
    Effect.gen(function* () {
      const exists = yield* fileSystem.exists(path).pipe(Effect.orElseSucceed(() => false));
      if (!exists) {
        yield* fileSystem
          .makeDirectory(path, { recursive: true, mode: 0o700 })
          .pipe(Effect.mapError(() => fail("start_failed", `Could not create ${what}.`)));
      }
      return yield* checkPrivate(path, what);
    });

  /** Fails with the exact path the server wants, so setup can't aim at the wrong folder. */
  const resolveStorageRoot = fileSystem
    .realPath(layout.storageRoot)
    .pipe(
      Effect.mapError(() =>
        fail(
          "setup_needed",
          `The computer storage folder (${layout.storageRoot}) is missing. Link that path to the storage dataset, or set T3CODE_COMPUTERS_STORAGE_ROOT in the server's environment (see docs/operations/agent-computers.md).`,
        ),
      ),
    );

  /** Checks every folder the computer will use and reports whether it has its own dataset. */
  const prepareFolders = (computerId: string) =>
    Effect.gen(function* () {
      const paths = computerPaths(layout, computerId);
      const storageRoot = yield* resolveStorageRoot;
      const rootInfo = yield* checkPrivate(storageRoot, "The computer storage folder");
      const computerInfo = yield* ensurePrivateDirectory(paths.root, "This computer's folder");
      yield* ensurePrivateDirectory(paths.home, "This computer's home");
      yield* ensurePrivateDirectory(layout.runRoot, "The computer sockets folder");
      yield* ensurePrivateDirectory(paths.runDir, "This computer's socket folder");
      yield* fileSystem.remove(paths.socket, { force: true }).pipe(Effect.ignore);
      const storage: ComputerStorage = computerInfo.dev === rootInfo.dev ? "shared" : "dataset";
      return { paths, storage };
    });

  const storageOf = (computerId: string) =>
    Effect.gen(function* () {
      const paths = computerPaths(layout, computerId);
      const [root, own] = yield* Effect.all([
        fileSystem.stat(layout.storageRoot),
        fileSystem.stat(paths.root),
      ]);
      return (own.dev === root.dev ? "shared" : "dataset") satisfies ComputerStorage;
    }).pipe(Effect.orElseSucceed(() => null));

  const listContainers = Effect.gen(function* () {
    const result = yield* podman.run([
      "ps",
      "--all",
      "--filter",
      `label=${CONTAINER_LABEL}=1`,
      "--format",
      "json",
    ]);
    if (result.code !== 0) {
      return yield* fail("unreachable", `podman ps failed: ${result.stderr.trim().slice(0, 500)}`);
    }
    const containers = parseContainers(result.stdout);
    if (containers === undefined) {
      return yield* fail("unreachable", "podman ps returned output the server could not read.");
    }
    return containers;
  });

  const findContainer = (computerId: string) =>
    listContainers.pipe(
      Effect.map((containers) =>
        containers.find((container) => container.Names.includes(containerNameFor(computerId))),
      ),
    );

  const currentImageId = podman
    .run(["image", "inspect", "--format", "{{.Id}}", layout.image])
    .pipe(
      Effect.flatMap((result) =>
        result.code === 0
          ? Effect.succeed(result.stdout.trim())
          : Effect.fail(
              fail(
                "setup_needed",
                `The computer image ${layout.image} is not built. Run infra/agent-computer/build-image.sh as the server user.`,
              ),
            ),
      ),
    );

  const healthy = (computerId: string) =>
    ComputerSocketProxy.request({
      socketPath: computerPaths(layout, computerId).socket,
      method: "GET",
      path: "/health",
      timeout: HEALTH_TIMEOUT,
    }).pipe(
      Effect.map((response) => response.status === 200),
      Effect.orElseSucceed(() => false),
    );

  const describe = (
    agentId: string,
    computerId: string,
    container: PodmanContainer | undefined,
  ): Effect.Effect<ComputerStatus> =>
    Effect.gen(function* () {
      const entry = entries.get(computerId);
      let state: ComputerStatus["state"] = "absent";
      if (container !== undefined) {
        if (container.State !== "running") state = "stopped";
        else if (yield* healthy(computerId)) state = "running";
        else {
          const now = yield* Clock.currentTimeMillis;
          const startedMs = (container.StartedAt ?? 0) * 1000;
          state = now - startedMs < Duration.toMillis(START_TIMEOUT) ? "starting" : "unhealthy";
        }
      }
      const title =
        agentId === SHARED_BROWSER_AGENT_ID
          ? SHARED_BROWSER_TITLE
          : yield* options.threadTitle?.(agentId) ?? Effect.succeed(undefined);
      return {
        agentId,
        computerId,
        ...(title === undefined ? {} : { title }),
        state,
        storage: yield* storageOf(computerId),
        lastActiveAt:
          entry?.lastActiveAt == null
            ? null
            : DateTime.formatIso(DateTime.makeUnsafe(entry.lastActiveAt)),
        humanInControl: entry?.controller != null,
        viewers: entry?.viewers ?? 0,
      };
    });

  const status = Effect.fn("ComputerService.status")(function* (agentId: string) {
    const computerId = yield* computerIdOrFail(agentId);
    return yield* describe(agentId, computerId, yield* findContainer(computerId));
  });

  const waitUntilHealthy = (computerId: string) =>
    healthy(computerId).pipe(
      Effect.repeat({ until: (ok) => ok, schedule: Schedule.spaced(Duration.millis(500)) }),
      Effect.timeoutOrElse({
        duration: START_TIMEOUT,
        orElse: () =>
          Effect.fail(
            fail(
              "start_failed",
              "The computer started but its desktop did not answer within a minute.",
            ),
          ),
      }),
    );

  /**
   * A computer left running by an earlier release keeps the limit it was created with. Raising it
   * in place saves a restart, which would drop the pages it has open. Tried once per computer:
   * podman forgets the change when the container restarts, and by then the label replaces it.
   */
  const raisedPidsLimit = new Set<string>();
  const raisePidsLimit = (agentId: string, computerId: string, container: PodmanContainer) =>
    Effect.gen(function* () {
      const wanted = pidsLimitFor(layout, agentId);
      if (createdPidsLimit(container.Labels) >= wanted || raisedPidsLimit.has(computerId)) return;
      raisedPidsLimit.add(computerId);
      const result = yield* podman.run([
        "update",
        `--pids-limit=${wanted}`,
        containerNameFor(computerId),
      ]);
      if (result.code === 0) {
        yield* Effect.logInfo("raised a running computer's pids limit", { computerId, wanted });
      } else {
        yield* Effect.logWarning("could not raise a running computer's pids limit", {
          computerId,
          wanted,
          error: result.stderr.trim().slice(0, 500),
        });
      }
    }).pipe(Effect.ignore);

  const start = Effect.fn("ComputerService.start")(function* (agentId: string) {
    yield* requireEnabled(agentId);
    const computerId = yield* computerIdOrFail(agentId);
    return yield* lockFor(computerId).withPermit(
      Effect.gen(function* () {
        const existing = yield* findContainer(computerId);
        if (existing?.State === "running") {
          yield* raisePidsLimit(agentId, computerId, existing);
          yield* waitUntilHealthy(computerId);
        } else {
          yield* admission.withPermit(
            Effect.gen(function* () {
              const containers = yield* listContainers;
              const running = containers.filter((container) => container.State === "running");
              const sharedName = containerNameFor(computerIdFor(SHARED_BROWSER_AGENT_ID));
              const sharedRunning = running.some((container) =>
                container.Names.includes(sharedName),
              );
              const reserve =
                agentId !== SHARED_BROWSER_AGENT_ID &&
                !sharedRunning &&
                (yield* options.sharedBrowserEnabled ?? Effect.succeed(false));
              if (running.length >= MAX_RUNNING - (reserve ? 1 : 0)) {
                return yield* fail(
                  "at_capacity",
                  `${MAX_RUNNING - (reserve ? 1 : 0)} computers are already running. Stop one, or wait for an idle one to stop.`,
                );
              }
              const prepared = yield* prepareFolders(computerId);
              const policyFile =
                agentId === SHARED_BROWSER_AGENT_ID
                  ? `${prepared.paths.root}/shared-browser-policy.json`
                  : undefined;
              if (policyFile !== undefined) {
                yield* fileSystem
                  .writeFileString(policyFile, SHARED_BROWSER_POLICY, { mode: 0o600 })
                  .pipe(
                    Effect.mapError(() =>
                      fail("start_failed", "Could not write the shared browser's policy file."),
                    ),
                  );
              }
              // A stopped computer on an older image or older resource limits is replaced; its
              // home is on the host and stays.
              const imageId = yield* currentImageId;
              // podman may print a short id in one place and the full one in another.
              const reuse =
                existing?.ImageID !== undefined &&
                existing.ImageID.length >= 12 &&
                (imageId.startsWith(existing.ImageID) || existing.ImageID.startsWith(imageId)) &&
                createdPidsLimit(existing.Labels) === pidsLimitFor(layout, agentId) &&
                createdMemory(existing.Labels) === memoryFor(layout, agentId) &&
                createdMemorySwap(existing.Labels) === memorySwapFor(layout, agentId);
              if (existing !== undefined && !reuse) {
                yield* podman.run(["rm", "--force", containerNameFor(computerId)]);
              }
              const result = yield* podman.run(
                reuse
                  ? ["start", containerNameFor(computerId)]
                  : podmanRunArgs(layout, {
                      agentId,
                      computerId,
                      ...(policyFile === undefined ? {} : { policyFile }),
                    }),
              );
              if (result.code !== 0) {
                return yield* fail(
                  "start_failed",
                  `podman could not start the computer: ${result.stderr.trim().slice(0, 500)}`,
                );
              }
            }),
          );
          yield* waitUntilHealthy(computerId);
        }
        yield* touch(agentId);
        return yield* describe(agentId, computerId, yield* findContainer(computerId));
      }),
    );
  });

  const stopContainer = (computerId: string) =>
    podman
      .run(["stop", "--time", "10", containerNameFor(computerId)])
      .pipe(
        Effect.flatMap((result) =>
          result.code === 0 || /no such container/iu.test(result.stderr)
            ? Effect.void
            : Effect.fail(
                fail("unreachable", `podman stop failed: ${result.stderr.trim().slice(0, 500)}`),
              ),
        ),
      );

  const stop = Effect.fn("ComputerService.stop")(function* (agentId: string) {
    const computerId = yield* computerIdOrFail(agentId);
    return yield* lockFor(computerId).withPermit(
      Effect.gen(function* () {
        yield* stopContainer(computerId);
        const entry = entries.get(computerId);
        if (entry !== undefined) {
          entry.controller = null;
          entry.left = null;
        }
        return yield* describe(agentId, computerId, yield* findContainer(computerId));
      }),
    );
  });

  const list = Effect.gen(function* () {
    const enabled =
      (yield* options.isEnabled) || (yield* options.sharedBrowserEnabled ?? Effect.succeed(false));
    const containers = yield* listContainers.pipe(
      Effect.map((value) => ({ ok: true as const, value })),
      Effect.catchTag("ComputerError", (error) =>
        error.reason === "setup_needed"
          ? Effect.succeed({ ok: false as const, message: error.message })
          : Effect.fail(error),
      ),
    );
    if (!containers.ok) {
      return { enabled, setupNeeded: containers.message, maxRunning: MAX_RUNNING, computers: [] };
    }
    const known = new Map<string, { agentId: string; container: PodmanContainer | undefined }>();
    for (const container of containers.value) {
      const agentId = container.Labels?.[AGENT_LABEL];
      if (agentId !== undefined) known.set(computerIdFor(agentId), { agentId, container });
    }
    for (const [computerId, entry] of entries) {
      if (!known.has(computerId))
        known.set(computerId, { agentId: entry.agentId, container: undefined });
    }
    const computers = yield* Effect.forEach(
      [...known],
      ([computerId, item]) => describe(item.agentId, computerId, item.container),
      { concurrency: 4 },
    );
    // Running computers stay listed so they can still be watched and stopped.
    const setupNeeded = yield* resolveStorageRoot.pipe(
      Effect.match({ onFailure: (error) => error.message, onSuccess: () => null }),
    );
    return { enabled, setupNeeded, maxRunning: MAX_RUNNING, computers };
  });

  const command = Effect.fn("ComputerService.command")(function* (input: ComputerCommand) {
    if (input._tag === "start") yield* start(input.agentId);
    if (input._tag === "stop") yield* stop(input.agentId);
    return yield* list;
  });

  const socketFor = Effect.fn("ComputerService.socketFor")(function* (agentId: string) {
    const status = yield* start(agentId);
    return computerPaths(layout, status.computerId).socket;
  });

  const openStream = (agentId: string, kind: ComputerSocketProxy.ComputerStreamKind) =>
    Effect.gen(function* () {
      yield* requireEnabled(agentId);
      const computerId = yield* computerIdOrFail(agentId);
      const container = yield* findContainer(computerId);
      if (container?.State !== "running") {
        return yield* fail("not_running", "The computer is not running. Start it first.");
      }
      const socket = yield* ComputerSocketProxy.openStream({
        socketPath: computerPaths(layout, computerId).socket,
        kind,
        timeout: STREAM_OPEN_TIMEOUT,
      });
      if (kind === ComputerSocketProxy.RFB_UPGRADE) {
        const entry = entryFor(agentId);
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            entry.viewers += 1;
          }),
          // Watching counts as use: the idle clock restarts when the last viewer leaves.
          () =>
            touch(agentId).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  entry.viewers = Math.max(0, entry.viewers - 1);
                }),
              ),
            ),
        );
      }
      yield* touch(agentId);
      return socket;
    });

  const act = Effect.fn("ComputerService.act")(function* (agentId: string, action: ComputerAction) {
    if (!agentMayAct(agentId)) {
      return {
        _tag: "refused",
        reason: "human_in_control",
        message: HUMAN_IN_CONTROL_MESSAGE,
      } as const;
    }
    const socketPath = yield* socketFor(agentId);
    const response = yield* ComputerSocketProxy.request({
      socketPath,
      method: "POST",
      path: "/actions",
      body: encodeAction(action),
      timeout: ACTION_TIMEOUT,
    });
    yield* touch(agentId);
    const decoded = decodeActionResult(response.body.toString("utf8"));
    if (decoded._tag === "None") {
      return yield* fail(
        "unreachable",
        `The computer answered the action with ${response.status}.`,
      );
    }
    return decoded.value;
  });

  const filePath = (path: string) => `/files?path=${encodeURIComponent(path)}`;

  const putFile = Effect.fn("ComputerService.putFile")(function* (
    agentId: string,
    path: string,
    bytes: Uint8Array,
  ) {
    const socketPath = yield* socketFor(agentId);
    const response = yield* ComputerSocketProxy.request({
      socketPath,
      method: "PUT",
      path: filePath(path),
      body: Buffer.from(bytes),
      timeout: FILE_TIMEOUT,
    });
    yield* touch(agentId);
    if (response.status !== 200) {
      return yield* fail(
        "invalid_request",
        "The path must be a file inside the computer's home, at most 100 MB.",
      );
    }
  });

  const getFile = Effect.fn("ComputerService.getFile")(function* (agentId: string, path: string) {
    const socketPath = yield* socketFor(agentId);
    const response = yield* ComputerSocketProxy.request({
      socketPath,
      method: "GET",
      path: filePath(path),
      timeout: FILE_TIMEOUT,
    });
    yield* touch(agentId);
    if (response.status !== 200) {
      return yield* fail("invalid_request", `No file at ${path} in the computer's home.`);
    }
    return new Uint8Array(response.body);
  });

  const takeControl = (agentId: string, viewerId: string) =>
    Effect.sync(() => {
      const entry = entryFor(agentId);
      entry.controller = viewerId;
      entry.left = null;
    });

  const releaseControl = (agentId: string, viewerId: string) =>
    Effect.map(Clock.currentTimeMillis, (at) => {
      const entry = entries.get(computerIdFor(agentId));
      if (entry?.controller !== viewerId) return;
      entry.controller = null;
      entry.left = { viewerId, at };
    });

  const hasControl = (agentId: string, viewerId: string) =>
    entries.get(computerIdFor(agentId))?.controller === viewerId;

  const resumeControl = (agentId: string, viewerId: string) => {
    const entry = entryFor(agentId);
    entry.controller ??= viewerId;
    return entry.controller === viewerId;
  };

  const returnControl = (agentId: string, viewerId: string) =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      const entry = entries.get(computerIdFor(agentId));
      if (entry === undefined) return false;
      // A dropped connection can look open here for a while, and then it still holds control.
      const recent = entry.left !== null && now - entry.left.at <= CONTROL_RETURN_WITHIN_MS;
      const holder = entry.controller ?? (recent ? entry.left?.viewerId : undefined);
      if (holder === undefined || viewOf(holder) !== viewOf(viewerId)) return false;
      entry.controller = viewerId;
      entry.left = null;
      return true;
    });

  const agentMayAct = (agentId: string) => {
    const entry = entries.get(computerIdFor(agentId));
    if (entry === undefined) return true;
    if (entry.controller !== null) return false;
    entry.left = null;
    return true;
  };

  const humanInControl = (agentId: string) =>
    entries.get(computerIdFor(agentId))?.controller != null;

  /** Stops computers nobody has used, watched or held for the idle period. */
  const reapIdle = Effect.gen(function* () {
    const held = yield* options.signInHolds ?? Effect.succeed(new Set<string>());
    if (entries.size === 0 && held.size === 0) return;
    const now = yield* Clock.currentTimeMillis;
    // Turning the shared browser off closes it, so its saved sign-ins are not left loaded.
    const sharedOff = !(yield* options.sharedBrowserEnabled ?? Effect.succeed(false));
    const idleMs = Duration.toMillis(IDLE_STOP_AFTER);
    const containers = yield* listContainers;
    for (const container of containers) {
      if (container.State !== "running") continue;
      const agentId = container.Labels?.[AGENT_LABEL];
      if (agentId === undefined) continue;
      if (agentId === SHARED_BROWSER_AGENT_ID && sharedOff) {
        yield* Effect.logInfo("shared browser switched off; stopping");
        yield* stop(agentId).pipe(Effect.ignore);
        continue;
      }
      const entry = entryFor(agentId);
      // A computer found running after a server restart gets a full idle period from now.
      if (entry.lastActiveAt === null) entry.lastActiveAt = now;
      // The idle period restarts when the card is answered, so the agent can carry on.
      if (held.has(agentId)) entry.lastActiveAt = now;
      if (entry.viewers > 0 || entry.controller !== null) continue;
      if (now - entry.lastActiveAt < idleMs) continue;
      yield* Effect.logInfo("computer idle; stopping", { computerId: computerIdFor(agentId) });
      yield* stop(agentId).pipe(Effect.ignore);
    }
    // The owner may open a waiting card at any moment, including from an app too old to start it.
    const running = new Set(
      containers.flatMap((container) =>
        container.State === "running" ? [container.Labels?.[AGENT_LABEL]] : [],
      ),
    );
    for (const agentId of held) {
      if (running.has(agentId) || (agentId === SHARED_BROWSER_AGENT_ID && sharedOff)) continue;
      yield* Effect.logInfo("computer has a waiting sign-in; starting", {
        computerId: computerIdFor(agentId),
      });
      yield* start(agentId).pipe(Effect.ignore);
    }
  });

  /** What the server is using now, by computer id, for `staleContainers`. */
  const usage = Effect.gen(function* () {
    const held = yield* options.signInHolds ?? Effect.succeed(new Set<string>());
    const busy = new Set<string>();
    for (const agentId of held) {
      const computerId = Option.liftThrowable(computerIdFor)(agentId);
      if (Option.isSome(computerId)) busy.add(computerId.value);
    }
    const lastUsedAt = new Map<string, number>();
    for (const [computerId, entry] of entries) {
      if (entry.viewers > 0 || entry.controller !== null) busy.add(computerId);
      if (entry.lastActiveAt !== null) lastUsedAt.set(computerId, entry.lastActiveAt);
    }
    return { now: yield* Clock.currentTimeMillis, busy, lastUsedAt };
  });

  const removeIfStale = (computerId: string) =>
    lockFor(computerId).withPermit(
      Effect.gen(function* () {
        // A start or stop may have finished while this waited for the lock: decide again on
        // podman's state now, so a computer that came back up is never removed.
        const container = yield* findContainer(computerId);
        if (container === undefined) return;
        const [stale] = staleContainers([container], yield* usage);
        if (stale === undefined) return;
        const result = yield* podman.run(["rm", "--force", stale.name]);
        if (result.code !== 0 && !/no such container/iu.test(result.stderr)) {
          return yield* Effect.logWarning("could not remove a stale computer container", {
            container: stale.name,
            state: stale.state,
            error: result.stderr.trim().slice(0, 500),
          });
        }
        yield* Effect.logInfo("removed a stale computer container", {
          container: stale.name,
          state: stale.state,
          age: Duration.format(Duration.minutes(Math.round(stale.ageMs / 60_000))),
        });
      }),
    );

  const removeStale = Effect.gen(function* () {
    const candidates = staleContainers(yield* listContainers, yield* usage);
    for (const candidate of candidates) {
      yield* removeIfStale(candidate.computerId).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("could not remove a stale computer container", {
            container: candidate.name,
            cause,
          }),
        ),
      );
    }
  });

  const runningSocketFor = Effect.fn("ComputerService.runningSocketFor")(function* (
    agentId: string,
  ) {
    yield* requireEnabled(agentId);
    const computerId = yield* computerIdOrFail(agentId);
    const container = yield* findContainer(computerId);
    if (container?.State !== "running") {
      return yield* fail("not_running", "The computer is not running. Start it first.");
    }
    return computerPaths(layout, computerId).socket;
  });

  const readClipboard = Effect.fn("ComputerService.readClipboard")(function* (
    agentId: string,
    clipboardOptions?: { readonly knownHash?: string },
  ) {
    const socketPath = yield* runningSocketFor(agentId);
    const knownHash = clipboardOptions?.knownHash?.trim();
    const requestPath =
      knownHash && knownHash.length > 0
        ? `/clipboard?knownHash=${encodeURIComponent(knownHash)}`
        : "/clipboard";
    const response = yield* ComputerSocketProxy.request({
      socketPath,
      method: "GET",
      path: requestPath,
      timeout: CLIPBOARD_TIMEOUT,
    });
    yield* touch(agentId);
    if (response.status === 304) {
      return null;
    }
    if (response.status === 404 || response.status === 501) {
      return yield* fail("unreachable", "This computer image does not support clipboard sync yet.");
    }
    if (response.status !== 200) {
      return yield* fail(
        "unreachable",
        `The computer answered the clipboard read with ${response.status}.`,
      );
    }
    const decoded = decodeClipboardContent(response.body.toString("utf8"));
    if (Option.isNone(decoded)) {
      return yield* fail("unreachable", "The computer returned an unreadable clipboard payload.");
    }
    return decoded.value;
  });

  const writeClipboard = Effect.fn("ComputerService.writeClipboard")(function* (
    agentId: string,
    input: ComputerClipboardWriteInput,
  ) {
    const socketPath = yield* runningSocketFor(agentId);
    const response = yield* ComputerSocketProxy.request({
      socketPath,
      method: "POST",
      path: "/clipboard",
      body: encodeClipboardWriteInput(input),
      timeout: CLIPBOARD_TIMEOUT,
    });
    yield* touch(agentId);
    if (response.status === 400 || response.status === 413) {
      return yield* fail(
        "invalid_request",
        response.status === 413
          ? "The clipboard item is too large to paste."
          : "That clipboard item could not be pasted.",
      );
    }
    if (response.status === 404 || response.status === 501) {
      return yield* fail("unreachable", "This computer image does not support clipboard sync yet.");
    }
    if (response.status !== 200) {
      return yield* fail(
        "unreachable",
        `The computer answered the clipboard write with ${response.status}.`,
      );
    }
    const decoded = decodeClipboardWriteResult(response.body.toString("utf8"));
    if (Option.isNone(decoded)) {
      return yield* fail("unreachable", "The computer returned an unreadable clipboard response.");
    }
    return decoded.value;
  });

  // Adopt computers left running by an earlier server process, so the idle timer covers them.
  yield* listContainers.pipe(
    Effect.map((containers) => {
      for (const container of containers) {
        const agentId = container.Labels?.[AGENT_LABEL];
        if (agentId !== undefined && container.State === "running") entryFor(agentId);
      }
    }),
    Effect.ignore,
  );
  yield* reapIdle.pipe(
    Effect.catchCause((cause) => Effect.logWarning("computer idle check failed", { cause })),
    Effect.repeat(Schedule.spaced(REAP_EVERY)),
    Effect.forkScoped,
  );
  yield* removeStale.pipe(
    // A host without podman has no containers to clean up, so it stays quiet.
    Effect.catchTag("ComputerError", (error) =>
      error.reason === "setup_needed"
        ? Effect.void
        : Effect.logWarning("computer cleanup failed", { error: error.message }),
    ),
    Effect.catchCause((cause) => Effect.logWarning("computer cleanup failed", { cause })),
    Effect.repeat(Schedule.spaced(CLEANUP_EVERY)),
    Effect.delay(FIRST_CLEANUP_AFTER),
    Effect.forkScoped,
  );

  return ComputerService.of({
    list,
    command,
    status,
    start,
    stop,
    socketFor,
    openStream,
    takeControl,
    releaseControl,
    hasControl,
    resumeControl,
    returnControl,
    humanInControl,
    agentMayAct,
    act,
    putFile,
    getFile,
    readClipboard,
    writeClipboard,
    checkIdle: reapIdle,
    removeStale,
  });
});

export const layer = (options: Omit<ComputerServiceOptions, "layout" | "uid">) =>
  Layer.effect(
    ComputerService,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return yield* make({
        ...options,
        uid: process.getuid?.() ?? -1,
        layout: {
          storageRoot:
            process.env.T3CODE_COMPUTERS_STORAGE_ROOT ?? `${config.baseDir}/computer-storage`,
          runRoot: `${config.baseDir}/computers`,
          image: process.env.T3CODE_COMPUTER_IMAGE ?? "localhost/codewrench-agent-computer:latest",
          cpus: 2,
          // Explicit memorySwap (+1 GiB over memory) overrides Podman's default 2x swap budget
          // so browser containers cannot bleed gigabytes into host swap under load. The shared
          // browser holds every thread's tabs and gets 6 GiB RAM (7 GiB RAM+swap) to avoid OOM kills.
          memory: "4g",
          memorySwap: "5g",
          sharedBrowserMemory: "6g",
          sharedBrowserMemorySwap: "7g",
          // One agent with a few tabs fits in 1024. The shared browser holds every thread's
          // tabs: on 2026-11-11 it reached 972 of 1024 with 22 tabs, Chromium could no longer
          // start a thread, and every preview call timed out.
          pidsLimit: 1024,
          sharedBrowserPidsLimit: 4096,
        },
      });
    }),
  );
