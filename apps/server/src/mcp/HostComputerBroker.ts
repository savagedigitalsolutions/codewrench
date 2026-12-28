import {
  HOST_TYPED_MS_PER_CHARACTER,
  canAskFirst,
  HOST_COMPUTER_ASK_FIRST_CAPABILITY,
  HOST_COMPUTER_HANDS_CAPABILITY,
  HOST_COMPUTER_REQUEST_ID_PREFIX,
  isHostHandsAction,
  isStartedByOwner,
  HostComputerReply,
  type HostComputerAction,
  type HostComputerDescriptor,
  type HostComputerDevice,
  type HostComputerOs,
  type HostComputerRequester,
  type HostComputerResult,
  type HostControlAuditEntry,
  type PreviewAutomationHost,
  type PreviewAutomationHostFocus,
  type PreviewAutomationResponse,
  type HostComputerStreamEvent,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerSettingsService } from "../serverSettings.ts";
import { HostComputerReceipts } from "./HostComputerReceipts.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";

/**
 * Routes `host_computer` actions to the owner's own Mac or Windows PC. A desktop app that can be
 * driven says so on its preview automation connection (`hostComputer`), so this broker shares
 * that stream instead of adding a channel of its own. The desktop app is the authority on the
 * session: it asks the owner, holds one agent at a time and refuses what the block list forbids.
 * The broker only finds the computer, keeps each kind switched off until the owner turns it on,
 * and stores the audit lines the desktop app sends back.
 */
export interface HostComputerInvokeInput {
  readonly scope: Pick<McpInvocationContext.McpInvocationScope, "environmentId" | "threadId">;
  readonly device?: string;
  readonly operationId?: string;
  readonly requester: HostComputerRequester;
  /** When the owner last wrote to the calling run (ISO, server time), if it is their own run. */
  readonly ownerMessageAt?: string;
  readonly action: HostComputerAction;
  /** The owner has to say yes on that computer first. An app that cannot ask gets nothing. */
  readonly askFirst?: true;
  /** Only with `end_session`: the owner said stop, rather than the agent being finished. */
  readonly ownerStop?: true;
  /** Only with `list_apps` of a spoken command: which window is in front as well. */
  readonly frontWindow?: true;
}

export class HostComputerBroker extends Context.Service<
  HostComputerBroker,
  {
    /** The host's share of its preview automation stream; empty for hosts that cannot be driven. */
    readonly connect: (
      host: PreviewAutomationHost,
    ) => Effect.Effect<Stream.Stream<HostComputerStreamEvent>>;
    readonly respond: (response: PreviewAutomationResponse) => Effect.Effect<void>;
    /** Audit lines that came with a host's focus report (the owner pressed Esc, and so on). */
    readonly recordAudit: (focus: PreviewAutomationHostFocus) => Effect.Effect<void>;
    readonly listDevices: (
      environmentId: PreviewAutomationHost["environmentId"],
    ) => Effect.Effect<ReadonlyArray<HostComputerDevice>>;
    /** Every failure comes back as a refusal the agent can read. */
    readonly invoke: (input: HostComputerInvokeInput) => Effect.Effect<HostComputerResult>;
  }
>()("t3/mcp/HostComputerBroker") {}

export const isHostComputerRequestId = (requestId: string): boolean =>
  requestId.startsWith(HOST_COMPUTER_REQUEST_ID_PREFIX);

interface HostConnection {
  readonly clientId: string;
  readonly connectionId: string;
  readonly environmentId: PreviewAutomationHost["environmentId"];
  readonly descriptor: HostComputerDescriptor;
  readonly queue: Queue.Queue<HostComputerStreamEvent, Cause.Done>;
  /** Registration order: when one computer has two live connections, the newest wins. */
  readonly order: number;
}

interface PendingRequest {
  readonly clientId: string;
  readonly connectionId: string;
  readonly deferred: Deferred.Deferred<HostComputerReply>;
}

