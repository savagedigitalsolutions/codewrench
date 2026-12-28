import type {
  ModelSelection,
  ServerSettings,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import * as Settings from "../serverSettings.ts";
import { qualificationBinding } from "./qualificationPolicy.ts";

type Input = {
  readonly attemptId: RunAttemptId;
  readonly runId: RunId;
  readonly threadId: ThreadId;
  readonly selection: ModelSelection;
};

const MAX_OBSERVATIONS = 100_000;

// Passive provenance only. A cached provider snapshot is not a fresh authentication
// handshake, resolved-model receipt, tool-loop proof or permission to dispatch.
export class RunAttemptObserver extends Context.Reference<{
  readonly capture: (input: Input) => Effect.Effect<void>;
}>("t3/routing/RunAttemptObserver", {
  defaultValue: () => ({ capture: () => Effect.void }),
}) {}

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const configuration = (settings: ServerSettings, input: Input) => ({
  instance: settings.providerInstances[input.selection.instanceId] ?? null,
  providers: settings.providers,
});

export const observerLive = Layer.effect(
  RunAttemptObserver,
  Effect.gen(function* () {
    const providers = yield* ProviderRegistry.ProviderRegistry;
    const settings = yield* Settings.ServerSettingsService;
    const sql = yield* SqlClient.SqlClient;
    const cachedCount = yield* Ref.make<number | null>(null);
    const writeLock = yield* Semaphore.make(1);

    const recordConflict = (
      input: Input,
      selection: string,
      binding: string | null,
      state: string,
    ) =>
      sql`UPDATE workbench_run_observations
        SET conflicted = 1
        WHERE attempt_id = ${input.attemptId}
          AND conflicted = 0
          AND (
            run_id != ${input.runId}
            OR thread_id != ${input.threadId}
            OR selection_json != ${selection}
            OR binding IS NOT ${binding}
            OR state != ${state}
          )`;

    const capture = Effect.fn("RunAttemptObserver.capture")(function* (input: Input) {
      if (input.selection.model.length > 256 || (input.selection.options?.length ?? 0) > 16) return;
      const selection = encode({
        ...input.selection,
        options: [...(input.selection.options ?? [])].sort((a, b) => a.id.localeCompare(b.id)),
      });
      if (selection.length > 8192) return;
      const before = yield* settings.getSettings;
      const snapshots = yield* providers.getProviders;
      const after = yield* settings.getSettings;
      const now = yield* Clock.currentTimeMillis;
      const provider = snapshots.find((p) => p.instanceId === input.selection.instanceId);
      const age = now - Date.parse(provider?.checkedAt ?? "");
      const config = configuration(before, input);
      const changed = before !== after && encode(config) !== encode(configuration(after, input));
      const fresh = Number.isFinite(age) && age >= 0 && age <= 300_000;
      const binding =
        provider && fresh && !changed
          ? qualificationBinding(provider, input.selection, config)
          : null;
      const state = changed
        ? "configuration_changed"
        : !fresh
          ? "snapshot_stale"
          : binding === null
            ? "identity_unverified"
            : "snapshot_only";
      // Never replace the first observation when an attempt is replayed. A changed
      // binding poisons that attempt instead of rewriting its historical identity.
      // Cache the row count lazily once per process so steady-state writes avoid a
      // per-insert full index scan (`SELECT count(*)`) while preserving the cap.
      yield* writeLock.withPermits(1)(
        Effect.gen(function* () {
          let count = yield* Ref.get(cachedCount);
          if (count === null) {
            const [row] = yield* sql<{ readonly count: number }>`
              SELECT count(*) AS count FROM workbench_run_observations`;
            count = Number(row?.count ?? 0);
            yield* Ref.set(cachedCount, count);
          }

          if (count < MAX_OBSERVATIONS) {
            const inserted = yield* Effect.uninterruptible(
              Effect.gen(function* () {
                const rows = yield* sql<{ readonly attempt_id: string }>`
                  INSERT INTO workbench_run_observations
                    (attempt_id,run_id,thread_id,instance_id,selection_json,observed_at,snapshot_checked_at,binding,state,conflicted)
                  VALUES
                    (${input.attemptId},${input.runId},${input.threadId},${input.selection.instanceId},${selection},${now},${provider?.checkedAt ?? null},${binding},${state},0)
                  ON CONFLICT(attempt_id) DO NOTHING
                  RETURNING attempt_id`;
                if (rows.length > 0) {
                  yield* Ref.set(cachedCount, count + 1);
                  return true;
                }
                return false;
              }),
            );
            if (inserted) return;
          }

          yield* recordConflict(input, selection, binding, state);
        }),
      );
    });
    return {
      capture: (input: Input) =>
        capture(input).pipe(
          Effect.timeout("1 second"),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning(
                  "Run provenance could not be recorded; automatic qualification remains unavailable",
                ),
          ),
        ),
    };
  }),
);
