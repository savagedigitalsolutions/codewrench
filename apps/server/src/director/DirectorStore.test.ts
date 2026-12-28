import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  ProviderInstanceId,
  type DirectorItemId,
  type DirectorWaitingOnYou,
  type OrgModelGuide,
  type WorkspaceAgent,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as Statement from "effect/unstable/sql/Statement";
import * as TestClock from "effect/testing/TestClock";

import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { boardHold, decide, LEASE_MS } from "./DirectorDecide.ts";
import { directorRunKey } from "./DirectorDispatch.ts";
import { STOP_CHECK_ROUND_3 } from "./DirectorPolicy.fixtures.ts";
import { stopTextHash } from "./DirectorPolicy.ts";
import * as DirectorStore from "./DirectorStore.ts";
import * as ModelGuide from "./ModelGuide.ts";

const time = "2026-10-30T09:00:00.000Z";
const agent = (id: string): WorkspaceAgent => ({
  profile: {
    id,
    name: id,
    description: "",
    instructions: "",
    color: "#ffffff",
    pinned: false,
    projectKey: "",
    runtimeMode: "inherit",
    modelSelection: null,
  },
  revision: 0,
  archive: null,
  recovery: { disposition: "ready", summary: "", blockers: [], verifiedAt: null, evidence: [] },
  memories: [],
  primaryThreadId: null,
  archivedAt: null,
  updatedAt: time,
});

