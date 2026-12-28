/**
 * Pure per-`(instanceId, model)` provider circuit breaker state machine for Director dispatch.
 *
 * Prevents thundering herds when a `(instanceId, model)` target hits a real `usage_limit` refusal:
 * - `closed`: normal dispatch.
 * - `open`: tripped on `usage_limit`; holds new and parked items targeting this `(instanceId, model)`
 *   until the provider's reset timestamp / bounded backoff expires or its quota hold lifts, without
 *   blocking healthy sibling models on the same account.
 * - `half_open`: entered on cooldown expiry or quota hold lift; admits at most ONE canary item
 *   at a time for this `(instanceId, model)` while other items targeting it remain held on
 *   `provider_limit`.
 *   - Canary success, sustained non-admission-waiting progress, or non-`usage_limit` run
 *     completion transitions the circuit back to `closed`.
 *   - Canary `usage_limit` immediately re-opens the circuit with bounded backoff / reset window.
 *   - Canary interruption, cancellation, or non-`usage_limit` dispatch failure releases the
 *     canary slot (`canaryItemId: null`) so another item can probe without wedging `half_open`.
 */
import type { DirectorItemId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export type ProviderCircuitStatus = "closed" | "open" | "half_open";

/**
 * Canonical per-`(instanceId, model)` circuit breaker key.
 *
 * `ProviderInstanceId` never contains `:`, whereas model slugs (e.g. Ollama `qwen3:32b`) may,
 * so parsing splits on the first `:` only.
 */
export const providerCircuitKey = (instanceId: string, model: string): string =>
  `${instanceId}:${model}`;

export const selectionCircuitKey = (selection: {
  readonly instanceId: string;
  readonly model: string;
}): string => providerCircuitKey(selection.instanceId, selection.model);

/**
 * Builds the canonical `instanceId:model` key when `model` is present, falling back to bare
 * `instanceId` only for legacy/partial records where `model` is absent.
 */
export const selectionKeyOrInstance = (
  selection:
    | {
        readonly instanceId?: string | null;
        readonly model?: string | null;
      }
    | null
    | undefined,
): string | null => {
  const instanceId = selection?.instanceId?.trim();
  if (!instanceId) return null;
  const model = selection?.model?.trim();
  return model ? providerCircuitKey(instanceId, model) : instanceId;
};

/** Parses a canonical `instanceId:model` circuit key; returns `null` for bare instance IDs. */
export const parseProviderCircuitKey = (
  key: string,
): { readonly instanceId: string; readonly model: string } | null => {
  const sep = key.indexOf(":");
  if (sep <= 0 || sep >= key.length - 1) return null;
  const instanceId = key.slice(0, sep);
  const model = key.slice(sep + 1);
  if (instanceId.length === 0 || model.length === 0) return null;
  return { instanceId, model };
};

/**
 * True when `selection` is blocked by `openProviders` — matching either its exact
 * `instanceId:model` key or a legacy account-wide `instanceId` key.
 */
export const isSelectionInOpenProviders = (
  openProviders: ReadonlySet<string> | undefined,
  selection: { readonly instanceId: string; readonly model: string },
): boolean => {
  if (openProviders === undefined || openProviders.size === 0) return false;
  return (
    openProviders.has(selectionCircuitKey(selection)) || openProviders.has(selection.instanceId)
  );
};

export interface ProviderCircuitState {
  readonly status: ProviderCircuitStatus;
  /** Epoch ms until which an `open` circuit holds dispatches (provider reset or bounded backoff). */
  readonly openUntilMs: number | null;
  /** Consecutive `usage_limit` trips without an intervening close. */
  readonly consecutiveTrips: number;
  /** Single canary item currently probing this provider while `half_open`, or null if awaiting selection. */
  readonly canaryItemId: DirectorItemId | null;
  /** Epoch ms when the active canary was dispatched, or null when no canary is active. */
  readonly canaryDispatchedAtMs: number | null;
  /** Epoch ms of the most recent status or canary update. */
  readonly updatedAtMs: number;
  /** Short human-readable explanation of the current state. */
  readonly reason: string | null;
}

export type ProviderCircuitMap = ReadonlyMap<string, ProviderCircuitState>;

export interface ProviderCircuitTransition {
  readonly providerKey: string;
  readonly from: ProviderCircuitStatus;
  readonly to: ProviderCircuitStatus;
  readonly reason: string;
  readonly canaryItemId: DirectorItemId | null;
  readonly openUntilMs: number | null;
  readonly consecutiveTrips: number;
}

/** Initial bounded backoff when `usage_limit` has no valid future `resetAt`. */
export const CIRCUIT_BACKOFF_BASE_MS = 2 * 60_000;
/** Maximum bounded backoff when `usage_limit` repeatedly trips without a future `resetAt`. */
export const CIRCUIT_BACKOFF_MAX_MS = 60 * 60_000;
/** Sustained active execution window on `run_progress` that proves a canary is healthy. */
export const CANARY_SUSTAINED_PROGRESS_MS = 2 * 60_000;

export const circuitBackoffMs = (consecutiveTrips: number): number =>
  Math.min(
    CIRCUIT_BACKOFF_MAX_MS,
    CIRCUIT_BACKOFF_BASE_MS * 2 ** Math.max(0, consecutiveTrips - 1),
  );

const closedCircuit = (now: number, reason: string | null = null): ProviderCircuitState => ({
  status: "closed",
  openUntilMs: null,
  consecutiveTrips: 0,
  canaryItemId: null,
  canaryDispatchedAtMs: null,
  updatedAtMs: now,
  reason,
});

export const openCircuit = (
  now: number,
  options?: {
    readonly openUntilMs?: number | null;
    readonly consecutiveTrips?: number;
    readonly reason?: string | null;
  },
): ProviderCircuitState => {
  const consecutiveTrips = Math.max(1, options?.consecutiveTrips ?? 1);
  const openUntilMs =
    options?.openUntilMs != null &&
    Number.isFinite(options.openUntilMs) &&
    options.openUntilMs > now
      ? options.openUntilMs
      : now + circuitBackoffMs(consecutiveTrips);
  return {
    status: "open",
    openUntilMs,
    consecutiveTrips,
    canaryItemId: null,
    canaryDispatchedAtMs: null,
    updatedAtMs: now,
    reason: options?.reason ?? null,
  };
};

export const halfOpenCircuit = (
  now: number,
  options?: {
    readonly consecutiveTrips?: number;
    readonly canaryItemId?: DirectorItemId | null;
    readonly canaryDispatchedAtMs?: number | null;
    readonly reason?: string | null;
  },
): ProviderCircuitState => ({
  status: "half_open",
  openUntilMs: null,
  consecutiveTrips: Math.max(1, options?.consecutiveTrips ?? 1),
  canaryItemId: options?.canaryItemId ?? null,
  canaryDispatchedAtMs: options?.canaryItemId ? (options.canaryDispatchedAtMs ?? now) : null,
  updatedAtMs: now,
  reason: options?.reason ?? null,
});

/**
 * Transitions a provider circuit to `open` after a `usage_limit` refusal or failure.
 *
 * When the circuit is already `open` and its cooldown window is still in the future (e.g. a second
 * already-running item on the same `(instanceId, model)` reports `usage_limit` during the same
 * outage), updates `openUntilMs` if a later reset is known without emitting duplicate open
 * transitions or inflating `consecutiveTrips`.
 *
 * When the circuit is `open` but its previous `openUntilMs` has ALREADY expired (`openUntilMs <= now`),
 * re-trips with incremented `consecutiveTrips` and a fresh future backoff window so the circuit
 * never stays expired in `open`.
 */
export const tripCircuit = (
  providerKey: string,
  current: ProviderCircuitState | undefined,
  now: number,
  options?: {
    readonly resetAtMs?: number | null;
    readonly reason?: string | null;
    readonly canaryItemId?: DirectorItemId | null;
  },
): {
  readonly state: ProviderCircuitState;
  readonly transition: ProviderCircuitTransition | null;
} => {
  const prevStatus: ProviderCircuitStatus = current?.status ?? "closed";
  const reason =
    options?.reason?.trim() ||
    (prevStatus === "half_open"
      ? `Canary hit provider_limit on ${providerKey}; re-opening circuit.`
      : `Provider ${providerKey} hit provider_limit; opening circuit.`);
  const resetAtMs =
    options?.resetAtMs != null && Number.isFinite(options.resetAtMs) && options.resetAtMs > now
      ? options.resetAtMs
      : null;

  if (prevStatus === "open" && current !== undefined) {
    const stillActive = current.openUntilMs === null || current.openUntilMs > now;
    if (stillActive) {
      const nextOpenUntil =
        resetAtMs !== null
          ? current.openUntilMs !== null
            ? Math.max(current.openUntilMs, resetAtMs)
            : resetAtMs
          : current.openUntilMs;
      if (nextOpenUntil === current.openUntilMs) {
        return { state: current, transition: null };
      }
      return {
        state: {
          ...current,
          openUntilMs: nextOpenUntil,
          updatedAtMs: now,
          reason,
        },
        transition: null,
      };
    }
  }

  const consecutiveTrips = (current?.consecutiveTrips ?? 0) + 1;
  const openUntilMs = resetAtMs ?? now + circuitBackoffMs(consecutiveTrips);
  const next: ProviderCircuitState = {
    status: "open",
    openUntilMs,
    consecutiveTrips,
    canaryItemId: null,
    canaryDispatchedAtMs: null,
    updatedAtMs: now,
    reason,
  };
  return {
    state: next,
    transition: {
      providerKey,
      from: prevStatus,
      to: "open",
      reason,
      canaryItemId: options?.canaryItemId ?? current?.canaryItemId ?? null,
      openUntilMs,
      consecutiveTrips,
    },
  };
};

/**
 * Transitions an `open` circuit to `half_open` once its cooldown expires or its quota hold lifts.
 */
export const evaluateOpenCircuit = (
  providerKey: string,
  current: ProviderCircuitState,
  now: number,
  holdLifted: boolean,
): {
  readonly state: ProviderCircuitState;
  readonly transition: ProviderCircuitTransition | null;
} => {
  if (current.status !== "open") return { state: current, transition: null };
  const expired = current.openUntilMs !== null && now >= current.openUntilMs;
  if (!holdLifted && !expired) return { state: current, transition: null };
  const reason = holdLifted
    ? `Quota hold lifted on ${providerKey}; probing with a single canary.`
    : `Cooldown expired on ${providerKey}; probing with a single canary.`;
  const next: ProviderCircuitState = {
    status: "half_open",
    openUntilMs: null,
    consecutiveTrips: Math.max(1, current.consecutiveTrips),
    canaryItemId: null,
    canaryDispatchedAtMs: null,
    updatedAtMs: now,
    reason,
  };
  return {
    state: next,
    transition: {
      providerKey,
      from: "open",
      to: "half_open",
      reason,
      canaryItemId: null,
      openUntilMs: null,
      consecutiveTrips: next.consecutiveTrips,
    },
  };
};

/** Records the single active canary item probing a `half_open` provider. */
export const claimCanary = (
  current: ProviderCircuitState,
  itemId: DirectorItemId,
  now: number,
): ProviderCircuitState =>
  current.status !== "half_open"
    ? current
    : {
        ...current,
        canaryItemId: itemId,
        canaryDispatchedAtMs: now,
        updatedAtMs: now,
      };

/** Releases a `half_open` canary slot without closing the circuit, preventing wedged probes. */
export const releaseCanary = (
  current: ProviderCircuitState,
  now: number,
  reason: string,
): ProviderCircuitState =>
  current.status !== "half_open" || current.canaryItemId === null
    ? current
    : {
        ...current,
        canaryItemId: null,
        canaryDispatchedAtMs: null,
        updatedAtMs: now,
        reason,
      };

/** Closes a circuit after a canary proves the provider is accepting work again. */
export const closeCircuit = (
  providerKey: string,
  current: ProviderCircuitState | undefined,
  now: number,
  reason: string,
  canaryItemId?: DirectorItemId | null,
): {
  readonly state: ProviderCircuitState;
  readonly transition: ProviderCircuitTransition | null;
} => {
  if (current === undefined || current.status === "closed") {
    return { state: current ?? closedCircuit(now, reason), transition: null };
  }
  const next = closedCircuit(now, reason);
  return {
    state: next,
    transition: {
      providerKey,
      from: current.status,
      to: "closed",
      reason,
      canaryItemId: canaryItemId ?? current.canaryItemId,
      openUntilMs: null,
      consecutiveTrips: 0,
    },
  };
};

/** Effective circuit status at `now`, accounting for expired cooldowns or lifted quota holds. */
export const effectiveCircuitStatus = (
  circuit: ProviderCircuitState | undefined,
  now: number,
  holdLifted: boolean,
): ProviderCircuitStatus => {
  if (circuit === undefined || circuit.status === "closed") return "closed";
  if (circuit.status === "half_open") return "half_open";
  if (holdLifted || (circuit.openUntilMs !== null && now >= circuit.openUntilMs)) {
    return "half_open";
  }
  return "open";
};

/** Finds the provider key whose `half_open` circuit currently has `itemId` as its active canary. */
export const findCanaryProvider = (
  circuits: ProviderCircuitMap,
  itemId: DirectorItemId,
): string | null => {
  for (const [providerKey, circuit] of circuits) {
    if (circuit.status === "half_open" && circuit.canaryItemId === itemId) {
      return providerKey;
    }
  }
  return null;
};

/** Returns the set of provider keys whose circuit is currently `open` and still cooling down. */
export const openProviderKeys = (
  circuits: ProviderCircuitMap,
  now: number,
): ReadonlySet<string> => {
  const open = new Set<string>();
  for (const [providerKey, circuit] of circuits) {
    if (circuit.status === "open" && (circuit.openUntilMs === null || now < circuit.openUntilMs)) {
      open.add(providerKey);
    }
  }
  return open;
};

/**
 * Provider keys to avoid during pre-dispatch route resolution (`resolveItemProviders`):
 * - `open` circuits still within their cooldown window, AND
 * - `half_open` circuits that already have another item probing as canary (`canaryItemId !== null`).
 *
 * Unclaimed `half_open` circuits (`canaryItemId === null`) are NOT excluded here so fallback-capable
 * items can re-resolve onto their primary provider and participate in single-flight canary selection.
 */
export const blockedProviderKeysFor = (
  circuits: ProviderCircuitMap,
  now: number,
  itemId?: DirectorItemId | null,
): ReadonlySet<string> => {
  const blocked = new Set<string>();
  for (const [providerKey, circuit] of circuits) {
    if (circuit.status === "open" && (circuit.openUntilMs === null || now < circuit.openUntilMs)) {
      blocked.add(providerKey);
    } else if (
      circuit.status === "half_open" &&
      circuit.canaryItemId !== null &&
      circuit.canaryItemId !== itemId
    ) {
      blocked.add(providerKey);
    }
  }
  return blocked;
};

/**
 * Provider keys to exclude when executing `dispatch.start()` for `itemId`:
 * - `open` circuits still within their cooldown window, AND
 * - ALL `half_open` circuits not explicitly claimed by `itemId` (including `canaryItemId === null`).
 *
 * This guarantees an unappointed item can never switch onto a `half_open` provider during `start()`
 * (e.g. if `deferLocal` or pacing changes between `resolveProvider` and `start()`).
 */
export const startBlockedProviderKeysFor = (
  circuits: ProviderCircuitMap,
  now: number,
  itemId: DirectorItemId,
): ReadonlySet<string> => {
  const blocked = new Set<string>();
  for (const [providerKey, circuit] of circuits) {
    if (circuit.status === "open" && (circuit.openUntilMs === null || now < circuit.openUntilMs)) {
      blocked.add(providerKey);
    } else if (circuit.status === "half_open" && circuit.canaryItemId !== itemId) {
      blocked.add(providerKey);
    }
  }
  return blocked;
};

/** Human-readable timeline summary for a provider circuit transition. */
export const describeCircuitTransition = (transition: ProviderCircuitTransition): string => {
  const until =
    transition.openUntilMs !== null
      ? ` until ${DateTime.formatIso(DateTime.makeUnsafe(transition.openUntilMs))}`
      : "";
  switch (transition.to) {
    case "open":
      return transition.from === "half_open"
        ? `Provider circuit ${transition.providerKey} re-opened (half_open -> open${until}, trip #${transition.consecutiveTrips}): ${transition.reason}`
        : `Provider circuit ${transition.providerKey} opened (${transition.from} -> open${until}): ${transition.reason}`;
    case "half_open":
      return `Provider circuit ${transition.providerKey} entered half_open (open -> half_open): ${transition.reason}`;
    case "closed":
      return `Provider circuit ${transition.providerKey} closed (${transition.from} -> closed): ${transition.reason}`;
  }
};
