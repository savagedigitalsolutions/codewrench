import type { ModelSelection, ServerProvider, ServerSettings } from "@t3tools/contracts";
import {
  accountMeter,
  isMeteredAccount,
  isTrackedElsewhere,
  meterTone,
} from "@t3tools/shared/accountMeters";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as Quota from "../provider/ProviderQuotaStore.ts";
import { detectBilling } from "../routing/autoPilot.ts";
import { MAX_QUOTA_AGE_MS } from "../routing/routingPolicy.ts";
import { isClaudeOnlyLane } from "./ClaudeOnlyLanes.ts";
import { retiredModel } from "./ModelGuide.ts";

export interface OffersDirectorModelOptions {
  /**
   * When true, require the account to be opted into the interactive Auto-Pilot pool
   * (`autoPilotAccounts[id].use !== false`). Scope this strictly to unsolicited automatic
   * placement (sibling expansion, account rebalancing, automatic limit failover) so it never
   * blocks explicitly configured local, org model-guide, or pinned Director targets.
   */
  readonly requireAutoPilotOptIn?: boolean;
}

/** Admission alone checks limits, but can succeed for a missing, disabled or paid provider. */
export function offersDirectorModel(
  provider: ServerProvider | undefined,
  settings: Pick<ServerSettings, "autoPilotAccounts" | "providerInstances">,
  model: string,
  options?: OffersDirectorModelOptions,
) {
  if (
    !provider ||
    !provider.enabled ||
    !provider.installed ||
    provider.availability === "unavailable" ||
    provider.status !== "ready" ||
    provider.auth.status === "unauthenticated" ||
    retiredModel(model) ||
    !provider.models.some((candidate) => candidate.slug === model)
  )
    return false;
  const id = provider.instanceId;
  const instance = settings.providerInstances[id];
  const setting = settings.autoPilotAccounts[id];
  if (
    instance?.enabled === false ||
    instance?.removed ||
    (instance && instance.driver !== provider.driver)
  )
    return false;
  const billing = detectBilling(provider, instance);
  if (billing === "paid" || setting?.billing === "paid") return false;
  if (options?.requireAutoPilotOptIn && !(setting?.use ?? billing !== "free")) return false;
  if (id === "local") return billing === "free";
  if (/api[-_ ]?key|bedrock|vertex|agent-platform|oauth-business/i.test(provider.auth.type ?? ""))
    return false;
  return (
    provider.auth.status === "authenticated" &&
    billing === "subscription" &&
    setting?.billing !== "free" &&
    (isMeteredAccount(provider) ||
      isTrackedElsewhere(provider) ||
      (provider.driver === "codex" && provider.auth.type === "chatgpt"))
  );
}

/** Stale readings cannot justify moving a seat. A known lockout lasts through its reset. */
export function directorMeter(provider: ServerProvider, now: number, model?: string) {
  const meter = accountMeter(provider, now, model);
  if (!meter || meter.usedPercent === null) return meter;
  const checked = Date.parse(provider.usageLimits?.checkedAt ?? "");
  if (!provider.usageLimits?.unavailable && checked <= now && now - checked <= MAX_QUOTA_AGE_MS)
    return meter;
  return { ...meter, usedPercent: null, tone: meterTone(null, meter.lockedOut) };
}

/** The loader and rebalance use the same provider snapshot and model-specific persisted holds. */
export const placementCapacity = (
  providers: ReadonlyArray<ServerProvider>,
  settings: ServerSettings,
  now: number,
  quota: Option.Option<Pick<Quota.ProviderQuotaStore["Service"], "inspect">>,
) =>
  Effect.gen(function* () {
    const byId = new Map<string, ServerProvider>();
    const holds = new Map<string, Quota.QuotaEligibility>();
    for (const provider of providers) {
      if (provider.instanceId === "local" || accountMeter(provider, now) === null) continue;
      byId.set(provider.instanceId, provider);
      if (Option.isSome(quota)) {
        const hold = yield* quota.value
          .inspect(provider)
          .pipe(Effect.orElseSucceed(() => ({ blocked: true, resetAt: null })));
        holds.set(provider.instanceId, hold);
      }
    }
    const meterFor = (id: string, model?: string) => {
      const provider = byId.get(id);
      return provider ? (directorMeter(provider, now, model) ?? undefined) : undefined;
    };
    const offers = (id: string, model: string, options?: OffersDirectorModelOptions) => {
      const hold = holds.get(id);
      return (
        offersDirectorModel(byId.get(id), settings, model, options) &&
        !(hold && Quota.blocksModel(hold, model))
      );
    };
    return { meters: [...byId.keys()].flatMap((id) => meterFor(id) ?? []), meterFor, offers };
  });

