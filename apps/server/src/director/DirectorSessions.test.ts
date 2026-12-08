import { assert, it } from "@effect/vitest";
import {
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  WS_METHODS,
  WsDirectorBoardRpcGroup,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type ServerProvider,
} from "@t3tools/contracts";
import { makeBoard, makeItem } from "@t3tools/shared/director2Fixtures";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as RpcGroup from "effect/unstable/rpc/RpcGroup";
import * as RpcTest from "effect/unstable/rpc/RpcTest";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import { v2PullRequestThread } from "../orchestration-v2/testkit/pullRequestFixtures.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import * as Sessions from "./DirectorSessions.ts";

const time = "2026-11-22T12:00:00.000Z";
const now = DateTime.makeUnsafe(time);
const shell = (
  name: string,
  fields: Partial<OrchestrationV2ThreadShell>,
): OrchestrationV2ThreadShell => ({
  ...v2PullRequestThread({
    id: ThreadId.make(name),
    projectId: ProjectId.make("project"),
    title: name,
    modelSelection: { instanceId: ProviderInstanceId.make("claude-2"), model: "Fable 5.2" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    pullRequests: [],
    latestUserMessageAt: null,
    createdAt: time,
    updatedAt: time,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
  }),
  createdBy: "agent",
  ...fields,
});

it.effect("serves both session RPCs, with owner scope, time groups and protected actions", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(time));
    const personal = shell("Personal", { createdBy: "user", status: "interrupted" });
    const finished = shell("Finished", { status: "completed" });
    const recentFinished = shell("TwoDaysAgo", {
      status: "completed",
      latestRunCompletedAt: DateTime.makeUnsafe("2026-11-20T03:00:00Z"),
    });
    const pinned = shell("Pinned", { status: "completed", pinnedAt: now });
    const waiting = shell("Waiting", {
      status: "running",
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("ask"),
        kind: "user_input",
        createdAt: now,
      },
    });
    const running = shell("Running", { status: "running", activeRunId: RunId.make("run") });
    const stale = shell("Old", {
      status: "completed",
      latestRunCompletedAt: DateTime.makeUnsafe("2026-11-15T11:59:59Z"),
    });
    const shells = [personal, finished, recentFinished, pinned, waiting, running, stale];
    const commands: string[] = [];
    const service = yield* Sessions.DirectorSessions.pipe(
      Effect.provide(
        Sessions.layer.pipe(
          Layer.provide(
            Layer.mock(Threads.ThreadManagementService)({
              getThreadShell: (id) => Effect.succeed(shells.find((s) => s.id === id) ?? null),
              getShellSnapshot: () =>
                Effect.succeed({
                  schemaVersion: 1,
                  snapshotSequence: 0,
                  archivedThreads: [],
                  threads: shells,
                }),
              dispatch: (cmd) =>
                Effect.sync(() => {
                  commands.push(cmd.type);
                  if (cmd.type === "thread.auto-settle") {
                    const i = shells.findIndex((s) => s.id === cmd.threadId);
                    shells[i] = { ...shells[i]!, settledOverride: "settled" };
                  }
                  if (cmd.type === "thread.auto-archive") {
                    const i = shells.findIndex((s) => s.id === cmd.threadId);
                    shells[i] = { ...shells[i]!, archivedAt: now };
                  }
                  return { sequence: 1, storedEvents: [] };
                }),
            }),
          ),
        ),
      ),
    );
    const item = makeItem({ threadId: running.id, laneAgentId: "editor" });
    const board = makeBoard({ items: [item] });
    const requests = Sessions.ownerRequests(service, Effect.succeed(board), Effect.succeed([]));
    const group = RpcGroup.make(
      ...Array.from(WsDirectorBoardRpcGroup.requests.values()).filter(
        (rpc) =>
          rpc._tag === WS_METHODS.directorSessionsList ||
          rpc._tag === WS_METHODS.directorSessionsAct,
      ),
    );
    const client = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        group.toLayer({
          [WS_METHODS.directorSessionsList]: requests.list,
          [WS_METHODS.directorSessionsAct]: requests.act,
        }),
      ),
    );
    const list = client[WS_METHODS.directorSessionsList];
    const act = client[WS_METHODS.directorSessionsAct];
    const agents = (yield* list({})).sessions;
    assert.deepEqual(
      agents.map((s) => s.threadId),
      [finished.id, recentFinished.id, pinned.id, waiting.id, running.id],
    );
    const all = (yield* list({ scope: "all" })).sessions;
    assert.deepInclude(all, {
      threadId: personal.id,
      title: "Personal",
      group: "stopped",
      startedBy: "you",
      agentId: null,
      itemId: null,
      lastActivity: time,
      pendingRequests: [],
      modelLabel: "Fable 5.2 on Claude 2",
    });
    assert.deepInclude(agents, {
      threadId: running.id,
      title: "Running",
      group: "running",
      startedBy: "agent",
      agentId: "editor",
      itemId: item.id,
      lastActivity: time,
      pendingRequests: [],
      modelLabel: "Fable 5.2 on Claude 2",
    });
    assert.equal(agents.find((s) => s.threadId === finished.id)?.group, "finished");
    assert.equal(agents.find((s) => s.threadId === recentFinished.id)?.group, "finished");
    assert.isUndefined(agents.find((s) => s.threadId === stale.id));
    assert.deepEqual(agents.find((s) => s.group === "waiting")?.pendingRequests, [
      "user_input (ask)",
    ]);
    assert.deepEqual(yield* act({ threadId: personal.id, action: "resume" }), { ok: true });
    for (const target of [pinned, waiting, running]) {
      for (const action of ["settle", "archive"] as const) {
        const error = yield* act({ threadId: target.id, action }).pipe(Effect.flip);
        assert.equal(error._tag, "DirectorBoardError");
        if (error._tag === "DirectorBoardError")
          assert.include(error.detail, "protected, busy or waiting");
      }
    }
    yield* act({ threadId: finished.id, action: "settle" });
    yield* act({ threadId: finished.id, action: "archive" });
    assert.deepEqual(commands, ["message.dispatch", "thread.auto-settle", "thread.auto-archive"]);
    const protectedSession = shell("Proposed plan", {
      status: "interrupted",
      hasActionableProposedPlan: true,
    });
    shells.push(protectedSession);
    const refused = yield* act({ threadId: protectedSession.id, action: "archive" }).pipe(
      Effect.flip,
    );
    assert.equal(refused._tag, "DirectorBoardError");
    if (refused._tag === "DirectorBoardError") assert.include(refused.detail, "protected");
    for (const target of [
      personal,
      shell("Failed", { status: "failed" }),
      shell("Restarted", { stoppedByRestart: true }),
    ]) {
      if (target !== personal) shells.push(target);
      const count = commands.length;
      const result = yield* act({ threadId: target.id, action: "archive" });
      assert.deepEqual(result, { ok: true });
      assert.deepEqual(commands.slice(count), ["thread.auto-settle", "thread.auto-archive"]);
      assert.isFalse(
        (yield* list({ scope: "all" })).sessions.some((s) => s.threadId === target.id),
      );
    }
  }).pipe(Effect.scoped),
);