const layer = DirectorStore.layer.pipe(
  Layer.provideMerge(AgentWorkspace.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(SqlitePersistenceMemory),
);

const setup = Effect.gen(function* () {
  yield* TestClock.setTime(Date.parse(time));
  const agents = yield* AgentWorkspace.AgentWorkspace;
  yield* agents.save({ agent: agent("writer"), expectedRevision: 0 });
  return yield* DirectorStore.DirectorStore;
});

const routine = {
  _tag: "item.create",
  title: "Check",
  spec: "Check",
  laneAgentId: "writer",
} as const;

const seedQuestions = (count: number) =>
  Effect.gen(function* () {
    const store = yield* DirectorStore.DirectorStore;
    yield* (yield* AgentWorkspace.AgentWorkspace).save({
      agent: agent("other"),
      expectedRevision: 0,
    });
    for (let i = 0; i < count; i++) {
      const { itemId } = yield* store.command(
        { ...routine, laneAgentId: i % 2 ? "other" : "writer" },
        "owner",
      );
      yield* store.escalate({
        itemId: itemId!,
        actor: "director",
        kind: i % 2 ? "allow" : "run_again",
        question: "Proceed?",
      });
    }
  });

describe("DirectorStore", () => {
  it.effect("reuses a persisted merge objective across filers without resetting a hold", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const target = "https://github.com/Org/Repo/pull/42";
      const merge = { kind: "pr_merged", target } as const;
      const request = { ...routine, acceptance: [merge] };
      const { itemId } = yield* store.command(request, "owner");
      yield* store.escalate({
        itemId: itemId!,
        actor: "owner",
        kind: "allow",
        question: "Proceed?",
      });
      yield* TestClock.adjust("4 days");
      const again = yield* Effect.gen(function* () {
        const restarted = yield* DirectorStore.DirectorStore;
        return yield* restarted.command(
          {
            ...routine,
            title: "Finish this PR",
            laneAgentId: null,
            acceptance: [
              { ...merge, target: "https://github.com/org/repo/pull/42/files?diff=split" },
            ],
          },
          "director",
        );
      }).pipe(Effect.provide(DirectorStore.layer));
      assert.equal(again.itemId, itemId);
      assert.lengthOf(again.board.items, 1);
      assert.equal(again.board.items[0]?.questionKind, "allow");
      assert.lengthOf((yield* store.eventsPage({ kindPrefix: "item.created" })).events, 1);

      const other = yield* store.command(
        { ...routine, acceptance: [{ ...merge, target: target + "0" }] },
        "director",
      );
      assert.notEqual(other.itemId, itemId);
      const extra = yield* store.command(
        { ...routine, acceptance: [merge, { kind: "owner_approval", target: "Owner" }] },
        "director",
      );
      assert.notEqual(extra.itemId, itemId);
      const conflict = yield* store
        .command({ _tag: "item.update", itemId: other.itemId!, acceptance: [merge] }, "director")
        .pipe(Effect.flip);
      assert.equal(conflict.reason, "invalid_state");
      yield* store.command({ _tag: "item.answer", itemId: itemId!, decision: "cancel" }, "owner");
      const blocked = yield* store.command(request, "director").pipe(Effect.flip);
      assert.equal(blocked.reason, "invalid_state");
      const retry = yield* store.command({ _tag: "item.retry", itemId: itemId! }, "owner");
      assert.equal(retry.board.items.find((i) => i.id === itemId)?.state, "queued");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("does not let a late planner or retry revive a cancelled outcome", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const initiativeId = (yield* store.command(
        { _tag: "initiative.create", title: "Outcome" },
        "owner",
      )).initiativeId!;
      const request = { ...routine, initiativeId };
      const { itemId } = yield* store.command(request, "director");
      yield* store.command(
        { _tag: "initiative.update", initiativeId, status: "cancelled" },
        "owner",
      );
      assert.equal(
        (yield* store.command(request, "director").pipe(Effect.flip)).reason,
        "invalid_state",
      );
      assert.equal(
        (yield* store.command({ _tag: "item.retry", itemId: itemId! }, "owner").pipe(Effect.flip))
          .reason,
        "invalid_state",
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("rejects a stale planner request after a board pause", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      yield* store.command({ ...routine, laneAgentId: null }, "owner");
      const state = yield* store.kernelState({ hostMemoryUsedPercent: null });
      const now = Date.parse(time);
      const actions = decide(state, { type: "changed" }, now);
      assert.isTrue(actions.some((a) => a.type === "planner"));
      yield* store.command({ _tag: "pause" }, "owner");
      assert.equal(
        (yield* store.applyActions(state, actions, now).pipe(Effect.flip)).reason,
        "conflict",
      );
      assert.isEmpty((yield* store.eventsPage({ kindPrefix: "planner.requested" })).events);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps parked retries on replay of the same model, job and dependencies", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      const dep = (yield* store.command(routine, "owner")).itemId!;
      const pin = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus-5-5" };
      for (const model of [null, pin]) {
        const itemId = (yield* store.command(
          { ...routine, model, jobKind: "review", dependsOn: [dep] },
          "owner",
        )).itemId!;
        yield* sql`UPDATE director_items SET attempts=2, handling_reason='final_failure' WHERE id=${itemId}`;
        for (const patch of [
          { model },
          { jobKind: "review" as const },
          { dependsOn: [dep, dep] },
        ]) {
          yield* store.command({ _tag: "item.update", itemId, ...patch }, "director");
          const item = (yield* store.inspectItem(itemId)).item;
          assert.equal(item.handlingReason, "final_failure");
          assert.equal(item.attempts, 2);
          if (model) assert.equal(item.model?.reason, "Owner chose this model for the item.");
        }
        yield* store.command(
          { _tag: "item.update", itemId, model: model ? null : pin },
          "director",
        );
        assert.equal((yield* store.inspectItem(itemId)).item.attempts, 0);
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect("requires current merge evidence and never withdraws an allow question", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      const itemId = (yield* store.command(
        {
          ...routine,
          acceptance: [{ kind: "pr_merged", target: "https://github.com/org/repo/pull/12" }],
        },
        "owner",
      )).itemId!;
      yield* sql`UPDATE director_items SET attempts=1 WHERE id=${itemId}`;
      const source = { itemId, reason: "Cleared" };
      const asked = yield* store.escalate({
        itemId,
        question: "Continue?",
        kind: "run_again",
        actor: "kernel",
      });
      assert.isFalse(yield* store.closeFromSource(source));
      assert.isFalse(
        yield* store.closeFromSource({ ...source, verifiedRevision: asked.revision - 1 }),
      );
      assert.isTrue(yield* store.closeFromSource({ ...source, verifiedRevision: asked.revision }));
      const other = (yield* store.command(routine, "owner")).itemId!;
      const gate = yield* store.escalate({
        itemId: other,
        question: "Permit?",
        kind: "allow",
        actor: "owner",
      });
      assert.isFalse(
        yield* store.closeFromSource({ ...source, itemId: other, verifiedRevision: gate.revision }),
      );
      assert.isFalse(yield* store.closeFromSource({ ...source, itemId: other }));
    }).pipe(Effect.provide(layer)),
  );

  it.effect("does not expose another lane's private objective through duplicate filing", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const request = {
        ...routine,
        acceptance: [{ kind: "pr_merged", target: "https://github.com/org/repo/pull/9" }],
      } as const;
      const { itemId } = yield* store.command({ ...request, laneAgentId: null }, "owner");
      const denied = yield* store
        .command(request, "director", { agentId: "writer", threadId: "wake" })
        .pipe(Effect.flip);
      assert.equal(denied.reason, "invalid_state");
      assert.notInclude(denied.message, itemId!);
      assert.lengthOf((yield* store.board).items, 1);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("rejects a stale dispatch after the owner pauses the board", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const { itemId } = yield* store.command(routine, "owner");
      const ready = yield* store.kernelState({ hostMemoryUsedPercent: null });
      const now = Date.parse(time);
      const actions = decide(ready, { type: "changed" }, now);
      assert.equal(actions[0]?.type, "dispatch");
      yield* store.command({ _tag: "pause" }, "owner");
      assert.equal(
        (yield* store.applyActions(ready, actions, now).pipe(Effect.flip)).reason,
        "conflict",
      );
      assert.equal((yield* store.inspectItem(itemId!)).item.state, "queued");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("replays 21528, 21530 and 21531 without creating routine items at fourteen", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      yield* seedQuestions(14);
      const filer = { agentId: "writer", threadId: "wake" };
      const before = yield* store.board;
      for (const [title, laneAgentId, priority] of [
        ["Review", "writer", "high"],
        ["Restore CI", "other", "high"],
        ["Follow up", "writer", "normal"],
      ] as const) {
        yield* store
          .command({ ...routine, title, laneAgentId, priority }, "director", filer)
          .pipe(Effect.result);
      }
      const after = yield* store.board;
      assert.equal(after.items.length - before.items.length, 0);
      assert.deepEqual(after.recentEvents, before.recentEvents);
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each([9, 10, 11, 14])(
    "checks own, cross and scout intake with %i open questions",
    (count) =>
      Effect.gen(function* () {
        const store = yield* setup;
        yield* seedQuestions(count);
        const filer = { agentId: "writer", threadId: "wake" };
        const filings = [
          store.command(routine, "director", filer),
          store.command({ ...routine, laneAgentId: "other" }, "director", filer),
          store.command(routine, "system"),
        ];
        for (const filing of filings) {
          if (count <= 10) assert.isOk((yield* filing).itemId);
          else assert.match((yield* filing.pipe(Effect.flip)).detail ?? "", /questions/);
        }
        assert.equal((yield* store.board).items.length, count + (count <= 10 ? 3 : 0));
      }).pipe(Effect.provide(layer)),
  );

  it.effect("serializes intake with escalation and releases at ten without bypassing budget", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      yield* seedQuestions(10);
      const id = (yield* store.command(routine, "owner")).itemId!;
      yield* store.command({ _tag: "board.update", dailyBudgetUsd: 1 }, "owner");
      yield* store.chargeTurn({
        runId: "wake",
        agentId: "writer",
        threadId: "wake",
        kind: "goal",
        usd: 1,
      });
      const [, filing] = yield* Effect.all(
        [
          store.escalate({
            itemId: id,
            actor: "director",
            kind: "run_again",
            question: "Proceed?",
          }),
          store.command(routine, "director").pipe(Effect.result),
        ],
        { concurrency: "unbounded" },
      );
      const board = yield* store.board;
      assert.equal(board.items.length, filing._tag === "Success" ? 12 : 11);
      if (filing._tag === "Success") {
        const events = board.recentEvents.toReversed();
        assert.isBelow(
          events.findIndex((e) => e.itemId === filing.success.itemId),
          events.findIndex((e) => e.kind === "item.escalated" && e.itemId === id),
        );
      } else assert.match(filing.failure.detail ?? "", /questions/);
      yield* store.command(routine, "system").pipe(Effect.flip);
      yield* store.command({ ...routine, priority: "urgent" }, "director");
      yield* store.command(routine, "system", undefined, "probe:site");
      yield* store.command({ _tag: "item.answer", itemId: id, decision: "retry" }, "owner");
      yield* store.command(routine, "system");
      assert.equal(
        boardHold(yield* store.kernelState({ hostMemoryUsedPercent: null })),
        "daily_budget",
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "closes folded Team Inbox questions on a dismissal only when the card was replied to",
    () =>
      Effect.gen(function* () {
        const store = yield* setup;
        const card = (
          id: string,
          repliedAt: string | null,
        ): NonNullable<DirectorWaitingOnYou["externalQuestions"]>[number] => ({
          id,
          lane: "inbox",
          question: `Question ${id}`,
          clientName: "Jamie Rivera",
          clientMessage: null,
          proposedReply: null,
          channel: "EMAIL",
          subject: null,
          urgent: repliedAt === null,
          portalUrl: "https://portal.example.test/inbox",
          createdAt: "2026-12-02T15:00:00.000Z",
          ageMinutes: 10,
          collapsedCount: 2,
          collapsedQuestionIds: [`${id}-older`],
          ...(repliedAt ? { repliedSinceAsked: { at: repliedAt, by: "Team Inbox" } } : {}),
        });
        yield* store.setWaitingOnYou({
          pullRequests: [],
          externalQuestions: [
            card("replied", "2026-12-02T16:00:00.000Z"),
            // A reply before the shown question (it answered an earlier one) does not count.
            card("older-reply", "2026-12-01T10:00:00.000Z"),
            card("waiting", null),
          ],
          deferred: [],
          caps: { perScan: 1, perDay: 1, open: 1 },
          scannedAt: time,
        });
        assert.deepEqual(yield* store.externalSiblingQuestionIds("replied"), ["replied-older"]);
        assert.deepEqual(yield* store.externalSiblingQuestionIds("older-reply"), []);
        assert.deepEqual(yield* store.externalSiblingQuestionIds("waiting"), []);
        assert.deepEqual(yield* store.externalSiblingQuestionIds("unknown"), []);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("opens wake-filed items in the filing thread until a worker run is attached", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const threadId = "director-worker:wake:weekly";
      const { itemId, board } = yield* store.command(
        {
          _tag: "item.create",
          title: "Review weekly report",
          spec: "Review it.",
          laneAgentId: "writer",
        },
        "director",
        { agentId: "writer", threadId },
      );
      assert.equal(board.items[0]?.threadId, threadId);
      const state = yield* store.kernelState({ hostMemoryUsedPercent: 40 });
      assert.isNull(state.items[0]?.threadId);
      yield* store.applyActions(
        state,
        decide(state, { type: "changed" }, Date.parse(time)),
        Date.parse(time),
      );
      yield* store.attachRun({ itemId: itemId!, threadId: "worker-run", runId: "run-1" });
      assert.equal((yield* store.board).items[0]?.threadId, "worker-run");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("gives every run after a run-again a run id that was never used", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const { itemId } = yield* store.command(
        {
          _tag: "item.create",
          title: "Draft a reply",
          spec: "Draft it; never send.",
          laneAgentId: "writer",
          maxAttempts: 2,
        },
        "director",
      );
      let now = Date.parse(time);
      const used: Array<string> = [];
      // Each round fails both attempts on the watchdog; Owner then runs it again.
      for (let round = 0; round < 3; round++) {
        for (let attempt = 1; attempt <= 2; attempt++) {
          const ready = yield* store.kernelState({ hostMemoryUsedPercent: 40 });
          const queued = ready.items.find((i) => i.id === itemId)!;
          const dispatched = decide(ready, { type: "changed" }, now);
          const dispatch = dispatched.find((a) => a.type === "dispatch");
          assert.ok(dispatch?.type === "dispatch", `round ${round} attempt ${attempt} dispatches`);
          assert.equal(dispatch.attempt, attempt);
          used.push(directorRunKey(queued, dispatch.attempt));
          yield* store.applyActions(ready, dispatched, now);
          yield* store.attachRun({
            itemId: itemId!,
            threadId: "thread-1",
            runId: `run-${used.length}`,
          });
          now += LEASE_MS;
          const stalled = yield* store.kernelState({ hostMemoryUsedPercent: 40 });
          yield* store.applyActions(stalled, decide(stalled, { type: "heartbeat" }, now), now);
          now += 2 * 60 * 60_000;
          yield* TestClock.setTime(now);
        }
        const asked = (yield* store.board).items.find((i) => i.id === itemId);
        assert.equal(asked?.handlingReason, "final_failure");
        const retried = yield* store.command({ _tag: "item.retry", itemId: itemId! }, "owner");
        assert.isNull(retried.board.items[0]?.lastError);
        assert.isUndefined(retried.board.items[0]?.handlingReason);
      }
      assert.deepEqual(used, ["1", "2", "r1:1", "r1:2", "r2:1", "r2:2"]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "runs an item from creation through dispatch, watchdog, Director triage and the owner's answer",
    () =>
      Effect.gen(function* () {
        const store = yield* setup;
        const created = yield* store.command(
          { _tag: "initiative.create", title: "Clear the correspondence backlog" },
          "owner",
        );
        const initiativeId = created.initiativeId!;
        const { itemId } = yield* store.command(
          {
            _tag: "item.create",
            initiativeId,
            title: "Answer the oldest five",
            spec: "Draft replies; never send.",
            laneAgentId: "writer",
            maxAttempts: 1,
          },
          "director",
        );
        const now = Date.parse(time);
        const state = yield* store.kernelState({ hostMemoryUsedPercent: 40 });
        const actions = decide(state, { type: "changed" }, now);
        assert.deepEqual(
          actions.map((a) => a.type),
          ["dispatch"],
        );
        yield* store.applyActions(state, actions, now);
        yield* store.attachRun({ itemId: itemId!, threadId: "thread-1", runId: "run-1" });

        yield* store.noteLiveRun(itemId!, "run-1", { step: "Checking Types", costUsd: 0.25 });
        const active = (yield* store.board).items.find((i) => i.id === itemId);
        assert.deepEqual(active?.liveRun, { step: "Checking Types", costUsd: 0.25 });
        assert.equal(active?.costUsd, 0);

        // The run stalls: the watchdog stops it and, at its last attempt, hands it to the Director.
        const later = now + LEASE_MS;
        const stalled = yield* store.kernelState({ hostMemoryUsedPercent: 40 });
        assert.equal(stalled.items[0]?.runId, "run-1");
        const watchdog = decide(stalled, { type: "heartbeat" }, later);
        assert.deepEqual(
          watchdog.map((a) => a.type),
          ["interrupt", "planner"],
        );
        yield* store.applyActions(stalled, watchdog, later);
        const board = yield* store.board;
        const item = board.items.find((i) => i.id === itemId);
        assert.equal(item?.handlingReason, "final_failure");
        assert.equal(item?.liveRun, undefined);
        assert.isNull(item?.questionKind);
        yield* store.escalate({
          itemId: itemId!,
          actor: "director",
          kind: "run_again",
          question: "Should we use the shorter draft?",
        });

        // "approve" does not answer a failure; "retry" does.
        const wrong = yield* store
          .command({ _tag: "item.answer", itemId: itemId!, decision: "approve" }, "owner")
          .pipe(Effect.flip);
        assert.equal(wrong.reason, "invalid_state");
        const answered = yield* store.command(
          { _tag: "item.answer", itemId: itemId!, decision: "retry" },
          "owner",
        );
        const retried = answered.board.items.find((i) => i.id === itemId);
        assert.equal(retried?.state, "queued");
        assert.equal(retried?.attempts, 0);
        assert.isNull(retried?.lastError);
        assert.isUndefined(retried?.handlingReason);

        const page = yield* store.eventsPage({ itemId: itemId! });
        assert.deepEqual(
          page.events.map((e) => e.kind),
          [
            "item.answered",
            "item.escalated",
            "planner.requested",
            "item.interrupt",
            "item.dispatch",
            "item.created",
          ],
        );
        assert.equal(page.nextBeforeSequence, null);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("refiles parked work with a fresh attempt budget and closes it only while parked", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const { itemId } = yield* store.command(
        {
          _tag: "item.create",
          title: "Review",
          spec: "Check the copy",
          laneAgentId: "writer",
          maxAttempts: 1,
        },
        "director",
      );
      const park = Effect.gen(function* () {
        const now = Date.parse(time);
        const ready = yield* store.kernelState({ hostMemoryUsedPercent: null });
        yield* store.applyActions(ready, decide(ready, { type: "changed" }, now), now);
        const running = yield* store.kernelState({ hostMemoryUsedPercent: null });
        yield* store.applyActions(
          running,
          decide(
            running,
            { type: "dispatch_failed", itemId: itemId!, detail: "Provider unavailable" },
            now,
          ),
          now,
        );
      });
      yield* park;
      const close = {
        _tag: "item.cancel",
        itemId: itemId!,
        note: "Covered by the replacement review.",
      } as const;
      const { board } = yield* store.command(
        { _tag: "item.update", itemId: itemId!, spec: "Check the revised copy" },
        "director",
      );
      assert.equal(board.items[0]?.attempts, 0);
      assert.isUndefined(board.items[0]?.handlingReason);
      assert.isNull(board.items[0]?.lastError);
      // Dispatching makes the item running; the Director cannot cancel a running item.
      const now = Date.parse(time);
      const ready = yield* store.kernelState({ hostMemoryUsedPercent: null });
      yield* store.applyActions(ready, decide(ready, { type: "changed" }, now), now);
      assert.equal(
        (yield* store.command(close, "director").pipe(Effect.flip)).reason,
        "invalid_state",
      );
      const running = yield* store.kernelState({ hostMemoryUsedPercent: null });
      yield* store.applyActions(
        running,
        decide(
          running,
          { type: "dispatch_failed", itemId: itemId!, detail: "Provider unavailable" },
          now,
        ),
        now,
      );
      const assigned = yield* store.command(
        {
          _tag: "item.reassign",
          itemId: itemId!,
          laneAgentId: "writer",
          handoffNote: "Read the revised draft first.",
        },
        "director",
      );
      assert.isUndefined(assigned.board.items[0]?.handlingReason);
      assert.equal(assigned.board.items[0]?.attempts, 0);
      yield* park;
      const closed = yield* store.command(close, "director");
      assert.equal(closed.board.items[0]?.state, "cancelled");
      assert.isUndefined(closed.board.items[0]?.handlingReason);
      assert.include(closed.board.recentEvents[0]!.summary, close.note);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("allows the Director to close a failed item with a note, but not without one", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      const { itemId } = yield* store.command(
        {
          _tag: "item.create",
          title: "Stale failed job",
          spec: "Superseded.",
          laneAgentId: "writer",
        },
        "director",
      );
      yield* sql`UPDATE director_items SET state = 'failed', last_error = 'Timed out weeks ago' WHERE id = ${itemId!}`;

      assert.equal(
        (yield* store
          .command({ _tag: "item.cancel", itemId: itemId! }, "director")
          .pipe(Effect.flip)).reason,
        "invalid_state",
      );

      const closed = yield* store.command(
        {
          _tag: "item.cancel",
          itemId: itemId!,
          note: "Superseded by newer work.",
        },
        "director",
      );
      assert.equal(closed.board.items.find((i) => i.id === itemId)?.state, "cancelled");
      assert.include(closed.board.recentEvents[0]!.summary, "Superseded by newer work.");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("clears an earlier attempt's diagnostic when verification succeeds", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const { itemId } = yield* store.command(
        {
          _tag: "item.create",
          title: "Review the draft",
          spec: "Read the draft",
          laneAgentId: "writer",
        },
        "owner",
      );
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE director_items SET state='verifying', attempts=2, last_error='Earlier draft missing' WHERE id=${itemId}`;
      const current = yield* store.kernelState({ hostMemoryUsedPercent: null });
      const now = Date.parse(time);
      const passed = decide(
        current,
        { type: "evidence_result", itemId: itemId!, verdict: "pass", detail: "Draft found" },
        now,
      );
      yield* store.applyActions(current, passed, now);
      assert.equal((yield* store.board).items[0]?.state, "done");
      assert.isNull((yield* store.board).items[0]?.lastError);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("refuses a stale kernel write instead of overwriting an owner change", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const { itemId } = yield* store.command(
        { _tag: "item.create", title: "Check the site", spec: "Look", laneAgentId: "writer" },
        "owner",
      );
      const now = Date.parse(time);
      const state = yield* store.kernelState({ hostMemoryUsedPercent: null });
      yield* store.command({ _tag: "item.cancel", itemId: itemId! }, "owner");
      const error = yield* store
        .applyActions(state, decide(state, { type: "changed" }, now), now)
        .pipe(Effect.flip);
      assert.equal(error.reason, "conflict");
      const board = yield* store.board;
      assert.equal(board.items.find((i) => i.id === itemId)?.state, "cancelled");
      // Nothing from the refused write reached the timeline.
      const page = yield* store.eventsPage({ itemId: itemId! });
      assert.deepEqual(
        page.events.map((e) => e.kind),
        ["item.cancelled", "item.created"],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("validates agents, dependencies and the fan-out cap", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const unknownAgent = yield* store
        .command({ _tag: "item.create", title: "x", spec: "x", laneAgentId: "nobody" }, "owner")
        .pipe(Effect.flip);
      assert.equal(unknownAgent.reason, "invalid_agent");
      const missingDep = yield* store
        .command(
          {
            _tag: "item.create",
            title: "x",
            spec: "x",
            dependsOn: ["item_none" as DirectorItemId],
          },
          "owner",
        )
        .pipe(Effect.flip);
      assert.equal(missingDep.reason, "invalid_dependency");
      const { itemId: parent } = yield* store.command(
        { _tag: "item.create", title: "parent", spec: "x" },
        "director",
      );
      for (let index = 0; index < 3; index++)
        yield* store.command(
          { _tag: "item.create", title: `helper ${index}`, spec: "x", parentItemId: parent },
          "worker",
        );
      const fourth = yield* store
        .command(
          { _tag: "item.create", title: "too many", spec: "x", parentItemId: parent },
          "worker",
        )
        .pipe(Effect.flip);
      assert.equal(fourth.reason, "fan_out_limit");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("updates waiting items, refuses dependency cycles, and re-asks after new wording", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const { itemId: first } = yield* store.command(
        { _tag: "item.create", title: "First", spec: "x", laneAgentId: "writer" },
        "director",
      );
      const { itemId: second } = yield* store.command(
        { _tag: "item.create", title: "Second", spec: "x", dependsOn: [first!] },
        "director",
      );
      const cycle = yield* store
        .command({ _tag: "item.update", itemId: first!, dependsOn: [second!] }, "director")
        .pipe(Effect.flip);
      assert.equal(cycle.reason, "invalid_dependency");

      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE director_items SET hard_stop_approved_at = ${time} WHERE id = ${first!}`;
      const updated = yield* store.command(
        { _tag: "item.update", itemId: first!, spec: "Now different", priority: "high" },
        "director",
      );
      const item = updated.board.items.find((i) => i.id === first);
      assert.equal(item?.spec, "Now different");
      assert.equal(item?.priority, "high");
      const state = yield* store.kernelState({ hostMemoryUsedPercent: null });
      assert.equal(state.items.find((i) => i.id === first)?.hardStopApprovedAt, null);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("Director reassignment preserves a question only the owner can answer", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const { itemId } = yield* store.command(
        { _tag: "item.create", title: "Draft", spec: "Draft", laneAgentId: "writer" },
        "owner",
      );
      yield* store.escalate({
        itemId: itemId!,
        question: "Run beyond the cap?",
        kind: "run_again",
        actor: "kernel",
      });
      yield* store.command(
        {
          _tag: "item.reassign",
          itemId: itemId!,
          laneAgentId: "writer",
          handoffNote: "The draft is in notes.md.",
        },
        "director",
      );
      const state = yield* store.kernelState({ hostMemoryUsedPercent: null });
      assert.equal(state.items[0]?.state, "needs_owner");
      assert.include(state.items[0]?.spec ?? "", "Department handoff:\nThe draft is in notes.md.");
      assert.equal(state.items[0]?.ownerApprovedAt, null);
      yield* store.command(
        { _tag: "item.reassign", itemId: itemId!, laneAgentId: "writer" },
        "owner",
      );
      assert.equal((yield* store.board).items[0]?.state, "queued");
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each(["confirm_done", "allow"] as const)(
    "handoff replaces the stale %s approval",
    (kind) =>
      Effect.gen(function* () {
        const store = yield* setup;
        const { itemId } = yield* store.command(
          { _tag: "item.create", title: "Review", spec: "Review the draft." },
          "owner",
        );
        yield* store.escalate({
          itemId: itemId!,
          question: "Approve the previous work?",
          kind,
          actor: "kernel",
        });
        const changed = yield* store.command(
          {
            _tag: "item.reassign",
            itemId: itemId!,
            laneAgentId: "writer",
            handoffNote: "Remove obsolete records.",
          },
          "director",
        );
        const item = changed.board.items.find((i) => i.id === itemId)!;
        assert.equal(item.questionKind, "run_again");
        assert.include(item.question!, "Remove obsolete records.");
        const staleApproval = yield* store
          .command({ _tag: "item.answer", itemId: itemId!, decision: "approve" }, "owner")
          .pipe(Effect.flip);
        assert.equal(staleApproval.reason, "invalid_state");
      }).pipe(Effect.provide(layer)),
  );

  it.effect("changed acceptance invalidates a pending completion approval", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const { itemId } = yield* store.command(
        { _tag: "item.create", title: "Draft", spec: "Draft" },
        "owner",
      );
      yield* store.escalate({
        itemId: itemId!,
        question: "Is it done?",
        kind: "confirm_done",
        actor: "kernel",
      });
      yield* store.command(
        {
          _tag: "item.update",
          itemId: itemId!,
          acceptance: [{ kind: "file", target: "/tmp/new-requirement" }],
        },
        "director",
      );
      const denied = yield* store
        .command({ _tag: "item.answer", itemId: itemId!, decision: "approve" }, "owner")
        .pipe(Effect.flip);
      assert.equal(denied.reason, "invalid_state");
      assert.equal((yield* store.board).items[0]?.questionKind, "run_again");
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "turns down a pr_merged line that is not a pull request link, with the right form",
    () =>
      Effect.gen(function* () {
        const store = yield* setup;
        const sentence = [
          { kind: "pr_merged" as const, target: "acme-portal PR that adds the 409 error code" },
        ];
        const created = yield* store
          .command(
            {
              _tag: "item.create",
              title: "Fix",
              spec: "Fix it.",
              laneAgentId: "writer",
              acceptance: sentence,
            },
            "director",
          )
          .pipe(Effect.flip);
        assert.equal(created.reason, "invalid_evidence");
        assert.include(created.message, "https://github.com/<owner>/<repo>/pull/<number>");
        const { itemId } = yield* store.command(
          {
            _tag: "item.create",
            title: "Fix",
            spec: "Fix it.",
            laneAgentId: "writer",
            acceptance: [{ kind: "pr_merged", target: "https://github.com/o/r/pull/12" }],
          },
          "director",
        );
        const updated = yield* store
          .command({ _tag: "item.update", itemId: itemId!, acceptance: sentence }, "director")
          .pipe(Effect.flip);
        assert.equal(updated.reason, "invalid_evidence");
      }).pipe(Effect.provide(layer)),
  );

  it.effect("corrects only the acceptance of an item in verifying", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const { itemId } = yield* store.command(
        {
          _tag: "item.create",
          title: "Fix",
          spec: "Fix it.",
          laneAgentId: "writer",
          acceptance: [{ kind: "file", target: "/tmp/a.md" }],
        },
        "director",
      );
      const id = itemId!;
      const now = Date.parse(time);
      for (const wake of [
        { type: "changed" } as const,
        { type: "worker_done", itemId: id, runId: null } as const,
      ]) {
        const state = yield* store.kernelState({ hostMemoryUsedPercent: null });
        yield* store.applyActions(state, decide(state, wake, now), now);
      }
      assert.equal((yield* store.board).items.find((item) => item.id === id)?.state, "verifying");
      const spec = yield* store
        .command({ _tag: "item.update", itemId: id, spec: "Something else." }, "director")
        .pipe(Effect.flip);
      assert.equal(spec.reason, "invalid_state");
      assert.include(spec.message, "only its acceptance can be corrected");
      const fixed = [{ kind: "pr_merged" as const, target: "https://github.com/o/r/pull/3281" }];
      yield* store.command({ _tag: "item.update", itemId: id, acceptance: fixed }, "director");
      const item = (yield* store.board).items.find((candidate) => candidate.id === id)!;
      assert.equal(item.state, "verifying");
      assert.deepEqual(item.acceptance, fixed);
      assert.equal(item.spec, "Fix it.");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("pages the timeline, records spend, and keeps limits and pause on the board", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      yield* store.command(
        { _tag: "board.update", globalConcurrency: 2, dailyBudgetUsd: 5 },
        "owner",
      );
      yield* store.command({ _tag: "lane.update", agentId: "writer", dailyCapUsd: 1 }, "owner");
      yield* store.command({ _tag: "pause", reason: "Weekend" }, "owner");
      const { itemId } = yield* store.command(
        { _tag: "item.create", title: "Spend", spec: "x", laneAgentId: "writer" },
        "owner",
      );
      const now = Date.parse(time);
      const state = yield* store.kernelState({ hostMemoryUsedPercent: null });
      yield* store.applyActions(state, [{ type: "charge", itemId: itemId!, usd: 0.75 }], now);
      const board = yield* store.board;
      assert.equal(board.paused, true);
      assert.equal(board.limits.globalConcurrency, 2);
      assert.equal(board.spentTodayUsd, 0.75);
      assert.equal(board.lanes[0]?.spentTodayUsd, 0.75);
      assert.equal(board.items.find((i) => i.id === itemId)?.costUsd, 0.75);

      const first = yield* store.eventsPage({ limit: 2 });
      assert.equal(first.events.length, 2);
      assert.isNotNull(first.nextBeforeSequence);
      const rest = yield* store.eventsPage({ beforeSequence: first.nextBeforeSequence! });
      assert.equal(rest.events.length, 3);
      const boardEvents = yield* store.eventsPage({ kindPrefix: "board." });
      assert.deepEqual(
        boardEvents.events.map((e) => e.kind),
        ["board.paused", "board.updated"],
      );
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM director_events`.pipe(Effect.flip);
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "observes review report 26366 only after commit without attributing a provider tool or renewing the lease",
    () => {
      const observations: unknown[] = [];
      const logger = Logger.make(({ message }) => {
        if (Array.isArray(message) && message[0] === "director.review-tool")
          observations.push(message[1]);
      });
      return Effect.gen(function* () {
        const store = yield* setup;
        const { itemId } = yield* store.command(routine, "director");
        const report = store.workerReport({
          itemId: itemId!,
          summary: "private summary",
          needsOwner: null,
        });
        yield* report.pipe(Effect.flip);
        assert.deepEqual(observations, []);
        const state = store.kernelState({ hostMemoryUsedPercent: 40 });
        const queued = yield* state;
        const now = Date.parse(time);
        yield* store.applyActions(queued, decide(queued, { type: "changed" }, now), now);
        yield* store.attachRun({ itemId: itemId!, threadId: "thread", runId: "run-control" });
        const before = (yield* state).items;
        yield* TestClock.adjust("1 minute");
        yield* report;
        assert.deepEqual((yield* state).items, before);
        const events = (yield* store.eventsPage({ itemId: itemId! })).events;
        assert.lengthOf(
          events.filter((event) => event.kind === "item.reported"),
          1,
        );
        assert.deepEqual(observations, [
          {
            stage: "item.reported",
            itemId,
            boardRunId: "run-control",
            boardAttempt: 1,
            attemptId: null,
            toolUseId: null,
          },
        ]);
      }).pipe(Effect.provide(Layer.merge(layer, Logger.layer([logger]))));
    },
  );

  it.effect(
    "keeps a worker's question until Owner answers, and gives the next run his answer",
    () =>
      Effect.gen(function* () {
        const store = yield* setup;
        const { itemId } = yield* store.command(
          {
            _tag: "item.create",
            title: "Draft a reply for Sasha",
            spec: "Draft it; never send.",
            laneAgentId: "writer",
          },
          "director",
        );
        const now = Date.parse(time);
        const state = yield* store.kernelState({ hostMemoryUsedPercent: 40 });
        yield* store.applyActions(state, decide(state, { type: "changed" }, now), now);
        yield* store.attachRun({ itemId: itemId!, threadId: "thread-1", runId: "run-1" });
        yield* store.workerReport({
          itemId: itemId!,
          summary: "Both drafts are ready.",
          needsOwner: "Does the promo cover the balance?",
          choices: ["Yes: release and send draft A", "No: send draft B"],
        });
        const running = yield* store.kernelState({ hostMemoryUsedPercent: 40 });
        const finished = decide(
          running,
          { type: "run_finished", itemId: itemId!, runId: "run-1", outcome: "completed" },
          now,
        );
        yield* store.applyActions(running, finished, now);
        const asked = (yield* store.board).items.find((i) => i.id === itemId);
        assert.equal(asked?.state, "needs_owner");
        assert.deepEqual(asked?.questionChoices, [
          "Yes: release and send draft A",
          "No: send draft B",
        ]);

        yield* store.command(
          {
            _tag: "item.answer",
            itemId: itemId!,
            decision: "retry",
            note: "No: send draft B",
          },
          "owner",
        );
        const queued = (yield* store.kernelState({ hostMemoryUsedPercent: 40 })).items.find(
          (i) => i.id === itemId,
        );
        assert.equal(queued?.state, "queued");
        assert.isUndefined(queued?.questionChoices);
        assert.equal(
          queued?.ownerAnswer,
          "Owner was asked: Does the promo cover the balance?\nHe answered: No: send draft B",
        );
        // Owner answered and the work resumed: the scout clearing its source does not undo that.
        assert.isFalse(
          yield* store.closeFromSource({ itemId: itemId!, reason: "the lead is gone." }),
        );
        const resumed = (yield* store.board).items.find((i) => i.id === itemId);
        assert.equal(resumed?.state, "queued");
      }).pipe(Effect.provide(layer)),
  );

  it.effect("closes waiting work when its source clears and withdraws the question", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      const create = (title: string) =>
        store
          .command(
            { _tag: "item.create", title, spec: "Fix it.", laneAgentId: "writer" },
            "director",
          )
          .pipe(Effect.map((result) => result.itemId!));
      const ran = yield* create("Fix the failing check");
      const never = yield* create("Draft a reply for Sasha");
      const running = yield* create("Already running");
      yield* sql`UPDATE director_items SET attempts = 1 WHERE id = ${ran}`;
      for (const itemId of [ran, never])
        yield* store.escalate({
          itemId,
          question: "Run it again, or cancel it?",
          kind: "run_again",
          actor: "kernel",
        });
      yield* sql`UPDATE director_items SET state = 'running' WHERE id = ${running}`;

      assert.isTrue(yield* store.closeFromSource({ itemId: ran, reason: "the check is green." }));
      assert.isTrue(yield* store.closeFromSource({ itemId: never, reason: "the lead is gone." }));
      // Repeating it changes nothing, and running work is left to finish.
      assert.isFalse(yield* store.closeFromSource({ itemId: ran, reason: "the check is green." }));
      assert.isFalse(yield* store.closeFromSource({ itemId: running, reason: "gone." }));

      const board = yield* store.board;
      const done = board.items.find((i) => i.id === ran);
      assert.equal(done?.state, "done");
      assert.isNull(done?.question);
      assert.equal(board.items.find((i) => i.id === never)?.state, "cancelled");
      assert.equal(board.items.find((i) => i.id === running)?.state, "running");
      const events = yield* sql<{ summary: string; detail_json: string }>`
        SELECT summary, detail_json FROM director_events
        WHERE kind = 'item.source_cleared' AND item_id = ${ran}`;
      assert.lengthOf(events, 1);
      assert.include(events[0]!.summary, "Its question to you was withdrawn.");
      assert.include(events[0]!.detail_json, "Run it again, or cancel it?");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps a department's questions hold out of hold_reason, for an older server", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const { itemId } = yield* store.command(
        { _tag: "item.create", title: "Draft a post", spec: "Draft it.", laneAgentId: "writer" },
        "director",
      );
      const now = Date.parse(time);
      const state = yield* store.kernelState({ hostMemoryUsedPercent: null });
      yield* store.applyActions(
        state,
        [{ type: "hold", itemId: itemId!, reason: "questions_waiting" }],
        now,
      );
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ hold_reason: string | null; questions_hold: number }>`
        SELECT hold_reason, questions_hold FROM director_items WHERE id = ${itemId!}`;
      assert.deepEqual(rows[0], { hold_reason: null, questions_hold: 1 });
      const held = yield* store.kernelState({ hostMemoryUsedPercent: null });
      assert.equal(held.items[0]?.holdReason, "questions_waiting");
      const shown = (yield* store.board).items[0];
      assert.isNull(shown?.holdReason);
      assert.isTrue(shown?.questionsHold);
      yield* store.applyActions(held, [{ type: "hold", itemId: itemId!, reason: null }], now);
      const cleared = yield* sql<{ hold_reason: string | null; questions_hold: number }>`
        SELECT hold_reason, questions_hold FROM director_items WHERE id = ${itemId!}`;
      assert.deepEqual(cleared[0], { hold_reason: null, questions_hold: 0 });
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "persists usage_limit_hold only for usage-limit provider_limit holds and clears it when holds end",
    () =>
      Effect.gen(function* () {
        const store = yield* setup;
        const { itemId } = yield* store.command(
          { _tag: "item.create", title: "Usage hold item", spec: "Run it.", laneAgentId: "writer" },
          "director",
        );
        const now = Date.parse(time);
        const sql = yield* SqlClient.SqlClient;
        const readRow = () =>
          sql<{ hold_reason: string | null; usage_limit_hold: number }>`
          SELECT hold_reason, usage_limit_hold FROM director_items WHERE id = ${itemId!}`;

        // Non-usage provider_limit requeue records usage_limit_hold = 0.
        const s0 = yield* store.kernelState({ hostMemoryUsedPercent: null });
        yield* store.applyActions(
          s0,
          [
            {
              type: "requeue",
              reason: "provider_limit",
              itemId: itemId!,
              nextAttemptAt: "2026-10-30T13:00:00.000Z",
              error: "Local inference is busy.",
              providerLimit: true,
              usageLimit: false,
            },
          ],
          now,
        );
        assert.deepEqual((yield* readRow())[0], {
          hold_reason: "provider_limit",
          usage_limit_hold: 0,
        });
        const s1 = yield* store.kernelState({ hostMemoryUsedPercent: null });
        assert.isUndefined(s1.items[0]?.usageLimitHold);

        // True usage_limit requeue records usage_limit_hold = 1 and stays out of publicItem.
        yield* store.applyActions(
          s1,
          [
            {
              type: "requeue",
              reason: "provider_limit",
              itemId: itemId!,
              nextAttemptAt: "2026-10-30T14:00:00.000Z",
              error: "Usage limit reached.",
              providerLimit: true,
              usageLimit: true,
            },
          ],
          now,
        );
        assert.deepEqual((yield* readRow())[0], {
          hold_reason: "provider_limit",
          usage_limit_hold: 1,
        });
        const s2 = yield* store.kernelState({ hostMemoryUsedPercent: null });
        assert.isTrue(s2.items[0]?.usageLimitHold);
        assert.isFalse("usageLimitHold" in ((yield* store.board).items[0] ?? {}));

        // Clearing the hold clears usage_limit_hold back to 0.
        yield* store.applyActions(s2, [{ type: "hold", itemId: itemId!, reason: null }], now);
        assert.deepEqual((yield* readRow())[0], { hold_reason: null, usage_limit_hold: 0 });
      }).pipe(Effect.provide(layer)),
  );

  describe("stale stop checks (2026-11-27)", () => {
    // Files an item and lets the kernel park it at the stop check.
    const stopped = (title: string, spec = "x") =>
      Effect.gen(function* () {
        const store = yield* DirectorStore.DirectorStore;
        const { itemId } = yield* store.command(
          { _tag: "item.create", title, spec, laneAgentId: "writer" },
          "director",
        );
        const now = Date.parse(time);
        const state = yield* store.kernelState({ hostMemoryUsedPercent: null });
        yield* store.applyActions(state, decide(state, { type: "changed" }, now), now);
        const item = (yield* store.board).items.find((i) => i.id === itemId)!;
        assert.equal(item.state, "needs_owner");
        assert.equal(item.questionKind, "allow");
        return itemId!;
      });
    // Stands in for a narrower matcher: the stored wording changes without an item_update.
    const reword = (itemId: DirectorItemId, title: string) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE director_items SET title = ${title} WHERE id = ${itemId}`;
      });
    const stopEvents = (itemId: DirectorItemId) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ actor: string; summary: string; detail_json: string }>`
          SELECT actor, summary, detail_json FROM director_events
          WHERE kind = 'item.stop_cleared' AND item_id = ${itemId}`;
      });

    it.effect("puts a stop the check no longer matches back in the queue, once", () =>
      Effect.gen(function* () {
        const store = yield* setup;
        const itemId = yield* stopped("Email the client the estimate");
        yield* reword(itemId, "Check the estimate total against the package price");
        assert.deepEqual(yield* store.clearStaleStops, [itemId]);
        const item = (yield* store.kernelState({ hostMemoryUsedPercent: null })).items.find(
          (i) => i.id === itemId,
        )!;
        assert.equal(item.state, "queued");
        assert.isNull(item.question);
        assert.isNull(item.questionKind);
        assert.isNull(item.lastError);
        // Nothing is approved for Owner: the kernel checks the wording again before it starts.
        assert.isNull(item.ownerApprovedAt);
        assert.isNull(item.hardStopApprovedAt);
        const events = yield* stopEvents(itemId);
        assert.lengthOf(events, 1);
        assert.equal(events[0]!.actor, "system");
        assert.include(events[0]!.summary, itemId);
        assert.include(events[0]!.summary, "the stop check no longer matches its title and spec");
        assert.include(events[0]!.detail_json, "send a message to a client");
        assert.deepEqual(yield* store.clearStaleStops, []);
        assert.lengthOf(yield* stopEvents(itemId), 1);
      }).pipe(Effect.provide(layer)),
    );

    it.effect("requeues the round 3 false stops of 2026-12-01 once the check clears them", () =>
      Effect.gen(function* () {
        const store = yield* setup;
        const sql = yield* SqlClient.SqlClient;
        const ids: DirectorItemId[] = [];
        // Each item was parked by an older check; its stored text is the board's, word for word.
        for (const fixture of STOP_CHECK_ROUND_3) {
          const itemId = yield* stopped("Email the client the estimate");
          yield* sql`UPDATE director_items
            SET title = ${fixture.title}, spec = ${fixture.spec} WHERE id = ${itemId}`;
          ids.push(itemId);
        }
        assert.deepEqual([...(yield* store.clearStaleStops)].toSorted(), ids.toSorted());
        const items = (yield* store.kernelState({ hostMemoryUsedPercent: null })).items;
        for (const itemId of ids) {
          const item = items.find((i) => i.id === itemId)!;
          assert.equal(item.state, "queued");
          assert.isNull(item.hardStopApprovedAt);
          assert.lengthOf(yield* stopEvents(itemId), 1);
        }
      }).pipe(Effect.provide(layer)),
    );

    it.effect("leaves a stop whose wording still matches", () =>
      Effect.gen(function* () {
        const store = yield* setup;
        const itemId = yield* stopped("Email the client the estimate");
        assert.deepEqual(yield* store.clearStaleStops, []);
        assert.equal((yield* store.board).items.find((i) => i.id === itemId)?.state, "needs_owner");
      }).pipe(Effect.provide(layer)),
    );

    it.effect("never withdraws a question an agent asked with escalate", () =>
      Effect.gen(function* () {
        const store = yield* setup;
        const { itemId } = yield* store.command(
          { _tag: "item.create", title: "Check the estimate total", spec: "x" },
          "director",
        );
        yield* store.escalate({
          itemId: itemId!,
          question: "Should this go ahead?",
          kind: "allow",
          actor: "director",
        });
        // A kernel stop followed by an agent's own question keeps the agent's question too.
        const later = yield* stopped("Email the client the estimate");
        yield* reword(later, "Check the estimate total");
        // An agent's escalate on waiting work is written as this event (the MCP door).
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO director_events (at, kind, actor, item_id, summary, detail_json)
          VALUES (${time}, 'item.escalated', 'director', ${later}, 'asked', '{"kind":"allow"}')`;
        assert.deepEqual(yield* store.clearStaleStops, []);
        const board = yield* store.board;
        assert.equal(board.items.find((i) => i.id === itemId)?.state, "needs_owner");
        assert.equal(board.items.find((i) => i.id === later)?.state, "needs_owner");
      }).pipe(Effect.provide(layer)),
    );

    it.effect("leaves a stop Owner approved or answered", () =>
      Effect.gen(function* () {
        const store = yield* setup;
        const sql = yield* SqlClient.SqlClient;
        const approved = yield* stopped("Email the client the estimate");
        const noted = yield* stopped("Text the couple the gallery link");
        const refused = yield* stopped("Send the lead the brochure");
        for (const itemId of [approved, noted, refused])
          yield* reword(itemId, "Check the estimate total");
        yield* sql`UPDATE director_items SET hard_stop_approved_at = ${time} WHERE id = ${approved}`;
        yield* sql`UPDATE director_items SET owner_answer = 'Hold this one.' WHERE id = ${noted}`;
        yield* sql`INSERT INTO director_events (at, kind, actor, item_id, summary, detail_json)
          VALUES (${time}, 'item.answered', 'owner', ${refused}, 'No',
            '{"decision":"cancel","kind":"allow","note":null}')`;
        assert.deepEqual(yield* store.clearStaleStops, []);
        const board = yield* store.board;
        for (const itemId of [approved, noted, refused])
          assert.equal(board.items.find((i) => i.id === itemId)?.state, "needs_owner");
      }).pipe(Effect.provide(layer)),
    );

    it.effect("a second read is kept only for the text it read, and a clear one requeues", () =>
      Effect.gen(function* () {
        const store = yield* setup;
        const itemId = yield* stopped("Email the client the estimate");
        const item = () =>
          store
            .kernelState({ hostMemoryUsedPercent: null })
            .pipe(Effect.map((state) => state.items.find((i) => i.id === itemId)!));
        const read = (textHash: string) => ({
          verdict: "clear" as const,
          rule: "send a message to a client",
          evidence: "Email the client",
          reason: "It only checks the total.",
          model: "claude-fable-5-2",
          textHash,
          at: time,
        });
        // A read of older wording does not count for the job as it reads now.
        assert.isFalse(
          yield* store.recordStopSecondRead({
            itemId,
            read: read(stopTextHash({ title: "Old", spec: "x" })),
          }),
        );
        assert.equal((yield* item()).state, "needs_owner");
        assert.isTrue(
          yield* store.recordStopSecondRead({ itemId, read: read(stopTextHash(yield* item())) }),
        );
        const cleared = yield* item();
        assert.equal(cleared.state, "queued");
        assert.equal(cleared.stopSecondRead?.reason, "It only checks the total.");
        const sql = yield* SqlClient.SqlClient;
        const events = yield* sql<{ summary: string }>`
          SELECT summary FROM director_events
          WHERE kind = 'item.stop_second_read' AND item_id = ${itemId}`;
        assert.lengthOf(events, 1);
        assert.include(
          events[0]!.summary,
          "the second read cleared it to run: It only checks the total.",
        );
      }).pipe(Effect.provide(layer)),
    );

    it.effect("a second read that kept the stop is final: a later clear is not recorded", () =>
      Effect.gen(function* () {
        const store = yield* setup;
        const itemId = yield* stopped("Email the client the estimate");
        const item = () =>
          store
            .kernelState({ hostMemoryUsedPercent: null })
            .pipe(Effect.map((state) => state.items.find((i) => i.id === itemId)!));
        const read = (verdict: "clear" | "stop", textHash: string) => ({
          verdict,
          rule: "send a message to a client",
          evidence: "Email the client",
          reason: verdict,
          model: "claude-fable-5-2",
          textHash,
          at: time,
        });
        const hash = stopTextHash(yield* item());
        assert.isTrue(yield* store.recordStopSecondRead({ itemId, read: read("stop", hash) }));
        assert.isFalse(yield* store.recordStopSecondRead({ itemId, read: read("clear", hash) }));
        const after = yield* item();
        assert.equal(after.state, "needs_owner");
        assert.equal(after.stopSecondRead?.verdict, "stop");
      }).pipe(Effect.provide(layer)),
    );

    it.effect(
      "allows a fresh clear read after a stop when the item text or an active standing rule changes",
      () =>
        Effect.gen(function* () {
          const store = yield* setup;
          const itemId = yield* stopped("Email the client the estimate");
          const getItem = () =>
            store
              .kernelState({ hostMemoryUsedPercent: null })
              .pipe(Effect.map((state) => state.items.find((i) => i.id === itemId)!));
          const read = (verdict: "clear" | "stop", textHash: string) => ({
            verdict,
            rule: "send a message to a client",
            evidence: "Send the editors a note",
            reason: verdict,
            model: "claude-fable-5-2",
            textHash,
            at: time,
          });
          const hash1 = stopTextHash(yield* getItem());
          assert.isTrue(yield* store.recordStopSecondRead({ itemId, read: read("stop", hash1) }));

          // Adding an active standing rule for the item's lane changes the effective textHash.
          yield* store.command(
            {
              _tag: "rule.create",
              scope: "lane",
              laneAgentId: "writer",
              ruleText: "Internal CRM Team Chat notes to editors are approved.",
            },
            "owner",
          );
          const hash2 = stopTextHash(yield* getItem(), [
            "Internal CRM Team Chat notes to editors are approved.",
          ]);
          assert.notEqual(hash2, hash1);
          assert.isTrue(yield* store.recordStopSecondRead({ itemId, read: read("clear", hash2) }));
          const cleared = yield* getItem();
          assert.equal(cleared.state, "queued");
          assert.isNull(cleared.question);
          assert.equal(cleared.stopSecondRead?.verdict, "clear");
          assert.equal(cleared.stopSecondRead?.textHash, hash2);
        }).pipe(Effect.provide(layer)),
    );

    it.effect("item_update that rewords a stop out of the check puts it back in the queue", () =>
      Effect.gen(function* () {
        const store = yield* setup;
        const itemId = yield* stopped("Email the client the estimate");
        const still = yield* store.command(
          { _tag: "item.update", itemId, title: "Email the couple the estimate" },
          "director",
        );
        assert.equal(still.board.items.find((i) => i.id === itemId)?.state, "needs_owner");
        assert.lengthOf(yield* stopEvents(itemId), 0);
        // A priority change alone does not re-read the wording.
        yield* reword(itemId, "Check the estimate total");
        const priority = yield* store.command(
          { _tag: "item.update", itemId, priority: "high" },
          "director",
        );
        assert.equal(priority.board.items.find((i) => i.id === itemId)?.state, "needs_owner");
        const cleared = yield* store.command(
          { _tag: "item.update", itemId, spec: "Read only. Compare it with pricing_packages." },
          "director",
        );
        const item = cleared.board.items.find((i) => i.id === itemId)!;
        assert.equal(item.state, "queued");
        assert.isNull(item.question);
        assert.lengthOf(yield* stopEvents(itemId), 1);
        // A stop Owner wrote an answer on keeps waiting for him, whatever the new wording.
        const answered = yield* stopped("Text the couple the gallery link");
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE director_items SET owner_answer = 'Hold this one.' WHERE id = ${answered}`;
        const kept = yield* store.command(
          { _tag: "item.update", itemId: answered, title: "Check the gallery link opens" },
          "director",
        );
        assert.equal(kept.board.items.find((i) => i.id === answered)?.state, "needs_owner");
      }).pipe(Effect.provide(layer)),
    );
  });

  it.effect("still lets Owner close a question an older server kept as handled", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const { itemId } = yield* store.command(
        { _tag: "item.create", title: "Fix the build", spec: "Fix it.", laneAgentId: "writer" },
        "director",
      );
      yield* store.escalate({
        itemId: itemId!,
        question: "It failed 3 times. Run it again, or cancel it?",
        kind: "run_again",
        actor: "kernel",
      });
      const early = yield* store
        .command({ _tag: "item.answer", itemId: itemId!, decision: "approve" }, "owner")
        .pipe(Effect.flip);
      assert.equal(early.reason, "invalid_state");
      // An older server marked the item and kept the question.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE director_items SET source_cleared_at = ${time} WHERE id = ${itemId!}`;
      const done = yield* store.command(
        { _tag: "item.answer", itemId: itemId!, decision: "approve" },
        "owner",
      );
      const item = done.board.items.find((i) => i.id === itemId);
      assert.equal(item?.state, "done");
      assert.isNull(item?.sourceClearedAt);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("charges goal and planner turns to the day and the lane, once per run", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      yield* store.command({ _tag: "lane.update", agentId: "writer", dailyCapUsd: 0.01 }, "owner");
      const { itemId } = yield* store.command(
        { _tag: "item.create", title: "Next step", spec: "x", laneAgentId: "writer" },
        "owner",
      );
      const now = Date.parse(time);
      // Under the cap the item dispatches.
      const before = decide(
        yield* store.kernelState({ hostMemoryUsedPercent: null }),
        { type: "changed" },
        now,
      );
      assert.deepEqual(
        before.map((a) => a.type),
        ["dispatch"],
      );

      const wake = {
        runId: "run-wake",
        agentId: "writer",
        threadId: "wake-1",
        kind: "goal" as const,
        usd: 0.02,
      };
      yield* store.chargeTurn(wake);
      // A repeated terminal event for the same run is not charged again.
      yield* store.chargeTurn(wake);
      const board = yield* store.board;
      assert.equal(board.spentTodayUsd, 0.02);
      assert.equal(board.lanes.find((lane) => lane.agentId === "writer")?.spentTodayUsd, 0.02);

      // The lane's $0.01 share is spent: new work holds on the lane budget.
      const after = decide(
        yield* store.kernelState({ hostMemoryUsedPercent: null }),
        { type: "changed" },
        now,
      );
      assert.deepEqual(after, [{ type: "hold", itemId: itemId!, reason: "lane_budget" }]);

      // Yesterday's spend does not count against today.
      yield* TestClock.adjust(24 * 60 * 60_000);
      const tomorrow = yield* store.board;
      assert.equal(tomorrow.spentTodayUsd, 0);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("creates, updates, deletes standing rules and remembers rules from item.answer", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const created = yield* store.command(
        {
          _tag: "rule.create",
          scope: "board",
          ruleText: "Always run targeted vitest suites before reporting done.",
        },
        "owner",
      );
      assert.isDefined(created.ruleId);
      assert.lengthOf(created.board.standingRules, 1);
      assert.equal(created.board.standingRules[0]!.scope, "board");
      assert.isNull(created.board.standingRules[0]!.laneAgentId);
      assert.equal(created.board.standingRules[0]!.createdBy, "owner");
      assert.isTrue(created.board.standingRules[0]!.active);

      const updated = yield* store.command(
        {
          _tag: "rule.update",
          ruleId: created.ruleId!,
          scope: "lane",
          laneAgentId: "writer",
          ruleText: "Use concise bullet points in writer reports.",
          active: false,
        },
        "director",
      );
      const editedRule = updated.board.standingRules.find((r) => r.id === created.ruleId)!;
      assert.equal(editedRule.scope, "lane");
      assert.equal(editedRule.laneAgentId, "writer");
      assert.equal(editedRule.ruleText, "Use concise bullet points in writer reports.");
      assert.isFalse(editedRule.active);

      // item.answer with rememberRule saves a lane standing rule in the same transaction.
      const { itemId } = yield* store.command(
        {
          _tag: "item.create",
          title: "Check vendor copy",
          spec: "Review the copy.",
          laneAgentId: "writer",
        },
        "director",
      );
      yield* store.escalate({
        itemId: itemId!,
        question: "Should we use British or US spelling?",
        kind: "run_again",
        actor: "director",
      });
      const answered = yield* store.command(
        {
          _tag: "item.answer",
          itemId: itemId!,
          decision: "retry",
          note: "Use US spelling.",
          rememberRule: "Always use US spelling for Acme Studio copy.",
        },
        "owner",
      );
      assert.isDefined(answered.ruleId);
      const remembered = answered.board.standingRules.find((r) => r.id === answered.ruleId)!;
      assert.equal(remembered.scope, "lane");
      assert.equal(remembered.laneAgentId, "writer");
      assert.equal(remembered.sourceItemId, itemId);
      assert.equal(remembered.sourceQuestion, "Should we use British or US spelling?");
      assert.equal(remembered.createdBy, "owner");
      assert.isTrue(remembered.active);

      // kernelState also carries standingRules.
      const ks = yield* store.kernelState({ hostMemoryUsedPercent: null });
      assert.lengthOf(ks.standingRules ?? [], 2);

      // Deleting removes the rule and records a rule.deleted timeline event.
      const deleted = yield* store.command(
        { _tag: "rule.delete", ruleId: created.ruleId! },
        "owner",
      );
      assert.lengthOf(deleted.board.standingRules, 1);
      const eventsPage = yield* store.eventsPage({ limit: 50 });
      assert.isTrue(eventsPage.events.some((e) => e.kind === "rule.created"));
      assert.isTrue(eventsPage.events.some((e) => e.kind === "rule.updated"));
      assert.isTrue(eventsPage.events.some((e) => e.kind === "rule.deleted"));
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "supports Director-first triage answering, Owner delegation, executive cancel hygiene, recommendation persistence, and item inspection",
    () =>
      Effect.gen(function* () {
        const store = yield* setup;
        const agents = yield* AgentWorkspace.AgentWorkspace;
        yield* agents.save({ agent: agent("director"), expectedRevision: 0 });
        yield* store.command({ _tag: "board.update", directorAgentId: "director" }, "owner");

        // 1. Director can cancel queued and non-hard-stop needs_owner items with a note, never without a note, and never unapproved hard stops.
        const queued = yield* store.command(
          {
            _tag: "item.create",
            title: "Obsolete check",
            spec: "Old draft.",
            laneAgentId: "writer",
          },
          "director",
        );
        const noNote = yield* store
          .command({ _tag: "item.cancel", itemId: queued.itemId! }, "director")
          .pipe(Effect.flip);
        assert.equal(noNote.reason, "invalid_state");
        const cancelledQueued = yield* store.command(
          {
            _tag: "item.cancel",
            itemId: queued.itemId!,
            note: "Superseded by newer spec.",
          },
          "director",
        );
        assert.equal(
          cancelledQueued.board.items.find((i) => i.id === queued.itemId)?.state,
          "cancelled",
        );

        const nonHardStop = yield* store.command(
          {
            _tag: "item.create",
            title: "Check logs",
            spec: "Read local logs.",
            laneAgentId: "writer",
          },
          "director",
        );
        yield* store.escalate({
          itemId: nonHardStop.itemId!,
          question: "Which log file should I check?",
          kind: "run_again",
          actor: "director",
          recommendation: "Check the latest server.log first.",
          checkedSummary: "Inspected worker transcript and recent events.",
        });
        const escalated = (yield* store.board).items.find((i) => i.id === nonHardStop.itemId)!;
        assert.equal(escalated.state, "needs_owner");
        assert.equal(escalated.directorRecommendation, "Check the latest server.log first.");
        assert.equal(escalated.directorChecked, "Inspected worker transcript and recent events.");

        // inspectItem returns rich context for the item.
        const inspected = yield* store.inspectItem(nonHardStop.itemId!);
        assert.equal(inspected.item.id, nonHardStop.itemId);
        assert.isAbove(inspected.recentEvents.length, 0);

        // 2. Owner delegates the escalated item back to the Director -> handlingReason = director_triage, triageCount reset to 0.
        const delegated = yield* store.command(
          {
            _tag: "item.delegate_to_director",
            itemId: nonHardStop.itemId!,
            note: "Use your judgement on the log file.",
          },
          "owner",
        );
        const delegatedItem = delegated.board.items.find((i) => i.id === nonHardStop.itemId)!;
        assert.equal(delegatedItem.state, "queued");
        assert.equal(delegatedItem.handlingReason, "director_triage");
        assert.equal(delegatedItem.question, "Which log file should I check?");
        assert.isUndefined(delegatedItem.directorRecommendation);

        // 3. Director resolves via item.director_answer (answer with guidance) -> clears handlingReason, sets ownerAnswer.
        const requeued = yield* store.command(
          {
            _tag: "item.director_answer",
            itemId: nonHardStop.itemId!,
            answer: "Check /var/log/server.log and summarize errors.",
            decision: "answer",
          },
          "director",
        );
        const requeuedItem = requeued.board.items.find((i) => i.id === nonHardStop.itemId)!;
        assert.equal(requeuedItem.state, "queued");
        assert.isUndefined(requeuedItem.handlingReason);
        assert.isNull(requeuedItem.question);

        // 4. Hard-stop item CANNOT be answered or canceled by the Director.
        const hardStop = yield* store.command(
          {
            _tag: "item.create",
            title: "Email the client the invoice",
            spec: "Send the invoice email to the couple.",
            laneAgentId: "writer",
          },
          "director",
        );
        yield* store.escalate({
          itemId: hardStop.itemId!,
          question: "This emails an outside client. Go ahead?",
          kind: "allow",
          actor: "kernel",
        });
        const hardStopAnswer = yield* store
          .command(
            {
              _tag: "item.director_answer",
              itemId: hardStop.itemId!,
              answer: "Go ahead.",
              decision: "answer",
            },
            "director",
          )
          .pipe(Effect.flip);
        assert.equal(hardStopAnswer.reason, "invalid_state");
        const hardStopCancel = yield* store
          .command(
            {
              _tag: "item.cancel",
              itemId: hardStop.itemId!,
              note: "Skipping invoice.",
            },
            "director",
          )
          .pipe(Effect.flip);
        assert.equal(hardStopCancel.reason, "invalid_state");

        // 5. Director can approve a director_review item directly to done.
        const reviewItem = yield* store.command(
          {
            _tag: "item.create",
            title: "Organize notes",
            spec: "Organize internal notes.",
            laneAgentId: "writer",
          },
          "director",
        );
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          UPDATE director_items
          SET state = 'queued', handling_reason = 'director_review'
          WHERE id = ${reviewItem.itemId!}
        `;
        const approved = yield* store.command(
          {
            _tag: "item.director_answer",
            itemId: reviewItem.itemId!,
            answer: "Verified worker summary meets the spec.",
            decision: "approve",
          },
          "director",
        );
        const approvedItem = approved.board.items.find((i) => i.id === reviewItem.itemId)!;
        assert.equal(approvedItem.state, "done");
        assert.isUndefined(approvedItem.handlingReason);
      }).pipe(Effect.provide(layer)),
  );
});

const pick = (model: string, why: string) => ({ instanceId: "claudeAgent", model, why });
const guide: OrgModelGuide = {
  version: 1,
  accounts: { claudeAgent: { name: "Claude 1", effortOption: "effort" } },
  models: { "claude-fable-5-2": "Fable 5.2", "claude-haiku-5-5": "Haiku 5.5" },
  jobs: {
    planning: { ...pick("claude-fable-5-2", "Judgement."), effort: "high" },
    build: pick("claude-opus-5-5", "Code."),
    review: pick("claude-opus-5-5", "Review."),
    copy: pick("claude-sonnet-5-5", "Words."),
    research: pick("claude-opus-5-5", "Reading."),
    sweep: pick("claude-haiku-5-5", "Cheap checks."),
  },
};
const guidedLayer = layer.pipe(Layer.provideMerge(ModelGuide.layer));

describe("DirectorStore item models", () => {
  it.effect("counts only recent Director dispatches after the board guide opts in", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const models = yield* ModelGuide.ModelGuide;
      yield* models.set(guide);
      const view = store.kernelState({ hostMemoryUsedPercent: 40 });
      yield* (yield* AgentWorkspace.AgentWorkspace).save({
        agent: agent("other"),
        expectedRevision: 0,
      });
      const owner = yield* store.command(
        { ...routine, title: "Owner request", jobKind: "review", laneAgentId: "other" },
        "owner",
      );
      // Dispatch breaks equal creation times by random item ID. Make the intended
      // owner and build order explicit before testing the history aggregation.
      yield* TestClock.adjust(1);
      const first = yield* store.command(
        { ...routine, title: "Build first", jobKind: "build" },
        "director",
      );
      yield* TestClock.adjust(1);
      yield* store.command({ ...routine, title: "Build next", jobKind: "build" }, "director");
      yield* store.command(
        { ...routine, title: "Check products", jobKind: "research" },
        "director",
      );
      const now = Date.parse(time) + 2;
      const ready = yield* view;
      assert.isUndefined(ready.recentDispatches);
      const actions = decide(ready, { type: "changed" }, now);
      assert.sameMembers(
        actions.filter((a) => a.type === "dispatch").map((a) => a.itemId),
        [owner.itemId!, first.itemId!],
      );
      yield* store.applyActions(ready, actions, now);
      yield* models.set({ ...guide, boardJobs: { build: guide.jobs.build } });
      assert.deepEqual((yield* view).recentDispatches, {
        revenue: 0,
        engineering: 1,
        operations: 0,
        quality: 0,
        growth: 0,
      });
      yield* TestClock.adjust("8 days");
      assert.equal((yield* view).recentDispatches?.engineering, 0);
    }).pipe(Effect.provide(guidedLayer)),
  );
  it.effect("counts a launch under a sales department's outcome as revenue", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      yield* (yield* ModelGuide.ModelGuide).set({
        ...guide,
        boardJobs: { build: guide.jobs.build },
      });
      yield* (yield* AgentWorkspace.AgentWorkspace).saveGoals({
        agent: {
          ...agent("org:growth-sales"),
          goals: [
            {
              id: "leads",
              title: "Leads",
              outcome: "Clients",
              schedule: { type: "interval", everyMs: 3_600_000 },
              autonomy: "propose",
              status: "active",
              scheduledTaskId: null,
              createdAt: time,
              updatedAt: time,
            },
          ],
        },
        expectedRevision: 0,
      });
      const { initiativeId } = yield* store.command(
        { _tag: "initiative.create", goalId: "leads", title: "Leads", detail: "x" },
        "system",
      );
      const file = (title: string, extra: object) =>
        store
          .command({ ...routine, title, jobKind: "review", ...extra }, "director")
          .pipe(Effect.map((result) => result.itemId!));
      const work = yield* file("Compare estimates", { initiativeId });
      yield* file("Check that work", { initiativeId, dependsOn: [work] });
      yield* file("Check something else", {});
      yield* sql`INSERT INTO director_events (kind, actor, item_id, at, summary)
        SELECT 'item.dispatch', 'kernel', id, ${time}, 'x' FROM director_items`;
      const state = yield* store.kernelState({ hostMemoryUsedPercent: 40 });
      assert.deepEqual(state.recentDispatches, {
        revenue: 1,
        engineering: 0,
        operations: 0,
        quality: 2,
        growth: 0,
      });
      assert.equal(state.initiatives[0]?.ownerAgentId, "org:growth-sales");
    }).pipe(Effect.provide(guidedLayer)),
  );
  it.effect(
    "resolves the job kind through the guide, a pin wins, and a run records its model",
    () =>
      Effect.gen(function* () {
        const store = yield* setup;
        yield* (yield* ModelGuide.ModelGuide).set(guide);
        const created = yield* store.command(
          {
            _tag: "item.create",
            title: "Plan the week",
            spec: "Break the outcome down.",
            laneAgentId: "writer",
            jobKind: "planning",
          },
          "director",
        );
        const itemId = created.itemId!;
        const first = created.board.items.find((i) => i.id === itemId);
        assert.equal(first?.jobKind, "planning");
        assert.equal(first?.model?.source, "guide");
        assert.equal(first?.model?.modelName, "Fable 5.2");
        assert.deepEqual(first?.model?.selection.options, [{ id: "effort", value: "high" }]);

        // A new job kind is resolved again.
        const swept = yield* store.command(
          { _tag: "item.update", itemId, jobKind: "sweep" },
          "director",
        );
        assert.equal(swept.board.items.find((i) => i.id === itemId)?.model?.modelName, "Haiku 5.5");

        // the owner's pin wins over the guide and stays when the job kind changes later.
        const pinned = {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-5-5",
        };
        yield* store.command({ _tag: "item.update", itemId, model: pinned }, "owner");
        const kept = yield* store.command(
          { _tag: "item.update", itemId, jobKind: "copy" },
          "director",
        );
        const pinnedItem = kept.board.items.find((i) => i.id === itemId);
        assert.equal(pinnedItem?.model?.source, "pinned");
        assert.deepEqual(pinnedItem?.model?.selection, pinned);
        assert.equal(pinnedItem?.model?.reason, "Owner chose this model for the item.");

        // Clearing the pin hands the item back to the guide.
        const cleared = yield* store.command({ _tag: "item.update", itemId, model: null }, "owner");
        assert.equal(cleared.board.items.find((i) => i.id === itemId)?.model?.source, "guide");

        const now = Date.parse(time);
        const state = yield* store.kernelState({ hostMemoryUsedPercent: 40 });
        yield* store.applyActions(state, decide(state, { type: "changed" }, now), now);
        const ranOn = {
          selection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-sonnet-5-5",
          },
          modelName: "Sonnet 5.5",
          accountName: "Claude 1",
          reason: "Copy: Words.",
          runId: "run-1",
          at: time,
        };
        yield* store.attachRun({ itemId, threadId: "thread-1", runId: "run-1", ranOn });
        const board = yield* store.board;
        assert.deepEqual(board.items.find((i) => i.id === itemId)?.ranOn, ranOn);
        const page = yield* store.eventsPage({ itemId });
        const event = page.events.find((e) => e.kind === "item.model");
        assert.include(event?.summary ?? "", "Sonnet 5.5 on Claude 1");
      }).pipe(Effect.provide(guidedLayer)),
  );

  it.effect("without a guide an item has no model of its own", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const created = yield* store.command(
        {
          _tag: "item.create",
          title: "Plan the week",
          spec: "Break the outcome down.",
          laneAgentId: "writer",
          jobKind: "planning",
        },
        "director",
      );
      const item = created.board.items.find((i) => i.id === created.itemId);
      assert.equal(item?.jobKind, "planning");
      assert.isNull(item?.model ?? null);
    }).pipe(Effect.provide(layer)),
  );
  it.effect("keeps one outcome when the same request arrives from both doors", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const today = yield* store.command(
        { _tag: "initiative.create", title: "Fix the Pinterest link" },
        "owner",
      );
      const chat = yield* store.command(
        { _tag: "initiative.create", title: "fix the  Pinterest link." },
        "director",
      );
      assert.equal(chat.initiativeId, today.initiativeId);
      assert.equal(chat.board.initiatives.length, 1);
      const other = yield* store.command(
        {
          _tag: "initiative.create",
          title: "Fix the Pinterest link",
          detail: "Fix the Pinterest link\nAnd the TikTok one",
        },
        "owner",
      );
      assert.notEqual(other.initiativeId, today.initiativeId);
      // A finished outcome, or one from more than a day ago, does not swallow a new request.
      yield* store.command(
        { _tag: "initiative.update", initiativeId: today.initiativeId!, status: "done" },
        "owner",
      );
      const again = yield* store.command(
        { _tag: "initiative.create", title: "Fix the Pinterest link" },
        "owner",
      );
      assert.notEqual(again.initiativeId, today.initiativeId);
      yield* TestClock.adjust("25 hours");
      const later = yield* store.command(
        { _tag: "initiative.create", title: "Fix the Pinterest link" },
        "owner",
      );
      assert.notEqual(later.initiativeId, again.initiativeId);
    }).pipe(Effect.provide(layer)),
  );
});

describe("DirectorStore in a local-only lane", () => {
  const finance = "org:finance-admin";
  const onChatGpt = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.2-astra" };
  const reviewOnChatGpt: OrgModelGuide = {
    ...guide,
    accounts: { ...guide.accounts, codex: { name: "ChatGPT", effortOption: "reasoningEffort" } },
    jobs: {
      ...guide.jobs,
      review: { instanceId: "codex", model: "gpt-6.2-astra", why: "Another family reads it." },
    },
  };
  const financeSetup = Effect.gen(function* () {
    const store = yield* setup;
    const agents = yield* AgentWorkspace.AgentWorkspace;
    yield* agents.save({ agent: agent(finance), expectedRevision: 0 });
    yield* (yield* ModelGuide.ModelGuide).set(reviewOnChatGpt);
    return store;
  });

  it.effect("refuses a model on another account at item_create and item_update", () =>
    Effect.gen(function* () {
      const store = yield* financeSetup;
      const refused = yield* store
        .command(
          {
            _tag: "item.create",
            title: "Reconcile the month",
            spec: "Read only.",
            laneAgentId: finance,
            model: onChatGpt,
          },
          "director",
        )
        .pipe(Effect.flip);
      assert.equal(refused.reason, "model_not_allowed");
      assert.include(refused.message, "runs only on the on-premises local account");
      assert.include(refused.message, "codex is not an allowed private account");

      const { itemId, board } = yield* store.command(
        {
          _tag: "item.create",
          title: "Review it",
          spec: "Read only.",
          laneAgentId: finance,
          jobKind: "review",
        },
        "director",
      );
      // With no local guide choice the card must defer to its own local seat.
      const created = board.items.find((i) => i.id === itemId);
      assert.isNull(created?.model);
      for (const id of ["codex", "claudeAgent", "claude-2", "antigravity"]) {
        const model = { instanceId: ProviderInstanceId.make(id), model: "cloud" };
        const update = yield* store
          .command({ _tag: "item.update", itemId: itemId!, model }, "owner")
          .pipe(Effect.flip);
        assert.equal(update.reason, "model_not_allowed");
      }
      const localQwen = {
        instanceId: ProviderInstanceId.make("local"),
        model: "qwen4-35b-a3b-think",
      };
      const keptLocal = yield* store.command(
        { _tag: "item.update", itemId: itemId!, model: localQwen },
        "owner",
      );
      assert.deepEqual(
        keptLocal.board.items.find((i) => i.id === itemId)?.model?.selection,
        localQwen,
      );
    }).pipe(Effect.provide(guidedLayer)),
  );

  it.effect("leaves other lanes free to set a model on any account", () =>
    Effect.gen(function* () {
      const store = yield* financeSetup;
      const { itemId, board } = yield* store.command(
        {
          _tag: "item.create",
          title: "Review it",
          spec: "Read.",
          laneAgentId: "writer",
          model: onChatGpt,
        },
        "director",
      );
      assert.deepEqual(board.items.find((i) => i.id === itemId)?.model?.selection, onChatGpt);
      const review = yield* store.command(
        {
          _tag: "item.create",
          title: "Review",
          spec: "Read.",
          laneAgentId: "writer",
          jobKind: "review",
        },
        "director",
      );
      assert.equal(
        review.board.items.find((i) => i.id === review.itemId)?.model?.selection.instanceId,
        "codex",
      );
    }).pipe(Effect.provide(guidedLayer)),
  );
});

describe("DirectorStore inline thread context", () => {
  it.effect("enriches board items with thread title and latest assistant preview", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
        ) VALUES (
          'thread-director-ctx', 'proj-1', 'Publish Release Notes', 'codex', 'full-access', 'default',
          NULL, '2026-11-29T10:00:00.000Z', '2026-11-29T10:00:00.000Z', NULL, NULL, '{}'
        )
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
        ) VALUES (
          'msg-director-ctx-1', 'thread-director-ctx', NULL, NULL, 'assistant', 0,
          '2026-11-29T10:01:00.000Z', '2026-11-29T10:01:00.000Z',
          '{"text":"Drafted the v2.4 changelog — ready to publish once you approve."}'
        )
      `;

      const created = yield* store.command(
        {
          _tag: "item.create",
          title: "Publish release notes",
          spec: "Send the v2.4 announcement.",
          laneAgentId: "writer",
        },
        "director",
        { agentId: "writer", threadId: "thread-director-ctx" },
      );
      const item = created.board.items.find((entry) => entry.id === created.itemId);
      assert.equal(item?.threadTitle, "Publish Release Notes");
      assert.equal(
        item?.latestAssistantPreview,
        "Drafted the v2.4 changelog — ready to publish once you approve.",
      );
    }).pipe(Effect.provide(layer)),
  );
});

describe("DirectorStore closed items query and partial index", () => {
  it.effect(
    "returns recent done, failed, and cancelled items ordered by updated_at DESC capped at 50 using director_items_closed_updated without temp B-tree sort",
    () =>
      Effect.gen(function* () {
        const store = yield* setup;
        const sql = yield* SqlClient.SqlClient;

        // Seed 60 closed rows (mixing done, failed, cancelled) and 4 open rows (all open states).
        yield* sql.withTransaction(
          Effect.gen(function* () {
            const openStates = ["queued", "running", "verifying", "needs_owner"] as const;
            for (let i = 0; i < openStates.length; i += 1) {
              const ts = `2026-10-30T08:00:0${i}.000Z`;
              yield* sql`
                INSERT INTO director_items (
                  id, title, spec, state, priority, origin, created_at, updated_at
                ) VALUES (
                  ${`open-${i}`}, ${`Open ${i}`}, 'Spec', ${openStates[i]}, 'normal', 'director',
                  ${ts}, ${ts}
                )
              `;
            }

            const closedStates = ["done", "failed", "cancelled"] as const;
            for (let i = 0; i < 60; i += 1) {
              const state = closedStates[i % closedStates.length]!;
              const minute = String(Math.floor(i / 60)).padStart(2, "0");
              const second = String(i % 60).padStart(2, "0");
              const ts = `2026-10-30T08:${minute}:${second}.000Z`;
              yield* sql`
                INSERT INTO director_items (
                  id, title, spec, state, priority, origin, created_at, updated_at
                ) VALUES (
                  ${`closed-${String(i).padStart(2, "0")}`}, ${`Closed ${i}`}, 'Spec', ${state},
                  'normal', 'director', ${ts}, ${ts}
                )
              `;
            }
          }),
        );

        const queries: Array<readonly [string, ReadonlyArray<unknown>]> = [];
        const record: Statement.Transformer = (statement) =>
          Effect.sync(() => {
            queries.push(statement.compile());
            return statement;
          });

        const board = yield* store.board.pipe(
          Effect.provideService(Statement.CurrentTransformer, record),
        );

        const openIds = board.items
          .filter((item) => ["queued", "running", "verifying", "needs_owner"].includes(item.state))
          .map((item) => item.id);
        assert.deepEqual(openIds, ["open-0", "open-1", "open-2", "open-3"]);

        const finished = board.items.filter((item) =>
          ["done", "failed", "cancelled"].includes(item.state),
        );
        // Capped at RECENT_FINISHED_ITEMS (50), newest updated_at DESC first.
        assert.equal(finished.length, 50);
        const expectedFinishedIds = Array.from(
          { length: 50 },
          (_, offset) => `closed-${String(59 - offset).padStart(2, "0")}`,
        );
        assert.deepEqual(
          finished.map((item) => item.id),
          expectedFinishedIds,
        );
        // Confirms all three closed states (done, failed, cancelled) are represented.
        assert.deepEqual([...new Set(finished.map((item) => item.state))].toSorted(), [
          "cancelled",
          "done",
          "failed",
        ]);

        const finishedQuery = queries.find(
          ([query]) =>
            query.includes("FROM director_items") &&
            query.includes("ORDER BY updated_at DESC LIMIT"),
        );
        assert.isDefined(finishedQuery);
        assert.isFalse(finishedQuery![0].includes("NOT IN"));

        const assertIndexedPlan = Effect.gen(function* () {
          const plan = yield* sql.unsafe<{ readonly detail: string }>(
            `EXPLAIN QUERY PLAN ${finishedQuery![0]}`,
            finishedQuery![1],
          );
          const details = plan.map((row) => row.detail).join("\n");
          assert.isTrue(
            details.includes("USING INDEX director_items_closed_updated"),
            `Expected board finished query to use director_items_closed_updated, got: ${details}`,
          );
          assert.isFalse(
            details.includes("USE TEMP B-TREE FOR ORDER BY"),
            `Expected board finished query to avoid temp B-tree sort, got: ${details}`,
          );
          assert.isFalse(
            /\bSCAN director_items\b(?! USING INDEX director_items_closed_updated)/.test(details),
            `Expected board finished query to avoid full-table scan, got: ${details}`,
          );
        });

        // Verify both without sqlite_stat1 (production default) and after ANALYZE.
        yield* assertIndexedPlan;
        yield* sql`ANALYZE`;
        yield* assertIndexedPlan;
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "resolves closed dependencies (done, failed, cancelled) in kernelState without NOT IN or table scan",
    () =>
      Effect.gen(function* () {
        const store = yield* setup;
        const sql = yield* SqlClient.SqlClient;

        yield* sql.withTransaction(
          Effect.gen(function* () {
            const deps = [
              ["dep-done", "done"],
              ["dep-failed", "failed"],
              ["dep-cancelled", "cancelled"],
              ["dep-open", "queued"],
            ] as const;
            for (const [id, state] of deps) {
              yield* sql`
                INSERT INTO director_items (
                  id, title, spec, state, priority, origin, created_at, updated_at
                ) VALUES (
                  ${id}, ${id}, 'Spec', ${state}, 'normal', 'director', ${time}, ${time}
                )
              `;
            }
            yield* sql`
              INSERT INTO director_items (
                id, title, spec, state, priority, origin, depends_on_json, created_at, updated_at
              ) VALUES (
                'blocked-item', 'Blocked', 'Spec', 'queued', 'normal', 'director',
                '["dep-done","dep-failed","dep-cancelled","dep-open"]',
                ${time}, ${time}
              )
            `;
          }),
        );

        const queries: Array<readonly [string, ReadonlyArray<unknown>]> = [];
        const record: Statement.Transformer = (statement) =>
          Effect.sync(() => {
            queries.push(statement.compile());
            return statement;
          });

        const state = yield* store
          .kernelState({ hostMemoryUsedPercent: 40 })
          .pipe(Effect.provideService(Statement.CurrentTransformer, record));

        assert.equal(state.finished.get("dep-done" as DirectorItemId), "done");
        assert.equal(state.finished.get("dep-failed" as DirectorItemId), "failed");
        assert.equal(state.finished.get("dep-cancelled" as DirectorItemId), "cancelled");
        assert.isFalse(state.finished.has("dep-open" as DirectorItemId));

        const depQuery = queries.find(
          ([query]) =>
            query.includes("SELECT id, state FROM director_items") && query.includes("WHERE id IN"),
        );
        assert.isDefined(depQuery);
        assert.isFalse(depQuery![0].includes("NOT IN"));

        const plan = yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${depQuery![0]}`,
          depQuery![1],
        );
        const details = plan.map((row) => row.detail).join("\n");
        assert.isTrue(
          details.includes("SEARCH director_items USING INDEX"),
          `Expected dependency query to use indexed lookup, got: ${details}`,
        );
        assert.isFalse(
          /\bSCAN director_items\b/.test(details),
          `Expected dependency query to avoid table scan, got: ${details}`,
        );
      }).pipe(Effect.provide(layer)),
  );

  it.effect("defaults expectedMinutes by jobKind when omitted and preserves explicit values", () =>
    Effect.gen(function* () {
      const store = yield* DirectorStore.DirectorStore;
      const { itemId: buildId } = yield* store.command(
        {
          _tag: "item.create",
          title: "Build feature",
          spec: "Build it.",
          jobKind: "build",
        },
        "owner",
      );
      const { itemId: reviewId } = yield* store.command(
        {
          _tag: "item.create",
          title: "Review PR",
          spec: "Review it.",
          jobKind: "review",
        },
        "owner",
      );
      const { itemId: researchId } = yield* store.command(
        {
          _tag: "item.create",
          title: "Research topic",
          spec: "Research it.",
          jobKind: "research",
        },
        "owner",
      );
      const { itemId: defaultId } = yield* store.command(
        {
          _tag: "item.create",
          title: "Default item",
          spec: "Do it.",
        },
        "owner",
      );
      const { itemId: explicitId } = yield* store.command(
        {
          _tag: "item.create",
          title: "Quick build",
          spec: "Short build.",
          jobKind: "build",
          expectedMinutes: 15,
        },
        "owner",
      );

      const snapshot = yield* store.board;
      const minutesOf = (id: DirectorItemId) =>
        snapshot.items.find((entry) => entry.id === id)?.expectedMinutes;
      assert.equal(minutesOf(buildId!), 45);
      assert.equal(minutesOf(reviewId!), 45);
      assert.equal(minutesOf(researchId!), 35);
      assert.equal(minutesOf(defaultId!), 30);
      assert.equal(minutesOf(explicitId!), 15);
    }).pipe(Effect.provide(layer)),
  );
});

it.effect(
  "routes stale reviewer and merge asks once without granting approval or hiding owner gates",
  () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const models = yield* ModelGuide.ModelGuide;
      yield* models.set(guide);
      const file = (question: string, jobKind: "build" | "review", spec = "Check the branch.") =>
        Effect.gen(function* () {
          const result = yield* store.command(
            {
              _tag: "item.create",
              title: "Review the change",
              laneAgentId: "writer",
              spec,
              jobKind,
            },
            "director",
          );
          return yield* store.escalate({
            itemId: result.itemId!,
            question,
            kind: "run_again",
            actor: "director",
          });
        });
      const review =
        "May Director assign local Qwen4 to a one-time independent code review of Workbench #12 at abc1234?";
      const merge =
        "Approve squash-merging savagedigitalsolutions/codewrench#12 into main after passing review and green CI?";
      const stale = yield* file(review, "review");
      assert.equal(stale.state, "needs_owner");
      yield* store.command({ _tag: "board.update", directorAgentId: "writer" }, "owner");
      assert.deepEqual(yield* store.clearStaleStops, []);
      yield* models.set({
        ...guide,
        accounts: { ...guide.accounts, local: { name: "Local" } },
        jobs: {
          ...guide.jobs,
          review: { instanceId: "local", model: "qwen4-35b-a3b-think", why: "Review." },
        },
      });
      assert.deepEqual(yield* store.clearStaleStops, [stale.id]);
      assert.deepEqual(yield* store.clearStaleStops, []);
      const routed = yield* file(merge, "build");
      assert.equal(routed.handlingReason, "director_triage");
      assert.equal(routed.state, "queued");
      assert.equal(routed.question, merge);
      const repeat = yield* store.escalate({
        itemId: routed.id,
        question: merge,
        kind: "run_again",
        actor: "director",
      });
      assert.equal(repeat.state, "needs_owner");
      assert.equal((yield* file(review, "review", "Rotate the API key.")).state, "needs_owner");
      assert.equal(
        (yield* file("Approve a change to the client send gate?", "build")).state,
        "needs_owner",
      );
      assert.deepEqual(yield* store.clearStaleStops, []);
    }).pipe(Effect.provide(guidedLayer)),
);

describe("draft messages asked for on a call", () => {
  const request = {
    kind: "email",
    who: "Jessica",
    what: "her timeline",
  } as const;
  const drafted = Effect.gen(function* () {
    const store = yield* setup;
    const id = yield* store.createDraft(request, "writer");
    const read = store.board.pipe(Effect.map((b) => b.items.find((entry) => entry.id === id)!));
    return { store, id, read };
  });

  it.effect("are held from the start, and one approval queues them once", () =>
    Effect.gen(function* () {
      const { store, id, read } = yield* drafted;
      const waiting = yield* read;
      assert.equal(waiting.state, "needs_owner");
      assert.equal(waiting.questionKind, "allow");
      const approve = { _tag: "item.answer", itemId: id, decision: "approve" } as const;
      yield* store.command(approve, "owner");
      const approved = yield* read;
      assert.equal(approved.state, "queued");
      assert.equal(
        (yield* store.command(approve, "owner").pipe(Effect.flip)).reason,
        "invalid_state",
      );
      assert.lengthOf((yield* store.board).items, 1);
      const accepted = (yield* store.eventsPage({ itemId: id })).events.filter(
        (event) => event.kind === "item.accepted",
      );
      assert.lengthOf(accepted, 1);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("are approved by nobody but the owner on screen", () =>
    Effect.gen(function* () {
      const { store, id, read } = yield* drafted;
      const waiting = yield* read;
      const approve = { _tag: "item.answer", itemId: id, decision: "approve" } as const;
      for (const actor of ["voice", "director", "kernel"] as const) {
        assert.equal(
          (yield* store.command(approve, actor).pipe(Effect.flip)).reason,
          "invalid_state",
        );
        assert.deepEqual(yield* read, waiting);
      }
      yield* store.command(approve, "owner");
      assert.equal((yield* read).state, "queued");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("take no spoken words for the writer later on, and still a spoken no", () =>
    Effect.gen(function* () {
      const { store, id, read } = yield* drafted;
      const answer = { _tag: "item.answer", itemId: id } as const;
      yield* store.command({ ...answer, decision: "approve" }, "owner");
      yield* store.escalate({ itemId: id, question: "Again?", kind: "run_again", actor: "kernel" });
      const waiting = yield* read;
      for (const decision of ["retry", "approve"] as const) {
        yield* store
          .command({ ...answer, decision, note: "Mention parking." }, "voice")
          .pipe(Effect.flip);
        assert.deepEqual(yield* read, waiting);
      }
      yield* store.command({ ...answer, decision: "cancel", note: "Declined by voice." }, "voice");
      assert.equal((yield* read).state, "cancelled");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("cannot be started or reworded any other way", () =>
    Effect.gen(function* () {
      const { store, id, read } = yield* drafted;
      yield* (yield* AgentWorkspace.AgentWorkspace).save({
        agent: agent("other"),
        expectedRevision: 0,
      });
      const before = yield* read;
      for (const command of [
        { _tag: "item.retry", itemId: id },
        { _tag: "item.update", itemId: id, spec: "Send it now." },
        { _tag: "item.update", itemId: id, title: "Send it" },
        { _tag: "item.reassign", itemId: id, laneAgentId: "other", handoffNote: "Send it." },
      ] as const) {
        yield* store.command(command, "owner").pipe(Effect.flip);
        assert.deepEqual(yield* read, before);
      }
      yield* store.command({ _tag: "item.reassign", itemId: id, laneAgentId: "other" }, "owner");
      const moved = yield* read;
      assert.equal(moved.laneAgentId, "other");
      assert.equal(moved.state, "needs_owner");
      assert.equal(moved.questionKind, "allow");

      yield* store.command({ _tag: "item.cancel", itemId: id }, "owner");
      yield* store.command({ _tag: "item.retry", itemId: id }, "owner").pipe(Effect.flip);
      assert.equal((yield* read).state, "cancelled");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keep what was said out of the board's history", () =>
    Effect.gen(function* () {
      const { store, id } = yield* drafted;
      const { events } = yield* store.eventsPage({ itemId: id });
      assert.isNotEmpty(events);
      for (const event of events) assert.notInclude(event.summary, "her timeline");
    }).pipe(Effect.provide(layer)),
  );
});