/**
 * What the account rebalance and the organisation loader share about where the rebalance put an
 * owner, so a fresh load of org.json does not undo a move the rebalance made.
 */

export const REBALANCE_EVENT = {
  armed: "rebalance.armed",
  moved: "rebalance.moved",
  wouldMove: "rebalance.would_move",
} as const;

export type RebalanceField = "modelSelection" | "helperModelSelection";

const DIRECTOR_KEY = "director";

/**
 * Whose account the rebalance looks after: the Director and the owners that report to it. The
 * Director was left out at first, so a full account parked its daily wake until the weekly reset
 * while every owner had already moved. An entry the loader does not manage keeps its account.
 */
export const isRebalanced = (entry: {
  readonly key: string;
  readonly agentId?: string | null;
  readonly managed?: boolean | undefined;
  readonly reportsTo: string | null;
}) =>
  entry.managed !== false &&
  // WakeAttemptGuard requires the auditor's configured account, even after an org reload.
  entry.key !== "system-auditor" &&
  entry.agentId !== "org:system-auditor" &&
  !isClaudeOnlyLane(entry.agentId) &&
  !isClaudeOnlyLane("org:" + entry.key) &&
  (entry.key === DIRECTOR_KEY || entry.reportsTo === DIRECTOR_KEY);

const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canonical)
    : value !== null && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value)
            .filter(([, inner]) => inner !== undefined)
            .toSorted(([a], [b]) => a.localeCompare(b))
            .map(([key, inner]) => [key, canonical(inner)]),
        )
      : value;
export const sameSelection = (left: unknown, right: unknown) =>
  JSON.stringify(canonical(left ?? null)) === JSON.stringify(canonical(right ?? null));

const decodeMoveDetail = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ field: Schema.String, to: Schema.Unknown })),
);

/** The rebalance's last write per `agentId:field`, from its own timeline events. */
export const readLastMoves = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ lane_agent_id: string | null; detail_json: string | null }>`
    SELECT lane_agent_id, detail_json FROM director_events
    WHERE kind = ${REBALANCE_EVENT.moved} ORDER BY sequence`;
  const last = new Map<string, ModelSelection>();
  for (const row of rows) {
    const detail = decodeMoveDetail(row.detail_json);
    if (row.lane_agent_id === null || Option.isNone(detail)) continue;
    last.set(`${row.lane_agent_id}:${detail.value.field}`, detail.value.to as ModelSelection);
  }
  return last;
});

/**
 * The selection a load of org.json writes for one field. org.json picks the model; while the
 * owner still sits where the rebalance last put it, on the same model and options, it stays on
 * that account unless the account org.json names is known to have room. After a server start no
 * usage reading exists yet, so the owner is not pointed back at an account that may be full; the
 * rebalance moves it back once a reading shows room, as it does for any of its own moves.
 */
export function placeFromOrg(input: {
  readonly current: ModelSelection | null;
  readonly org: ModelSelection;
  readonly lastMove: ModelSelection | null;
  readonly orgHasRoom: boolean;
  readonly fallbacks?: ReadonlyArray<ModelSelection>;
}): ModelSelection {
  const { current, org, lastMove } = input;
  if (current === null || lastMove === null || input.orgHasRoom) return org;
  if (!sameSelection(current, lastMove)) return org;
  if (input.fallbacks?.some((pick) => sameSelection(pick, current))) return current;
  if (current.instanceId === org.instanceId) return org;
  // Another model or other options is an edit to the model itself; org.json decides that.
  return sameSelection({ ...org, instanceId: current.instanceId }, current) ? current : org;
}
