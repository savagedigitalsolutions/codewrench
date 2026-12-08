import {
  type ModelSelection,
  ProviderInstanceId,
  type ServerProvider,
  type WorkspaceAgent,
} from "@t3tools/contracts";
import {
  type AccountMeter,
  accountMeter,
  hasRoom,
  isMeteredAccount,
  isOverRebalanceLine,
  REBALANCE_PERCENT,
} from "@t3tools/shared/accountMeters";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as AgentGoals from "../agents/AgentGoals.ts";
import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import { ServerConfig } from "../config.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  isRebalanced,
  REBALANCE_EVENT,
  type RebalanceField,
  readLastMoves,
  sameSelection,
} from "./AccountPlacement.ts";
import * as DirectorStore from "./DirectorStore.ts";
import { OrgFile } from "./OrgLoader.ts";

export { isRebalanced, type RebalanceField };

const CHECK_EVERY_MS = 5 * 60_000;
/** How long the rebalance only logs what it would move after it first runs on a server. */
const REBALANCE_DRY_RUN_MS = 24 * 60 * 60_000;

export interface RebalanceOwner {
  readonly agentId: string;
  readonly name: string;
  readonly fields: ReadonlyArray<{
    readonly field: RebalanceField;
    readonly current: ModelSelection | null;
    /** What the organisation file sets; the account the owner returns to once it has room. */
    readonly org: ModelSelection;
    /** What the rebalance itself last wrote here, so its own moves stay its to undo. */
    readonly lastMove: ModelSelection | null;
  }>;
}

export interface RebalanceMove {
  readonly agentId: string;
  readonly name: string;
  readonly field: RebalanceField;
  readonly from: ModelSelection;
  readonly to: ModelSelection;
  readonly reason: string;
}

const percent = (meter: AccountMeter) =>
  meter.lockedOut ? "locked out" : `${meter.usedPercent ?? "?"}%`;

/**
 * Which owners (the Director among them) move, and where. An owner is only ever moved while it sits where the organisation
 * file or this rule put it; anything else was chosen by hand and is left alone. Over the 80% line
 * the owner goes to the same-family account with the most room that offers its model; once the
 * organisation's account has room again it goes back. With nowhere better to go it stays.
 */
export function planRebalance(input: {
  readonly owners: ReadonlyArray<RebalanceOwner>;
  readonly meters: ReadonlyArray<AccountMeter>;
  /** Optional model-scoped meter lookup (e.g. Antigravity gemini vs 3p quota buckets). */
  readonly meterFor?: (instanceId: string, model: string) => AccountMeter | undefined;
  /** Whether the account lists the model, so a move never lands on a model it lacks. */
  readonly offers: (instanceId: string, model: string) => boolean;
}): RebalanceMove[] {
  const meterOf = new Map(input.meters.map((meter) => [meter.instanceId, meter]));
  const meterForModel = (instanceId: string, model: string) =>
    input.meterFor?.(instanceId, model) ?? meterOf.get(instanceId);
  const moves: RebalanceMove[] = [];
  for (const owner of input.owners) {
    for (const slot of owner.fields) {
      const { current, org } = slot;
      if (current === null) continue;
      const ours =
        sameSelection(current, org) ||
        (slot.lastMove !== null && sameSelection(current, slot.lastMove));
      if (!ours) continue;
      const home = meterForModel(org.instanceId, org.model);
      if (home === undefined) continue;
      const here = meterForModel(current.instanceId, current.model);
      let target: ModelSelection = current;
      let reason = "";
      if (!isOverRebalanceLine(home)) {
        // Unknown use is not a reason to come back early; only a reported number with room is.
        if (current.instanceId !== org.instanceId && hasRoom(home)) {
          target = org;
          reason = `${home.name} is back under ${REBALANCE_PERCENT}% this week (${percent(home)})`;
        }
      } else if (here === undefined || !hasRoom(here)) {
        const best = input.meters
          .map((meter) => meterForModel(meter.instanceId, org.model) ?? meter)
          .filter(
            (meter) =>
              meter.family === home.family &&
              meter.instanceId !== current.instanceId &&
              hasRoom(meter) &&
              input.offers(meter.instanceId, org.model),
          )
          .toSorted((a, b) => (a.usedPercent ?? 0) - (b.usedPercent ?? 0))[0];
        if (best !== undefined) {
          target =
            best.instanceId === org.instanceId
              ? org
              : { ...org, instanceId: ProviderInstanceId.make(best.instanceId) };
          reason = `${here?.name ?? current.instanceId} at ${here ? percent(here) : "an unknown share"} this week; ${best.name} at ${percent(best)}`;
        }
      }
      if (!sameSelection(target, current)) {
        moves.push({
          agentId: owner.agentId,
          name: owner.name,
          field: slot.field,
          from: current,
          to: target,
          reason,
        });
      }
    }
  }
  return moves;
}

const orgAgentId = (key: string) => `org:${key}`;

const decodeOrgFile = Schema.decodeUnknownEffect(Schema.fromJsonString(OrgFile));

