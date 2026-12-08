import type { ModelSelection } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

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
  readonly managed?: boolean | undefined;
  readonly reportsTo: string | null;
}) => entry.managed !== false && (entry.key === DIRECTOR_KEY || entry.reportsTo === DIRECTOR_KEY);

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
}): ModelSelection {
  const { current, org, lastMove } = input;
  if (current === null || lastMove === null || input.orgHasRoom) return org;
  if (current.instanceId === org.instanceId || !sameSelection(current, lastMove)) return org;
  // Another model or other options is an edit to the model itself; org.json decides that.
  return sameSelection({ ...org, instanceId: current.instanceId }, current) ? current : org;
}