interface BrokerState {
  readonly hosts: ReadonlyMap<string, HostConnection>;
  readonly pending: ReadonlyMap<string, PendingRequest>;
  readonly sequence: number;
}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeReply = Schema.decodeUnknownOption(HostComputerReply);
const decodeReplyAudit = Schema.decodeUnknownOption(
  Schema.Struct({ audit: HostComputerReply.fields.audit }),
);

const DEFAULT_TIMEOUT_MS = 30_000;
/** The owner reads the request in a dialog first. */
const APPROVAL_TIMEOUT_MS = 180_000;

const refused = (
  reason: Extract<HostComputerResult, { _tag: "refused" }>["reason"],
  message: string,
): HostComputerResult => ({ _tag: "refused", reason, message });

/** For a request that never left this server, so whoever asked may safely try again. */
const notSent = (message: string): HostComputerResult => ({
  _tag: "refused",
  reason: "not_available",
  message,
  nothingDone: true,
});

/** Time for `action` on a computer. One that works by name can also stop to ask about a click or key. */
const timeoutFor = (action: HostComputerAction, hands: boolean, askFirst: boolean): number => {
  const unlessAsked = askFirst ? APPROVAL_TIMEOUT_MS : DEFAULT_TIMEOUT_MS;
  switch (action._tag) {
    case "start_session":
    // These may stop to ask the owner first: a Send or Delete button, a new app, a file.
    case "press_element":
    case "choose_menu":
    case "launch_app":
    case "open_target":
    case "move_file":
    case "trash_file":
      return APPROVAL_TIMEOUT_MS;
    // On a page where messages or posts are written, these can send one, so the owner is asked first.
    case "left_click":
    case "right_click":
    case "middle_click":
    case "double_click":
    case "triple_click":
    case "left_click_drag":
    case "left_mouse_down":
    case "left_mouse_up":
    case "key":
    case "type":
      return hands ? APPROVAL_TIMEOUT_MS : unlessAsked;
    case "set_element_text":
      // An app that does not take text directly gets it as ordinary typing.
      return unlessAsked + action.text.length * HOST_TYPED_MS_PER_CHARACTER;
    case "hold_key":
      return (hands ? APPROVAL_TIMEOUT_MS : unlessAsked) + Math.ceil(action.seconds * 1000);
    case "wait":
      return DEFAULT_TIMEOUT_MS + Math.ceil(action.seconds * 1000);
    default:
      return unlessAsked;
  }
};

const canAsk = (host: HostConnection) =>
  host.descriptor.capabilities?.includes(HOST_COMPUTER_ASK_FIRST_CAPABILITY) ?? false;

const END_REASONS: Readonly<Record<string, string>> = {
  escape: "you pressed Esc",
  kill_switch: "you used the stop shortcut, so control is blocked for an hour",
  expired: "its time ran out",
  stopped: "you stopped it",
  agent: "the agent finished",
  quit: "the app quit",
  helper_stopped: "the control helper stopped",
  screen_locked: "the screen locked or the computer slept",
  window_closed: "the last CodeWrench window closed",
  trust_off: "this computer is no longer trusted for this server",
};

/** What the owner reads in the activity feed, for the lines that matter. */
const describeSession = (
  entry: HostControlAuditEntry,
  deviceName: string,
): { readonly kind: string; readonly summary: string } | undefined => {
  switch (entry.kind) {
    case "session_approved":
      return {
        kind: "host.session_started",
        summary: `An agent is controlling ${deviceName} (${entry.detail ?? "approved"}).`,
      };
    case "session_denied":
      return {
        kind: "host.session_denied",
        summary: `You declined an agent's request to control ${deviceName}.`,
      };
    case "session_paused":
      return {
        kind: "host.session_paused",
        summary: `Control of ${deviceName} paused (${entry.detail === "owner" ? "you paused it" : "you used the computer; it continues when you stop"}).`,
      };
    case "session_resumed":
      return { kind: "host.session_resumed", summary: `Control of ${deviceName} resumed.` };
    case "session_ended":
      return {
        kind: "host.session_ended",
        summary: `Control of ${deviceName} ended: ${END_REASONS[entry.detail ?? ""] ?? entry.detail ?? "ended"}.`,
      };
    default:
      return undefined;
  }
};