it.effect("formats custom provider displayName, friendly model names, and effort labels", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(time));
    const claudeWork = ProviderInstanceId.make("claude-work");
    const codexTeam = ProviderInstanceId.make("codex-team");

    const customProviderShell = shell("CustomProvider", {
      status: "completed",
      providerInstanceId: claudeWork,
      modelSelection: {
        instanceId: claudeWork,
        model: "claude-sonnet-4-6",
        options: [{ id: "effort", value: "high" }],
      },
    });
    const xhighShell = shell("ReasoningXhigh", {
      status: "completed",
      providerInstanceId: codexTeam,
      modelSelection: {
        instanceId: codexTeam,
        model: "gpt-5.4",
        options: [{ id: "reasoningEffort", value: "xhigh" }],
      },
    });
    const ranOnShell = shell("RanOnItem", {
      status: "running",
      activeRunId: RunId.make("run-ran-on"),
      providerInstanceId: claudeWork,
      modelSelection: { instanceId: claudeWork, model: "claude-sonnet-4-6" },
    });
    const item = makeItem({
      threadId: ranOnShell.id,
      laneAgentId: "editor",
      ranOn: {
        modelName: "Claude Opus 4.7",
        accountName: "Claude Work",
        selection: {
          instanceId: claudeWork,
          model: "claude-opus-4-7",
          options: [{ id: "effort", value: "max" }],
        },
        reason: "lane",
        runId: RunId.make("run-ran-on"),
        at: time,
      },
    });

    const providers: ReadonlyArray<ServerProvider> = [
      {
        instanceId: claudeWork,
        displayName: "Claude Work",
        models: [
          {
            slug: "claude-sonnet-4-6",
            name: "Claude Sonnet 4.6",
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Effort",
                  type: "select",
                  options: [{ id: "high", label: "High" }],
                },
              ],
            },
          },
          {
            slug: "claude-opus-4-7",
            name: "Claude Opus 4.7",
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Effort",
                  type: "select",
                  options: [{ id: "max", label: "Max" }],
                },
              ],
            },
          },
        ],
      } as unknown as ServerProvider,
      {
        instanceId: codexTeam,
        displayName: "OpenAI Team",
        models: [{ slug: "gpt-5.4", name: "GPT-5.4" }],
      } as unknown as ServerProvider,
    ];

    const shells = [customProviderShell, xhighShell, ranOnShell];
    const service = yield* Sessions.DirectorSessions.pipe(
      Effect.provide(
        Sessions.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(Threads.ThreadManagementService)({
                getThreadShell: (id) => Effect.succeed(shells.find((s) => s.id === id) ?? null),
                getShellSnapshot: () =>
                  Effect.succeed({
                    schemaVersion: 1,
                    snapshotSequence: 0,
                    archivedThreads: [],
                    threads: shells,
                  }),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed(providers),
              }),
            ),
          ),
        ),
      ),
    );

    const { sessions } = yield* service.listForOwner(makeBoard({ items: [item] }), []);
    const byId = new Map(sessions.map((s) => [s.threadId, s.modelLabel]));
    assert.equal(byId.get(customProviderShell.id), "Claude Sonnet 4.6 · High on Claude Work");
    assert.equal(byId.get(xhighShell.id), "GPT-5.4 · Extra High on OpenAI Team");
    assert.equal(byId.get(ranOnShell.id), "Claude Opus 4.7 · Max on Claude Work");
  }),
);

