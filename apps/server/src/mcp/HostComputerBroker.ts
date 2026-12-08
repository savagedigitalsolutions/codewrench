// @effect-diagnostics globalFetchInEffect:off -- One optional ntfy POST; the broker has no HttpClient and a test layer without one must keep working.
import {
  HOST_COMPUTER_REQUEST_ID_PREFIX,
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
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerSettingsService } from "../serverSettings.ts";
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
  readonly scope: McpInvocationContext.McpInvocationScope;
  readonly device?: string;
  readonly requester: HostComputerRequester;
  readonly action: HostComputerAction;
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

const DEFAULT_TIMEOUT_MS = 30_000;
/** The owner reads the request in a dialog first. */
const APPROVAL_TIMEOUT_MS = 180_000;

const refused = (
  reason: Extract<HostComputerResult, { _tag: "refused" }>["reason"],
  message: string,
): HostComputerResult => ({ _tag: "refused", reason, message });

const timeoutFor = (action: HostComputerAction): number => {
  switch (action._tag) {
    case "start_session":
      return APPROVAL_TIMEOUT_MS;
    case "wait":
    case "hold_key":
      return DEFAULT_TIMEOUT_MS + Math.ceil(action.seconds * 1000);
    default:
      return DEFAULT_TIMEOUT_MS;
  }
};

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
};

/** What the owner reads in the activity feed and on their phone, for the lines that matter. */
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
        summary: `Control of ${deviceName} paused (${entry.detail === "owner" ? "you paused it" : "you used the computer"}).`,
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
      result: refused(
        "not_available",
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
      result: refused(
        "not_available",
        `No connected computer matches "${device}". Connected: ${list()}.`,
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

  // Optional: set it to an ntfy topic URL and the owner's phone is told when control starts or ends.
  const ntfyUrl = yield* Config.String("CODEWRENCH_HOST_CONTROL_NTFY_URL").pipe(
    Config.option,
    Effect.map(Option.getOrUndefined),
    Effect.orElseSucceed(() => undefined),
  );
  const push = (title: string, message: string) =>
    ntfyUrl === undefined
      ? Effect.void
      : Effect.tryPromise(() =>
          fetch(ntfyUrl, {
            method: "POST",
            headers: { Title: title, Tags: "computer", Priority: "high" },
            body: message,
            signal: AbortSignal.timeout(5_000),
          }),
        ).pipe(
          // The URL is a secret: log only that the push failed.
          Effect.catch(() => Effect.logWarning("host control push was not delivered")),
        );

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
    if (entry.kind === "session_approved" || entry.kind === "session_ended") {
      yield* push(
        entry.kind === "session_approved" ? "Computer control started" : "Computer control ended",
        described.summary,
      );
    }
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
        // A line sent twice is stored once and announced once. The feed and push are extras:
        // their failure never loses the audit line.
        if (stored.length > 0) {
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
        Deferred.succeed(deferred, { result: refused("not_available", message), audit: [] }),
      { discard: true },
    );

  const disconnect = Effect.fn("HostComputerBroker.disconnect")(function* (
    connection: HostConnection,
  ) {
    const dropped = yield* SynchronizedRef.modify(state, (current) => {
      if (current.hosts.get(connection.clientId)?.queue !== connection.queue) {
        return [[] as PendingRequest[], current] as const;
      }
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
    });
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
              const hosts = new Map(current.hosts).set(host.clientId, connection);
              return [
                { connection, previous },
                { ...current, hosts, sequence: current.sequence + 1 },
              ] as const;
            });
            if (registered.previous) yield* Queue.shutdown(registered.previous.queue);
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
          audit: [],
        })),
      );
    },
  );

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
      const current = yield* SynchronizedRef.get(state);
      const choice = chooseDevice(
        devicesIn(current.hosts, input.scope.environmentId),
        input.device,
      );
      if (choice.kind === "refused") return choice.result;
      const host = choice.host;
      if (!(yield* enabled(host.descriptor.os))) {
        return refused(
          "not_available",
          `Control of the owner's ${OS_LABELS[host.descriptor.os]} is switched off. Only the owner can turn it on, in Agents > Manage > Director switches.`,
        );
      }
      const timeoutMs = timeoutFor(input.action);
      const deferred = yield* Deferred.make<HostComputerReply>();
      const offered = yield* SynchronizedRef.modifyEffect(state, (latest) => {
        if (latest.hosts.get(host.clientId)?.queue !== host.queue) {
          return Effect.succeed([undefined, latest] as const);
        }
        const requestId = `${HOST_COMPUTER_REQUEST_ID_PREFIX}${latest.sequence}`;
        const pending = new Map(latest.pending).set(requestId, {
          clientId: host.clientId,
          connectionId: host.connectionId,
          deferred,
        });
        return Queue.offer(host.queue, {
          type: "hostComputerRequest",
          connectionId: host.connectionId,
          request: { requestId, requester: input.requester, action: input.action, timeoutMs },
        }).pipe(
          Effect.map((ok) =>
            ok
              ? ([requestId, { ...latest, pending, sequence: latest.sequence + 1 }] as const)
              : ([undefined, latest] as const),
          ),
        );
      });
      if (offered === undefined) {
        return refused("not_available", "The computer disconnected.");
      }
      const reply = yield* Deferred.await(deferred).pipe(Effect.timeoutOption(timeoutMs));
      if (Option.isNone(reply)) {
        yield* SynchronizedRef.update(state, (latest) => {
          const pending = new Map(latest.pending);
          pending.delete(offered);
          return { ...latest, pending };
        });
        // Never replayed: the computer may already have done it.
        return refused(
          "not_available",
          "The computer did not answer in time. Check session_status before trying again.",
        );
      }
      yield* writeAudit(host, reply.value.audit);
      return reply.value.result;
    },
  );

  return HostComputerBroker.of({ connect, respond, recordAudit, listDevices, invoke });
}).pipe(Effect.withSpan("HostComputerBroker.make"));

export const layer = Layer.effect(HostComputerBroker, make);
