// @effect-diagnostics preferSchemaOverJson:off - predates the integration line; some uses sit inside SQL templates, where a next-line comment would become SQL.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  type ServerProvider,
  type ScheduledTaskUpsertInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as ProviderQuotaStore from "../provider/ProviderQuotaStore.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

export const now = "2026-10-26T10:00:00.000Z";
export const input: ScheduledTaskUpsertInput = {
  id: ScheduledTaskId.make("schedule"),
  title: "Email",
  prompt: "Review inbox",
  projectId: ProjectId.make("project"),
  threadId: null,
  enabled: true,
  schedule: { type: "interval", everyMs: 3_600_000 },
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
  runtimeMode: "full-access",
  interactionMode: "default",
};
export const harness = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const poll = yield* Ref.make(Effect.void);
  const dispatches = yield* Ref.make(0);
  const quota = yield* Ref.make<ProviderQuotaStore.QuotaEligibility>({
    blocked: true,
    resetAt: null,
  });
  // Per-account quota for the accounts a task can move to; "actual" reads `quota`.
  const accounts = yield* Ref.make<Record<string, ProviderQuotaStore.QuotaEligibility>>({});
  const inspected = yield* Ref.make<string[]>([]);
  const context = yield* Layer.build(
    ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeCrypto.layer,
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed(
              ["actual", "spare"].map((instanceId) => ({ instanceId }) as ServerProvider),
            ),
          }),
          Layer.mock(ProviderQuotaStore.ProviderQuotaStore)({
            inspect: (provider) =>
              Ref.update(inspected, (all) => [...all, provider.instanceId]).pipe(
                Effect.andThen(Ref.get(accounts)),
                Effect.flatMap((byId) =>
                  byId[provider.instanceId] === undefined
                    ? Ref.get(quota)
                    : Effect.succeed(byId[provider.instanceId]!),
                ),
              ),
          }),
          Layer.mock(AgentWorkspace.AgentWorkspace)({
            threadAgent: () => Effect.succeed(null),
            list: Effect.succeed([]),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({}),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: (request) =>
              Effect.gen(function* () {
                yield* Ref.update(dispatches, (n) => n + 1);
                const message = request.initialMessage!;
                const runId = `run:${message.messageId}`;
                yield* sql`INSERT INTO orchestration_v2_projection_messages
            (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
            VALUES (${message.messageId}, 'thread', ${runId}, NULL, 'user', 0, ${now}, ${now},
              ${JSON.stringify({ scheduledTaskId: message.scheduledTaskId })})`;
                yield* sql`INSERT INTO orchestration_v2_projection_runs
            (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json)
            VALUES (${runId}, 'thread', ${yield* Ref.get(dispatches)}, 'codex', NULL, 'running', ${now}, NULL, '{"providerInstanceId":"actual"}')`;
                return {} as never;
              }).pipe(Effect.orDie),
          }),
          Layer.succeed(Scheduler.Scheduler, {
            register: <E, R>(_name: string, effect: Effect.Effect<void, E, R>) =>
              Effect.gen(function* () {
                const env = yield* Effect.context<R>();
                yield* Ref.set(poll, effect.pipe(Effect.provideContext(env), Effect.orDie));
              }),
            open: Effect.void,
          }),
        ),
      ),
    ),
  );
  return {
    service: Context.get(context, ScheduledTaskService.ScheduledTaskService),
    poll: Ref.get(poll).pipe(Effect.flatten),
    dispatches,
    quota,
    accounts,
    inspected,
  };
});
