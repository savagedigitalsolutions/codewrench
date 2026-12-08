import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { migrationManifest, runMigrations } from "../Migrations.ts";
import agentDirector from "./086_AgentDirector.ts";
import routingOutcomeEvidence from "./087_RoutingOutcomeEvidence.ts";
import autoPilotAdvice from "./088_WorkbenchAutoPilotAdvice.ts";
import taskCompletions from "./089_WorkbenchTaskCompletions.ts";
import agentAccounts from "./090_WorkbenchAgentAccounts.ts";

/**
 * Ledgers that exist in the field, rebuilt from 84 with the migration bodies each line ran:
 * - live: the Linux server since 2026-10-24 16:00Z (85 was never recorded there; it is empty);
 * - live86: the Linux server before that (Director only);
 * - ui86/ui87: the Agents-tab line (ui87 is the Mac running desktop 97/98);
 * - ui88/ui89: that line's unreleased tip (dev servers only);
 * - main86: Auto-Pilot's own numbering on main, which has no Director.
 */
const sources = ["fresh", "live", "live86", "ui86", "ui87", "ui88", "ui89", "main86"] as const;
type Source = (typeof sources)[number];

// Every migration after 091 runs on top of each ledger, so the lists end at the latest id.
const LATEST = migrationManifest.length;
const idsFrom = (first: number) =>
  Array.from({ length: LATEST - first + 1 }, (_, index) => first + index);
const expectedRun: Record<Source, ReadonlyArray<number>> = {
  fresh: idsFrom(1),
  live: idsFrom(89),
  live86: idsFrom(87),
  ui86: idsFrom(87),
  ui87: idsFrom(88),
  ui88: idsFrom(89),
  ui89: idsFrom(90),
  main86: idsFrom(87),
};

