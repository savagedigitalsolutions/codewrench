import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { DirectorRingAnswer, DirectorRingRequest, EnvironmentId } from "@t3tools/contracts";
import Constants from "expo-constants";

import { loadOrCreateDirectorPhoneKey } from "../../persistence/imperative";
import { appAtomRegistry } from "../../state/atom-registry";
import { resolveApsEnvironment } from "../agent-awareness/registrationPayload";
import { hasDirector } from "../director/director.logic";
import { directorSpeechBridge, type Ring } from "./directorStream";
import type { MobileDirectorStartCallTarget } from "./mobileDirectorCallContext";
import { voiceCommands } from "./voiceCommands";

type RingOutcome = Extract<DirectorRingRequest, { action: "outcome" }>["outcome"];
type LastRing = NonNullable<DirectorRingAnswer["last"]>;

/** Which address each server holds, so an unchanged launch sends nothing. */
const heldByEnvironment = new Map<string, string>();
/** Answered rings, until their server knows. The phone itself keeps every other outcome. */
let unsent: ReadonlyArray<Ring & { outcome: string }> = [];
/** Servers being removed from this phone. They must not get its address back on the way out. */
const leaving = new Map<string, number>();
/** Removing a server that is out of reach must not take longer than this. */
const LEAVE_MS = 2_000;
let queue: Promise<unknown> = Promise.resolve();

/** Older iPhone builds cannot ring, and neither can Android. */
export const canRing = () => typeof directorSpeechBridge()?.ringStatus === "function";

/** Null when the server did not answer, which includes servers that are too old to ring. */
async function ask(
  environmentId: string,
  input: DirectorRingRequest,
): Promise<DirectorRingAnswer | null> {
  const result = await runAtomCommand(
    appAtomRegistry,
    voiceCommands.directorRing,
    { environmentId: environmentId as EnvironmentId, input },
    { reportFailure: false, reportDefect: false },
  );
  return result._tag === "Success" ? result.value : null;
}

async function sync(environmentIds: ReadonlyArray<string>) {
  const bridge = directorSpeechBridge();
  const status = await bridge?.ringStatus?.();
  if (!status) return;
  const phoneKey = await loadOrCreateDirectorPhoneKey();
  const bundleId = Constants.expoConfig?.ios?.bundleIdentifier;
  const token = status.token;
  if (bundleId) {
    for (const environmentId of environmentIds) {
      if (leaving.has(environmentId) || heldByEnvironment.get(environmentId) === token) continue;
      const answer = await ask(
        environmentId,
        token === undefined
          ? { action: "unregister", phoneKey }
          : {
              action: "register",
              phoneKey,
              token,
              bundleId,
              apsEnvironment: resolveApsEnvironment(Constants.expoConfig?.extra?.appVariant),
            },
      );
      if (answer === null) continue;
      if (token === undefined) heldByEnvironment.delete(environmentId);
      else heldByEnvironment.set(environmentId, token);
    }
  }
  for (const ring of [...unsent, ...status.outcomes]) {
    const answer = await ask(ring.environmentId, {
      action: "outcome",
      phoneKey,
      ringId: ring.ringId,
      outcome: ring.outcome as RingOutcome,
    });
    if (answer === null) continue;
    unsent = unsent.filter((other) => other !== ring);
    await bridge?.forgetRing?.(ring.ringId);
  }
}

/**
 * Tells the connected servers where this phone can be rung, and how its rings ended. What a server
 * did not take is sent again on the next call. Runs one at a time.
 */
export function syncRings(environmentIds: ReadonlyArray<string>): Promise<void> {
  const next = queue.then(() => sync(environmentIds)).catch(() => {});
  queue = next;
  return next;
}

/**
 * Before servers are removed from this phone, by unpairing or signing out: takes its address for
 * calls back while they can still be reached. Call the answer when the removal is over; a server
 * that is still there then registers again.
 */
export async function leaveRings(environmentIds: Iterable<string>): Promise<() => void> {
  const ids = [...environmentIds];
  if (!canRing() || ids.length === 0) return () => {};
  // Counted, because signing out and the clean-up after it overlap.
  for (const id of ids) leaving.set(id, (leaving.get(id) ?? 0) + 1);
  // After any registration that is already on its way.
  const told = queue.then(async () => {
    const phoneKey = await loadOrCreateDirectorPhoneKey();
    await Promise.all(
      ids.map((id) => {
        heldByEnvironment.delete(id);
        return ask(id, { action: "unregister", phoneKey });
      }),
    );
  });
  queue = Promise.race([
    told.catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, LEAVE_MS)),
  ]);
  await queue;
  return () => {
    for (const id of ids) {
      const others = (leaving.get(id) ?? 1) - 1;
      if (others > 0) leaving.set(id, others);
      else leaving.delete(id);
    }
  };
}

/** Starts the normal Director call for a ring that was answered on the phone. */
export async function joinRing(
  ring: Ring,
  label: string,
  startCall: (target: MobileDirectorStartCallTarget) => Promise<void>,
) {
  let connected = false;
  try {
    await startCall({
      environmentId: ring.environmentId as EnvironmentId,
      label,
      ...(ring.topicId === undefined ? {} : { topicId: ring.topicId }),
      ring: {
        id: ring.ringId,
        onConnected: () => {
          connected = true;
          unsent = [...unsent, { ...ring, outcome: "answered" }];
          void syncRings([]);
        },
      },
    });
  } finally {
    // The phone still shows it as connecting. Ending it there also reports it as failed.
    if (!connected) await directorSpeechBridge()?.endCall?.(ring.ringId);
  }
}