it.effect(
  "limits personal session lookup and actions to an exact ID named in the invoking turn",
  () =>
    Effect.gen(function* () {
      const runId = RunId.make("director-turn");
      const caller = shell("director", { latestRunId: runId });
      const personal = shell("personal", { createdBy: "user", status: "interrupted" });
      const commands: string[] = [];
      let text = "Resume personal-other.";
      let author: "agent" | "user" = "user";
      const service = yield* Sessions.DirectorSessions.pipe(
        Effect.provide(
          Sessions.layer.pipe(
            Layer.provide(
              Layer.mock(Threads.ThreadManagementService)({
                getShellSnapshot: () =>
                  Effect.succeed({
                    schemaVersion: 1,
                    snapshotSequence: 0,
                    archivedThreads: [],
                    threads: [caller, personal],
                  }),
                getThreadShell: (id) =>
                  Effect.succeed([caller, personal].find((s) => s.id === id) ?? null),
                getThreadRecords: (id, fields, filter) => {
                  assert.equal(id, caller.id);
                  assert.deepEqual<Array<string>>([...fields], ["messages"]);
                  assert.deepEqual(filter, { messageRunIds: [runId], messageRoles: ["user"] });
                  const messages: OrchestrationV2ThreadProjection["messages"] = [
                    {
                      id: MessageId.make("prompt"),
                      threadId: id,
                      runId,
                      nodeId: null,
                      role: "user",
                      text,
                      createdBy: author,
                      creationSource: author === "user" ? "web" : "server",
                      attachments: [],
                      streaming: false,
                      createdAt: now,
                      updatedAt: now,
                    },
                  ];
                  return Effect.succeed({ messages } as OrchestrationV2ThreadProjection);
                },
                dispatch: (cmd) =>
                  Effect.sync(() => {
                    commands.push(cmd.type);
                    return { sequence: 1, storedEvents: [] };
                  }),
              }),
            ),
          ),
        ),
      );
      const board = makeBoard({});
      const lookup = () => service.list(board, caller.id, personal.id);
      const resume = () => service.act(board, caller.id, personal.id, "resume");
      assert.deepEqual(yield* lookup(), []);
      assert.equal((yield* resume().pipe(Effect.flip)).code, "invalid_request");
      text = "Resume personal.";
      author = "agent";
      assert.deepEqual(yield* lookup(), []);
      assert.equal((yield* resume().pipe(Effect.flip)).code, "invalid_request");
      author = "user";
      assert.deepEqual(
        (yield* service.list(board, caller.id)).map((s) => s.threadId),
        [caller.id],
      );
      assert.deepEqual(
        (yield* lookup()).map((s) => s.threadId),
        [personal.id],
      );
      const archiveError = yield* service
        .act(board, caller.id, personal.id, "archive")
        .pipe(Effect.flip);
      assert.include(archiveError.message, "Only finished sessions");
      yield* resume();
      assert.deepEqual(commands, ["message.dispatch"]);
    }),
);