/** One computer as one server knows it. */
const computerKey = (host: HostConnection) =>
  encodeJson([host.environmentId, host.descriptor.deviceId]);

const OS_LABELS: Readonly<Record<HostComputerOs, string>> = { mac: "Mac", windows: "Windows PC" };

/** One entry per computer: the newest live connection for each device id. */
const devicesIn = (
  hosts: ReadonlyMap<string, HostConnection>,
  environmentId: PreviewAutomationHost["environmentId"],
): ReadonlyArray<HostConnection> => {
  const byDevice = new Map<string, HostConnection>();
  for (const host of hosts.values()) {
    if (host.environmentId !== environmentId) continue;
    const current = byDevice.get(host.descriptor.deviceId);
    if (!current || current.order < host.order) byDevice.set(host.descriptor.deviceId, host);
  }
  return [...byDevice.values()];
};

type DeviceChoice =
  | { readonly kind: "found"; readonly host: HostConnection }
  | { readonly kind: "refused"; readonly result: HostComputerResult };

/** Finds the computer an agent named: a device id, its name, "mac" or "windows", or the only one. */
const chooseDevice = (
  devices: ReadonlyArray<HostConnection>,
  device: string | undefined,
): DeviceChoice => {
  const list = () =>
    devices
      .map(
        (host) =>
          `${host.descriptor.deviceName} (${host.descriptor.os}, ${host.descriptor.deviceId})`,
      )
      .join("; ");
  if (devices.length === 0) {
    return {
      kind: "refused",
      result: notSent(
        "None of the owner's computers is connected. The CodeWrench desktop app must be open on the Mac or PC, connected to this server.",
      ),
    };
  }
  const wanted = device?.trim().toLowerCase();
  const matches =
    wanted === undefined || wanted === ""
      ? devices
      : devices.filter((host) => {
          const os = wanted === "pc" || wanted === "win" ? "windows" : wanted;
          return (
            host.descriptor.deviceId.toLowerCase() === wanted ||
            host.descriptor.deviceName.toLowerCase() === wanted ||
            host.descriptor.os === os
          );
        });
  const [only, ...rest] = matches;
  if (only !== undefined && rest.length === 0) return { kind: "found", host: only };
  if (only === undefined) {
    return {
      kind: "refused",
      result: notSent(
        `No connected computer matches "${device}". Use list_devices to refresh the target. Connected: ${list()}.`,
      ),
    };
  }
  return {
    kind: "refused",
    result: refused(
      "invalid_action",
      `Several computers are connected; pass device. Connected: ${list()}.`,
    ),
  };
};