export async function testRing(environmentId: EnvironmentId): Promise<DirectorRingAnswer | null> {
  const phoneKey = await loadOrCreateDirectorPhoneKey();
  const input = { action: "test", phoneKey } as const;
  await syncRings([environmentId]);
  const answer = await ask(environmentId, input);
  if (answer?.result !== "no_phone") return answer;
  // The server drops an address that Apple calls dead. This phone may have a newer one by now.
  heldByEnvironment.delete(environmentId);
  await syncRings([environmentId]);
  return ask(environmentId, input);
}

/** Null when this phone never asked for one, undefined when the server did not answer. */
export async function lastRing(environmentId: EnvironmentId): Promise<LastRing | null | undefined> {
  const phoneKey = await loadOrCreateDirectorPhoneKey();
  const answer = await ask(environmentId, { action: "last", phoneKey });
  return answer === null ? undefined : (answer.last ?? null);
}

const TEST_ANSWER: Record<Exclude<DirectorRingAnswer["result"], "ok" | "ringing">, string> = {
  switched_off: "Turn on Director Can Ring My iPhone first.",
  too_soon: "Wait half a minute between tests.",
  too_many: "That is ten rings in an hour. Try again later.",
  no_phone: "Apple has not given this iPhone an address for calls yet. Close the app and open it.",
  not_configured: "This server has no Apple push key, so it cannot ring.",
};

export function testAnswerText(answer: DirectorRingAnswer | null): string {
  if (answer === null) return "The server did not answer. It may need an update.";
  if (answer.result === "ok") return "";
  if (answer.result === "ringing")
    return `Rings in ${answer.delaySeconds ?? 10} seconds. Lock your iPhone or close the app now.`;
  return TEST_ANSWER[answer.result];
}

const OUTCOME: Record<RingOutcome, string> = {
  answered: "Last ring: answered.",
  declined: "Last ring: declined.",
  missed: "Last ring: not answered.",
  busy: "Last ring: your iPhone was on another call.",
  silenced: "Last ring: a Focus or a blocked contact kept your iPhone quiet.",
  cancelled: "Last ring: called off.",
  failed: "Last ring: answered, but the Director call did not connect.",
  expired: "Last ring: it reached your iPhone too late to ring.",
};
const NOT_SENT: Record<string, string> = {
  ServerRestarted: "Last ring: not sent. The server restarted before it could ring.",
  NoPhone: "Last ring: not sent. This iPhone was no longer registered.",
  SwitchedOff: "Last ring: not sent. The switch was off by then.",
  NoPushKey: "Last ring: not sent. This server has no Apple push key.",
  Unreachable: "Last ring: not sent. The server could not reach Apple.",
};
/** A phone reports within this time, unless it is off, out of reach or the app was stopped. */
export const RING_REPORT_MS = 75_000;

/** Null while the phone may still ring or report. */
export function lastRingText(last: LastRing, now: number): string | null {
  if (last.outcome) return OUTCOME[last.outcome];
  if (last.refused)
    return NOT_SENT[last.refused] ?? `Last ring: Apple refused it (${last.refused}).`;
  return now - Date.parse(last.requestedAt) < RING_REPORT_MS
    ? null
    : "Last ring: your iPhone reported nothing. It may have been off or offline.";
}

// "Call Director" from the app icon, where the phone does not hold the request itself.
let requested = false;
const requestListeners = new Set<() => void>();

export function requestDirectorCall() {
  requested = true;
  for (const listener of requestListeners) listener();
}

/** Calls back when `answeredRing` or `takeCallRequest` may have something new. */
export function subscribePhone(listener: () => void) {
  requestListeners.add(listener);
  const native = canRing() ? directorSpeechBridge()?.addListener("onRing", listener) : undefined;
  return () => {
    requestListeners.delete(listener);
    native?.remove();
  };
}

export async function answeredRing(): Promise<Ring | null> {
  return (await directorSpeechBridge()?.ringStatus?.())?.answered ?? null;
}

/** True once after Siri, the Action button or the app icon asked for a call. */
export async function takeCallRequest(): Promise<boolean> {
  const asked = requested;
  requested = false;
  return (await directorSpeechBridge()?.takeStartRequest?.()) === true || asked;
}

/**
 * The Director that Home shows first. An earlier server that is still connecting is waited for
 * while `patient`, so a cold start does not reach a different Director than Home does.
 */
export function callTarget<
  T extends {
    readonly connection: { readonly phase: string };
    readonly serverConfig: Parameters<typeof hasDirector>[0]["serverConfig"] | null;
  },
>(environments: ReadonlyArray<T>, patient: boolean): T | undefined {
  for (const environment of environments) {
    const { connection, serverConfig } = environment;
    if (serverConfig && !hasDirector({ serverConfig })) continue;
    if (serverConfig && connection.phase === "connected") return environment;
    if (patient) return undefined;
  }
  return undefined;
}