const record = (id: number, name: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${id}, ${name})`;
  });

const buildLedger = (source: Source) =>
  Effect.gen(function* () {
    if (source === "fresh") return;
    yield* runMigrations({ toMigrationInclusive: 84 });
    if (source === "live" || source === "live86") {
      yield* agentDirector;
      yield* record(86, "AgentDirector");
      if (source === "live86") return;
      yield* routingOutcomeEvidence;
      yield* record(87, "RoutingOutcomeEvidence");
      yield* autoPilotAdvice;
      yield* record(88, "WorkbenchAutoPilotAdvice");
      return;
    }
    yield* routingOutcomeEvidence;
    yield* record(85, "RoutingOutcomeEvidence");
    if (source === "main86") {
      yield* autoPilotAdvice;
      yield* record(86, "WorkbenchAutoPilotAdvice");
      return;
    }
    yield* agentDirector;
    yield* record(86, "AgentDirector");
    if (source === "ui86") return;
    // The Agents-tab 87 was a no-op wherever 85 was already recorded.
    yield* record(87, "ReconcileRoutingOutcomeEvidence");
    if (source === "ui87") return;
    yield* taskCompletions;
    yield* record(88, "WorkbenchTaskCompletions");
    if (source === "ui88") return;
    yield* agentAccounts;
    yield* record(89, "WorkbenchAgentAccounts");
  });

const schemaOf = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ type: string; name: string; sql: string | null }>`
    SELECT type, name, sql FROM sqlite_master
    WHERE name NOT LIKE 'sqlite_%' AND name <> 'effect_sql_migrations'
    ORDER BY type, name
  `;
  return rows.map((row) => `${row.type} ${row.name}: ${row.sql ?? ""}`);
});

const freshSchema = Effect.gen(function* () {
  yield* runMigrations();
  return yield* schemaOf;
}).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));

it.effect.each(sources)("brings a %s database to the unified schema, keeping its data", (source) =>
  Effect.gen(function* () {
    const expectedSchema = yield* freshSchema;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* buildLedger(source);
      const hasDirector = source !== "fresh" && source !== "main86";
      if (hasDirector) {
        yield* sql`UPDATE agent_director SET revision = 7, config = '{"enabled":true,"agentId":"owner","excludedProjectIds":[],"maxRunsPerDay":12}'`;
        yield* sql`INSERT INTO agent_director_responsibilities VALUES ('task', 'worker', 1, NULL, 2)`;
      }
      if (source !== "fresh" && source !== "live86") {
        yield* sql`INSERT INTO workbench_routing_outcome_evidence VALUES ('attempt', 'verified_success', 'evidence', '2026-10-24T00:00:00Z')`;
      }
      // Each line's spelling of a conversation's own credential scope.
      const owner = source.startsWith("ui") ? "thread-secret:t1" : "secret-thread:t1";
      if (source !== "fresh") {
        yield* sql`INSERT INTO workbench_agent_secrets
          (id, agent_id, name, label, kind, created_at, updated_at, last_used_at, allowed_origins)
          VALUES ('secret:1', ${owner}, 'VOICE_KEY', 'Voice', 'api_key',
            '2026-10-24T00:00:00Z', '2026-10-24T00:00:00Z', NULL, '[]')`;
      }
      if (source === "ui88" || source === "ui89") {
        yield* sql`INSERT INTO workbench_task_completions (source_kind, source_id, completed_at) VALUES ('thread', 't1', '2026-10-24T01:00:00Z')`;
      }
      if (source === "ui89") {
        yield* sql`UPDATE workbench_agent_secrets SET use_policy = 'ask'`;
        yield* sql`INSERT INTO workbench_agent_secret_grants VALUES ('grant', 'secret:1', 'agent', 'a2', '2026-10-24T00:00:00Z')`;
      }

      assert.deepEqual(
        (yield* runMigrations()).map(([id]) => id),
        expectedRun[source],
      );
      assert.deepEqual(yield* schemaOf, expectedSchema);
      assert.deepEqual(yield* runMigrations(), []);

      const ledger = yield* sql<{ migration_id: number }>`
        SELECT migration_id FROM effect_sql_migrations WHERE migration_id >= 84 ORDER BY migration_id
      `;
      // Recorded rows are never rewritten; the live server's missing 85 stays missing.
      assert.deepEqual(
        ledger.map((row) => row.migration_id),
        source === "live" || source === "live86" ? [84, ...idsFrom(86)] : idsFrom(84),
      );

      const director = yield* sql<{ revision: number; agent_id: string | null }>`
        SELECT revision, json_extract(config, '$.agentId') AS agent_id FROM agent_director
      `;
      assert.equal(director.length, 1);
      assert.equal(director[0]?.revision, hasDirector ? 7 : 0);
      assert.equal(director[0]?.agent_id, hasDirector ? "owner" : null);
      const responsibilities = yield* sql<{ paused: number; failures: number }>`
        SELECT paused, failures FROM agent_director_responsibilities
      `;
      assert.deepEqual(responsibilities, hasDirector ? [{ paused: 1, failures: 2 }] : []);
      assert.deepEqual(yield* sql`SELECT * FROM workbench_routing_attempt_provenance`, []);
      if (source === "fresh") return;
      assert.equal(
        (yield* sql`SELECT * FROM workbench_routing_outcome_evidence`).length,
        source === "live86" ? 0 : 1,
      );
      const secrets = yield* sql<{ agent_id: string; use_policy: string }>`
        SELECT agent_id, use_policy FROM workbench_agent_secrets
      `;
      assert.deepEqual(secrets, [
        { agent_id: owner, use_policy: source === "ui89" ? "ask" : "always" },
      ]);
      assert.equal(
        (yield* sql`SELECT * FROM workbench_task_completions`).length,
        source === "ui88" || source === "ui89" ? 1 : 0,
      );
      assert.equal(
        (yield* sql`SELECT * FROM workbench_agent_secret_grants`).length,
        source === "ui89" ? 1 : 0,
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));
  }),
);