export const make = Effect.gen(function* HostComputerBrokerMake() {
  const crypto = yield* Crypto.Crypto;
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* ServerSettingsService;
  const state = yield* SynchronizedRef.make<BrokerState>({
    hosts: new Map(),
    pending: new Map(),
    sequence: 0,
  });

  const enabled = (os: HostComputerOs) =>
    settings.getSettings.pipe(
      Effect.map((current) =>
        os === "mac" ? current.director2.hostControlMac : current.director2.hostControlWindows,
      ),
      // Unreadable settings keep control off.
      Effect.orElseSucceed(() => false),
    );

  const receipts = new HostComputerReceipts(yield* crypto.randomUUIDv4.pipe(Effect.orDie));

  /** Session lines also go to the Director's timeline, which the app's activity feed reads. */
  const announce = Effect.fn("HostComputerBroker.announce")(function* (
    host: HostConnection,
    entry: HostControlAuditEntry,
  ) {
    const described = describeSession(entry, host.descriptor.deviceName);
    if (!described) return;
    yield* sql`INSERT INTO director_events ${sql.insert({
      at: entry.at,
      kind: described.kind,
      actor: "system",
      summary: described.summary.slice(0, 2_000),
      detail_json: encodeJson({
        deviceId: host.descriptor.deviceId,
        sessionId: entry.sessionId ?? null,
        threadId: entry.threadId ?? null,
      }),
    })}`;
  });

  const writeAudit = Effect.fn("HostComputerBroker.writeAudit")(
    function* (host: HostConnection, entries: ReadonlyArray<HostControlAuditEntry>) {
      if (entries.length === 0) return;
      const receivedAt = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
      for (const entry of entries) {
        // The desktop app names the line; the server names the computer it came from.
        const stored = yield* sql<{
          readonly id: string;
        }>`INSERT INTO host_control_events ${sql.insert({
          id: entry.id,
          occurred_at: entry.at,
          received_at: receivedAt,
          environment_id: host.environmentId,
          device_id: host.descriptor.deviceId,
          device_name: host.descriptor.deviceName,
          device_os: host.descriptor.os,
          kind: entry.kind,
          session_id: entry.sessionId ?? null,
          thread_id: entry.threadId ?? null,
          action: entry.action ?? null,
          x: entry.x ?? null,
          y: entry.y ?? null,
          app: entry.app ?? null,
          screenshot_sha256: entry.screenshotSha256 ?? null,
          detail: entry.detail ?? null,
        })} ON CONFLICT(id) DO NOTHING RETURNING id`;
        // A line sent twice is stored once and announced once. The feed is optional:
        // a failure never loses the audit line.
        if (stored.length > 0) {
          if (entry.sessionId !== undefined) {
            const now = yield* Clock.currentTimeMillis;
            if (entry.kind === "session_approved") {
              receipts.sessionStarted(computerKey(host), entry.sessionId, now);
            } else if (entry.kind === "session_ended") {
              receipts.sessionEnded(computerKey(host), entry.sessionId, now);
            }
          }
          yield* announce(host, entry).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("host control activity was not announced", { cause }),
            ),
          );
        }
      }
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("host control audit lines were not stored", { cause }),
    ),
  );

  const failPending = (pending: ReadonlyArray<PendingRequest>, message: string) =>
    Effect.forEach(
      pending,
      ({ deferred }) =>
        Deferred.succeed(deferred, {
          result: refused(
            "not_available",
            message +
              " The outcome is unknown. Check session_status and take a fresh screenshot before acting.",
          ),
          audit: [],
        }),
      { discard: true },
    );

  const removeConnection = (current: BrokerState, connection: HostConnection) => {
    const hosts = new Map(current.hosts);
    hosts.delete(connection.clientId);
    const pending = new Map(current.pending);
    const dropped: PendingRequest[] = [];
    for (const [requestId, entry] of pending) {
      if (entry.connectionId !== connection.connectionId) continue;
      pending.delete(requestId);
      dropped.push(entry);
    }
    return [dropped, { ...current, hosts, pending }] as const;
  };

  const disconnect = Effect.fn("HostComputerBroker.disconnect")(function* (
    connection: HostConnection,
  ) {
    const dropped = yield* SynchronizedRef.modify(state, (current) =>
      current.hosts.get(connection.clientId) === connection
        ? removeConnection(current, connection)
        : ([[] as PendingRequest[], current] as const),
    );
    yield* Queue.shutdown(connection.queue);
    yield* failPending(dropped, "The computer disconnected before it answered.");
  });

  const connect: HostComputerBroker["Service"]["connect"] = (host) => {
    const descriptor = host.hostComputer;
    if (!descriptor) return Effect.succeed(Stream.empty);
    return Effect.succeed(
      Stream.unwrap(
        Effect.acquireRelease(
          Effect.gen(function* () {
            const queue = yield* Queue.unbounded<HostComputerStreamEvent, Cause.Done>();
            const connectionId = yield* crypto.randomUUIDv4.pipe(Effect.orDie);
            const registered = yield* SynchronizedRef.modify(state, (current) => {
              const connection: HostConnection = {
                clientId: host.clientId,
                connectionId,
                environmentId: host.environmentId,
                descriptor,
                queue,
                order: current.sequence,
              };
              const previous = current.hosts.get(host.clientId);
              const [dropped, remaining] = previous
                ? removeConnection(current, previous)
                : ([[], current] as const);
              const hosts = new Map(remaining.hosts).set(host.clientId, connection);
              return [
                { connection, previous, dropped },
                { ...remaining, hosts, sequence: current.sequence + 1 },
              ] as const;
            });
            if (registered.previous) yield* Queue.shutdown(registered.previous.queue);
            yield* failPending(registered.dropped, "The computer reconnected before it answered.");
            return registered.connection;
          }),
          disconnect,
        ).pipe(Effect.map((connection) => Stream.fromQueue(connection.queue))),
      ),
    );
  };

  const respond: HostComputerBroker["Service"]["respond"] = Effect.fn("HostComputerBroker.respond")(
    function* (response) {
      const entry = yield* SynchronizedRef.modify(state, (current) => {
        const found = current.pending.get(response.requestId);
        if (
          !found ||
          found.clientId !== response.clientId ||
          found.connectionId !== response.connectionId
        ) {
          return [undefined, current] as const;
        }
        const pending = new Map(current.pending);
        pending.delete(response.requestId);
        return [found, { ...current, pending }] as const;
      });
      if (!entry) return;
      if (!response.ok) {
        yield* Deferred.succeed(entry.deferred, {
          result: refused(
            "not_available",
            response.error?.message.slice(0, 2_000) || "The computer could not do that.",
          ),
          audit: [],
        });
        return;
      }
      const reply = decodeReply(response.result);
      yield* Deferred.succeed(
        entry.deferred,
        Option.getOrElse(reply, () => ({
          result: refused(
            "not_available",
            "The computer's answer was unreadable; its CodeWrench app may need an update.",
          ),
          // The action may have run, so what the computer recorded about it is still kept.
          audit: Option.match(decodeReplyAudit(response.result), {
            onNone: () => [],
            onSome: ({ audit }) => audit,
          }),
        })),
      );
    },
  );

  /**
   * When the owner last stopped control: of `host` in any thread, or of any computer in this one.
   * A session with no recorded end counts too, as its last line may be a Stop that is still on its
   * way here, unless it can be seen to run on another connected computer. The thread's own open
   * session on `host` is `own` instead: it may simply still be running.
   */
  const lastOwnerStop = Effect.fn("HostComputerBroker.lastOwnerStop")(function* (
    host: HostConnection,
    threadId: HostComputerRequester["threadId"],
  ) {
    const { deviceId } = host.descriptor;
    const connected = devicesIn((yield* SynchronizedRef.get(state)).hosts, host.environmentId);
    const rows = yield* sql<{ readonly own: number; readonly at: string }>`SELECT
        line.kind = 'session_approved' AND line.device_id = ${deviceId}
          AND line.thread_id IS ${threadId} AS own,
        MAX(line.received_at) AS at
      FROM host_control_events AS line
      WHERE (line.device_id = ${deviceId} OR line.thread_id = ${threadId})
        AND line.environment_id = ${host.environmentId}
        AND (
          (line.kind = 'session_ended' AND line.detail IN ('escape', 'stopped', 'kill_switch'))
          OR (line.kind = 'session_approved'
            AND (line.device_id = ${deviceId} OR line.device_id NOT IN ${sql.in(
              connected.map(({ descriptor }) => descriptor.deviceId),
            )})
            AND NOT EXISTS (
              SELECT 1 FROM host_control_events AS ending
              WHERE ending.device_id = line.device_id
                AND ending.kind = 'session_ended'
                AND ending.session_id = line.session_id
            ))
        )
      GROUP BY own`;
    return {
      stop: rows.find((row) => !row.own)?.at,
      own: rows.find((row) => row.own)?.at,
    };
  });

  /**
   * A Stop outlasts the run it stopped: until the owner writes to a thread again, its request for
   * a session counts as automation, so saved trust cannot bring control straight back. When only
   * the thread's own open session is in the way, the time is left out: the computer then says that
   * session is still open, or asks if it is not.
   */
  const originFor = Effect.fn("HostComputerBroker.originFor")(function* (
    input: HostComputerInvokeInput,
    host: HostConnection,
  ) {
    if (!isStartedByOwner(input.requester)) return input.requester;
    const automation: HostComputerRequester = { ...input.requester, startedBy: "automation" };
    const writtenAt = input.ownerMessageAt;
    if (writtenAt === undefined) return automation;
    const last = yield* lastOwnerStop(host, input.scope.threadId).pipe(Effect.option);
    if (Option.isNone(last)) return automation;
    const { stop, own } = last.value;
    if (stop !== undefined && writtenAt <= stop) return automation;
    if (own !== undefined && writtenAt <= own) return input.requester;
    return { ...input.requester, ownerMessageAt: writtenAt };
  });

  /** Who asks, as the desktop app hears it, with this server's time as the request leaves. */
  const requesterFor = Effect.fn("HostComputerBroker.requesterFor")(function* (
    input: HostComputerInvokeInput,
    host: HostConnection,
  ) {
    const requester =
      input.action._tag === "start_session" ? yield* originFor(input, host) : input.requester;
    return { ...requester, sentAt: DateTime.formatIso(yield* DateTime.now) };
  });

  const recordAudit: HostComputerBroker["Service"]["recordAudit"] = Effect.fn(
    "HostComputerBroker.recordAudit",
  )(function* (focus) {
    const entries = focus.hostComputerAudit;
    if (!entries || entries.length === 0) return;
    const current = yield* SynchronizedRef.get(state);
    const host = current.hosts.get(focus.clientId);
    // Only a live host's own lines, under the computer it registered as.
    if (!host || host.environmentId !== focus.environmentId) return;
    yield* writeAudit(host, entries);
  });

  const listDevices: HostComputerBroker["Service"]["listDevices"] = Effect.fn(
    "HostComputerBroker.listDevices",
  )(function* (environmentId) {
    const current = yield* SynchronizedRef.get(state);
    return yield* Effect.forEach(devicesIn(current.hosts, environmentId), (host) =>
      enabled(host.descriptor.os).pipe(
        Effect.map((on): HostComputerDevice => ({
          deviceId: host.descriptor.deviceId,
          deviceName: host.descriptor.deviceName,
          os: host.descriptor.os,
          enabled: on,
        })),
      ),
    );
  });

  const invoke: HostComputerBroker["Service"]["invoke"] = Effect.fn("HostComputerBroker.invoke")(
    function* (input) {
      if (input.requester.threadId !== input.scope.threadId) {
        return refused("invalid_action", "The requester must match the calling thread.");
      }
      const operationId = input.operationId?.trim();
      if (operationId !== undefined && (!operationId || operationId.length > 128)) {
        return refused("invalid_action", "operationId must contain 1 to 128 characters.");
      }
      const current = yield* SynchronizedRef.get(state);
      const choice = chooseDevice(
        devicesIn(current.hosts, input.scope.environmentId),
        input.device,
      );
      if (choice.kind === "refused") return choice.result;
      const host = choice.host;
      if (!(yield* enabled(host.descriptor.os))) {
        return notSent(
          `Control of the owner's ${OS_LABELS[host.descriptor.os]} is switched off. Only the owner can turn it on, in Agents > Manage > Director switches.`,
        );
      }
      const hands = host.descriptor.capabilities?.includes(HOST_COMPUTER_HANDS_CAPABILITY) ?? false;
      if (isHostHandsAction(input.action) && !hands) {
        return notSent(
          `The CodeWrench app on ${host.descriptor.deviceName} is too old for ${input.action._tag}. Use screenshots, clicks and typing there until it is updated.`,
        );
      }
      const askFirst = input.askFirst === true;
      if (askFirst && !canAskFirst(input.action)) {
        return refused(
          "invalid_action",
          `askFirst does not go with ${input.action._tag}. It is for clicks, keys, typing and work on apps, windows and files. Nothing was sent.`,
        );
      }
      const tooOldToAsk = () =>
        notSent(
          `The CodeWrench app on ${host.descriptor.deviceName} is too old to ask the owner before an action, so this was not sent. It has to be updated first.`,
        );
      if (askFirst && !canAsk(host)) return tooOldToAsk();
      const requester = yield* requesterFor(input, host);
      const timeoutMs = timeoutFor(input.action, hands, askFirst);
      const deferred = yield* Deferred.make<HostComputerReply>();
      const operation =
        operationId === undefined
          ? undefined
          : receipts.identify(
              input.scope.environmentId,
              input.scope.threadId,
              host.descriptor.deviceId,
              operationId,
              input.action,
              askFirst,
            );
      type Dispatch =
        | { requestId: string; target: HostConnection }
        | { result: HostComputerResult };
      const dispatch = SynchronizedRef.modifyEffect(state, (latest) =>
        Effect.gen(function* (): Effect.fn.Return<readonly [Dispatch, BrokerState]> {
          const now = yield* Clock.currentTimeMillis;
          // Settings may have yielded across a reconnect. Only follow the same device and OS.
          const target = devicesIn(latest.hosts, input.scope.environmentId).find(
            (candidate) =>
              candidate.descriptor.deviceId === host.descriptor.deviceId &&
              candidate.descriptor.os === host.descriptor.os,
          );
          const disconnected = () =>
            [
              {
                result: notSent(
                  "The computer disconnected. Use list_devices to refresh the target.",
                ),
              },
              latest,
            ] as const;
          if (!target) return disconnected();
          if (askFirst && !canAsk(target)) return [{ result: tooOldToAsk() }, latest];
          if (operation) {
            const result = receipts.check(operation.key, operation.fingerprint, now);
            if (result) return [{ result }, latest];
          }
          const requestId = `${HOST_COMPUTER_REQUEST_ID_PREFIX}${latest.sequence}`;
          const sent = yield* Queue.offer(target.queue, {
            type: "hostComputerRequest",
            connectionId: target.connectionId,
            request: {
              requestId,
              requester,
              action: input.action,
              ...(askFirst ? { askFirst } : {}),
              ...(input.ownerStop && input.action._tag === "end_session"
                ? { ownerStop: true }
                : {}),
              ...(input.frontWindow && requester.byVoice && input.action._tag === "list_apps"
                ? { frontWindow: true }
                : {}),
              timeoutMs,
            },
          });
          if (!sent) return disconnected();
          if (operation) {
            const { key, fingerprint, movesFiles } = operation;
            receipts.start(key, fingerprint, computerKey(target), movesFiles);
          }
          const pending = new Map(latest.pending).set(requestId, {
            clientId: target.clientId,
            connectionId: target.connectionId,
            deferred,
          });
          return [
            { requestId, target },
            { ...latest, pending, sequence: latest.sequence + 1 },
          ];
        }),
      );
      return yield* Effect.acquireUseRelease(
        dispatch,
        (sent) =>
          Effect.gen(function* () {
            if ("result" in sent) return sent.result;
            const reply = yield* Deferred.await(deferred).pipe(Effect.timeoutOption(timeoutMs));
            if (Option.isNone(reply)) {
              return refused(
                "not_available",
                "The computer did not answer in time. The outcome is unknown. Check session_status and take a fresh screenshot before acting.",
              );
            }
            yield* writeAudit(sent.target, reply.value.audit);
            return reply.value.result;
          }),
        (sent, exit) => {
          if ("result" in sent) return Effect.void;
          return SynchronizedRef.updateEffect(state, (latest) =>
            Effect.gen(function* () {
              if (operation) {
                const result = Exit.isSuccess(exit) ? exit.value : undefined;
                receipts.finish(operation.key, result, yield* Clock.currentTimeMillis);
              }
              if (!latest.pending.has(sent.requestId)) return latest;
              const pending = new Map(latest.pending);
              pending.delete(sent.requestId);
              return { ...latest, pending };
            }),
          );
        },
      );
    },
  );

  return HostComputerBroker.of({ connect, respond, recordAudit, listDevices, invoke });
}).pipe(Effect.withSpan("HostComputerBroker.make"));

export const layer = Layer.effect(HostComputerBroker, make);