export class AccountRebalance extends Context.Service<
  AccountRebalance,
  {
    /** One pass: moves (or, in the first day, lists) the owners that should change account. */
    readonly check: Effect.Effect<ReadonlyArray<RebalanceMove>>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/director/AccountRebalance") {}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const agents = yield* AgentWorkspace.AgentWorkspace;
  const goals = yield* AgentGoals.AgentGoals;
  const store = yield* DirectorStore.DirectorStore;
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* Effect.serviceOption(ServerConfig);
  const nowMs = Effect.map(DateTime.now, DateTime.toEpochMillis);
  // The dry run logs each planned move once, not on every check.
  const listed = new Set<string>();

  const readOwners = Effect.gen(function* () {
    if (Option.isNone(config)) return [];
    const text = yield* fs
      .readFileString(path.join(config.value.stateDir, "org", "org.json"))
      .pipe(Effect.option);
    if (Option.isNone(text)) return [];
    const file = yield* decodeOrgFile(text.value).pipe(Effect.option);
    if (Option.isNone(file)) return [];
    return file.value.agents.filter(isRebalanced).map((entry) => ({
      agentId: entry.agentId ?? orgAgentId(entry.key),
      model: entry.model ?? null,
      helperModel: entry.helperModel ?? null,
    }));
  });

  /** When the rebalance first ran here; its first day is a dry run. */
  const armedAt = Effect.gen(function* () {
    const rows = yield* sql<{ at: string }>`
      SELECT at FROM director_events WHERE kind = ${REBALANCE_EVENT.armed}
      ORDER BY sequence LIMIT 1`;
    if (rows[0]) return Date.parse(rows[0].at);
    yield* store.appendEvent({
      kind: REBALANCE_EVENT.armed,
      actor: "system",
      summary:
        "Account rebalance is on. For its first day it only lists the owners it would move between accounts.",
    });
    return yield* nowMs;
  });

  const apply = (agent: WorkspaceAgent, move: RebalanceMove) =>
    goals.saveAgent({
      agent: { ...agent, profile: { ...agent.profile, [move.field]: move.to } },
      expectedRevision: agent.revision,
    });

  const check: AccountRebalance["Service"]["check"] = Effect.gen(function* () {
    if (!(yield* settings.getSettings).director2.accountRebalance) return [];
    const entries = yield* readOwners;
    if (entries.length === 0) return [];
    const now = yield* nowMs;
    const providers: ReadonlyArray<ServerProvider> = yield* registry.getProviders;
    const meteredProviders = providers.filter(isMeteredAccount);
    const meteredById = new Map<string, ServerProvider>(
      meteredProviders.map((provider) => [provider.instanceId, provider]),
    );
    const meters = meteredProviders.flatMap((provider) => accountMeter(provider, now) ?? []);
    const team = new Map((yield* agents.list).map((agent) => [agent.profile.id, agent]));
    const lastMoves = yield* readLastMoves.pipe(Effect.provideService(SqlClient.SqlClient, sql));
    const owners = entries.flatMap((entry): RebalanceOwner[] => {
      const agent = team.get(entry.agentId);
      if (agent === undefined || agent.archivedAt) return [];
      const fields = (
        [
          ["modelSelection", entry.model],
          ["helperModelSelection", entry.helperModel],
        ] as const
      ).flatMap(([field, org]) =>
        org === null
          ? []
          : [
              {
                field,
                current: agent.profile[field] ?? null,
                org,
                lastMove: lastMoves.get(`${entry.agentId}:${field}`) ?? null,
              },
            ],
      );
      return [{ agentId: entry.agentId, name: agent.profile.name, fields }];
    });
    const moves = planRebalance({
      owners,
      meters,
      meterFor: (instanceId, model) => {
        const provider = meteredById.get(instanceId);
        return provider ? (accountMeter(provider, now, model) ?? undefined) : undefined;
      },
      offers: (instanceId, model) =>
        providers.some(
          (provider) =>
            provider.instanceId === instanceId &&
            (provider.models ?? []).some((candidate) => candidate.slug === model),
        ),
    });
    if (moves.length === 0) {
      listed.clear();
      return moves;
    }
    const dryRun = now - (yield* armedAt) < REBALANCE_DRY_RUN_MS;
    const nameOf = (instanceId: string) =>
      meters.find((meter) => meter.instanceId === instanceId)?.name ?? instanceId;
    for (const move of moves) {
      const role = move.field === "helperModelSelection" ? " (helper)" : "";
      const detail = {
        field: move.field,
        from: move.from,
        to: move.to,
        reason: move.reason,
      };
      if (dryRun) {
        const key = `${move.agentId}:${move.field}:${move.to.instanceId}`;
        if (listed.has(key)) continue;
        listed.add(key);
        yield* store.appendEvent({
          kind: REBALANCE_EVENT.wouldMove,
          actor: "system",
          laneAgentId: move.agentId,
          summary: `Would move ${move.name}${role} from ${nameOf(move.from.instanceId)} to ${nameOf(move.to.instanceId)}: ${move.reason}.`,
          detail,
        });
        continue;
      }
      const agent = team.get(move.agentId);
      if (agent === undefined) continue;
      const saved = yield* apply(agent, move).pipe(
        Effect.map((value) => value as WorkspaceAgent | null),
        Effect.catch((error) =>
          Effect.logWarning("Account rebalance could not move an owner", {
            agentId: move.agentId,
            error: String(error),
          }).pipe(Effect.as(null)),
        ),
      );
      if (saved === null) continue;
      team.set(move.agentId, saved);
      yield* store.appendEvent({
        kind: REBALANCE_EVENT.moved,
        actor: "system",
        laneAgentId: move.agentId,
        summary: `Moved ${move.name}${role} from ${nameOf(move.from.instanceId)} to ${nameOf(move.to.instanceId)}: ${move.reason}.`,
        detail,
      });
    }
    return moves;
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Account rebalance check failed", Cause.pretty(cause)).pipe(
        Effect.as([] as ReadonlyArray<RebalanceMove>),
      ),
    ),
  );

  const start: AccountRebalance["Service"]["start"] = () =>
    forkParked(
      check.pipe(
        Effect.delay("2 minutes"),
        Effect.andThen(check.pipe(Effect.repeat(Schedule.spaced(CHECK_EVERY_MS)))),
        Effect.asVoid,
      ),
    );

  return AccountRebalance.of({ check, start });
});

export const layer = Layer.effect(AccountRebalance, make);
