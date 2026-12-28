import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Records whether a queued item's `provider_limit` hold came from an actual provider usage limit
 * (or an open/half-open usage-limit circuit), as opposed to a local-capacity deferral, retired or
 * unoffered model, account floor, or non-quota admission refusal. Circuit seeding on restart reads
 * this structured flag exclusively instead of matching error prose. Additive.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE director_items ADD COLUMN usage_limit_hold INTEGER NOT NULL DEFAULT 0`;
});
