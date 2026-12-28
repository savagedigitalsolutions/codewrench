import * as NodeOS from "node:os";
import * as NodePath from "@effect/platform-node/NodePath";
import * as FileSystem from "effect/FileSystem";
import { HttpClient } from "effect/unstable/http";
import * as Evidence from "../director/Evidence.ts";
import { ProcessRunner } from "../processRunner.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { PullRequestService } from "../pullRequest/PullRequestService.ts";
import * as DirectorSessions from "../director/DirectorSessions.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  type OrchestrationProjectShell,
  ProviderInstanceId,
  ThreadId,
  type DirectorItemId,
  type WorkspaceAgent,
  type OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import type { DirectorWake } from "../director/DirectorDecide.ts";
import * as DirectorKernel from "../director/DirectorKernel.ts";
import * as DirectorStore from "../director/DirectorStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as DirectorChatRequest from "./DirectorChatRequest.ts";
import * as DirectorMcpService from "./DirectorMcpService.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";

const time = "2026-10-30T09:00:00.000Z";
const agent = (id: string, primaryThreadId: string): WorkspaceAgent => ({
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
  primaryThreadId,
  threadIds: [primaryThreadId],
  archivedAt: null,
  updatedAt: time,
});

const scopeOf = (threadId: string): McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-director-mcp"),
  threadId: ThreadId.make(threadId),
  providerSessionId: "session",
  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

const owner = (id: string, primaryThreadId: string, department: string): WorkspaceAgent => {
  const base = agent(id, primaryThreadId);
  return {
    ...base,
    profile: {
      ...base.profile,
      org: { company: "acme-studio", department, reportsTo: "director" },
    },
  };
};

const setup = Effect.gen(function* () {
  yield* TestClock.setTime(Date.parse(time));
  const agents = yield* AgentWorkspace.AgentWorkspace;
  yield* agents.save({ agent: agent("director", "agent:director"), expectedRevision: 0 });
  yield* agents.save({ agent: agent("writer", "agent:writer"), expectedRevision: 0 });
  const store = yield* DirectorStore.DirectorStore;
  yield* store.command({ _tag: "board.update", directorAgentId: "director" }, "owner");
  return { store, service: yield* DirectorMcpService.DirectorMcpService };
});

const harness = Effect.gen(function* () {
  const wakes = yield* Ref.make<Array<DirectorWake>>([]);
  const request = yield* Ref.make<DirectorChatRequest.OwnerRequest | null>(null);
  const files = new Set<string>();
  const probes: string[] = [];
  const evidenceLayer = Evidence.layer.pipe(
    Layer.provide(NodePath.layerPosix),
    Layer.provide(
      FileSystem.layerNoop({
        exists: (path) =>
          Effect.sync(() => {
            probes.push(path);
            return files.has(path);
          }),
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectService)({
        getShell: () =>
          Effect.succeedSome({ workspaceRoot: "/project" } as OrchestrationProjectShell),
      }),
    ),
    Layer.provide(Layer.mock(ProcessRunner)({})),
    Layer.provide(
      Layer.succeed(HttpClient.HttpClient)(
        HttpClient.make(() => Effect.die("unexpected HTTP request")),
      ),
    ),
    Layer.provide(Layer.mock(PullRequestService)({})),
  );
  const layer = DirectorMcpService.layer.pipe(
    Layer.provideMerge(evidenceLayer),
    Layer.provide(
      Layer.mock(DirectorSessions.DirectorSessions)({ sweep: () => Effect.succeed([]) }),
    ),
    Layer.provideMerge(
      Layer.succeed(DirectorChatRequest.DirectorChatRequest)({
        latestOwnerRequest: () => Ref.get(request),
      }),
    ),
    Layer.provideMerge(
      Layer.succeed(DirectorKernel.DirectorKernel)({
        start: Effect.void,
        step: () => Effect.succeed([]),
        settle: Effect.void,
        wake: (wake) => Ref.update(wakes, (all) => [...all, wake]),
      }),
    ),
    Layer.provideMerge(DirectorStore.layer),
    Layer.provideMerge(AgentWorkspace.layer),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(SqlitePersistenceMemory),
  );
  return { wakes, request, layer, files, probes };
});

const isJson = Schema.is(Schema.Json);

describe("DirectorMcpService", () => {
  it.effect("files the owner's request from the Director's conversation as one outcome", () =>
    Effect.gen(function* () {
      const { layer, request } = yield* harness;
      yield* Effect.gen(function* () {
        const { store, service } = yield* setup;
        const director = scopeOf("agent:director");
        const ask = (text: string) => Ref.set(request, { messageId: `m-${text}`, text });

        const none = yield* service.outcomeAdd(director, {}).pipe(Effect.flip);
        assert.equal(none.code, "invalid_request");

        yield* ask("What's running right now?");
        const question = yield* service.outcomeAdd(director, {}).pipe(Effect.flip);
        assert.equal(question.code, "invalid_request");
        yield* ask("thanks!");
        const chat = yield* service.outcomeAdd(director, {}).pipe(Effect.flip);
        assert.equal(chat.code, "invalid_request");
        assert.equal((yield* store.board).initiatives.length, 0);

        yield* ask("Draft three blog ideas\nAnd fix the Pinterest link");
        const added = yield* service.outcomeAdd(director, { priority: "high" });
        assert.equal(added.duplicate, false);
        assert.equal(added.title, "Draft three blog ideas");
        const [initiative] = (yield* store.board).initiatives;
        assert.equal(initiative?.id, added.initiativeId);
        assert.equal(initiative?.detail, "Draft three blog ideas\nAnd fix the Pinterest link");
        assert.equal(initiative?.priority, "high");

        // The same request again, or the same text from Today's box, makes no second outcome.
        const again = yield* service.outcomeAdd(director, {});
        assert.equal(again.duplicate, true);
        assert.equal(again.initiativeId, added.initiativeId);
        const today = yield* store.command(
          {
            _tag: "initiative.create",
            title: "Draft three blog ideas",
            detail: "Draft three blog ideas\nAnd fix the Pinterest link",
          },
          "owner",
        );
        assert.equal(today.initiativeId, added.initiativeId);
        assert.equal((yield* store.board).initiatives.length, 1);

        for (const threadId of ["thread-of-owner", "agent:writer"]) {
          const refused = yield* service.outcomeAdd(scopeOf(threadId), {}).pipe(Effect.flip);
          assert.equal(refused.code, "capability_denied", threadId);
        }
      }).pipe(Effect.provide(layer));
    }),
  );
  it.effect("the Director cannot remove an owner's spending cap", () =>
    Effect.gen(function* () {
      const { layer } = yield* harness;
      yield* Effect.gen(function* () {
        const { store, service } = yield* setup;
        const created = yield* store.command(
          { _tag: "initiative.create", title: "Limited work", budgetCapUsd: 1 },
          "owner",
        );
        const denied = yield* service
          .command(scopeOf("agent:director"), {
            _tag: "initiative.update",
            initiativeId: created.initiativeId!,
            budgetCapUsd: null,
          })
          .pipe(Effect.flip);
        assert.equal(denied.code, "capability_denied");
        assert.equal((yield* store.board).initiatives[0]?.budgetCapUsd, 1);
      }).pipe(Effect.provide(layer));
    }),
  );
  it.effect("lets only the Director agent change the board", () =>
    Effect.gen(function* () {
      const { layer } = yield* harness;
      yield* Effect.gen(function* () {
        const { service } = yield* setup;
        const director = scopeOf("agent:director");
        const { initiativeId } = yield* service.command(director, {
          _tag: "initiative.create",
          title: "Clear the correspondence backlog",
        });
        const { itemId } = yield* service.command(director, {
          _tag: "item.create",
          initiativeId: initiativeId as never,
          title: "Answer the oldest five",
          spec: "Draft replies; never send.",
          laneAgentId: "writer",
        });
        const status = yield* service.boardStatus(director);
        assert.deepEqual(
          status.items.map((item) => [item.id, item.state, item.laneAgentId]),
          [[itemId, "queued", "writer"]],
        );
        // MCP returns the board as structured content, which must be valid JSON: an item with
        // no handling reason must omit the key rather than carry an explicit undefined.
        assert.isFalse("handlingReason" in status.items[0]!);
        assert.isTrue(isJson(status));

        for (const threadId of [
          "agent:writer",
          "thread-of-owner",
          `director-worker:item:${itemId}`,
        ]) {
          const refused = yield* service
            .command(scopeOf(threadId), { _tag: "item.cancel", itemId: itemId as DirectorItemId })
            .pipe(Effect.flip);
          assert.equal(refused.code, "capability_denied", threadId);
        }

        const asked = yield* service.escalate(director, {
          itemId: itemId as DirectorItemId,
          question: "Should replies go out in the owner's name?",
          kind: "run_again",
          choices: ["send them as Team Inbox", " Send Them as Owner "],
        });
        assert.equal(asked.state, "needs_owner");
        assert.deepEqual(asked.questionChoices, ["Send Them as Team Inbox", "Send Them as Owner"]);
        assert.isFalse("warning" in asked);

        // A question without answers he can tap is still saved, with the default answers.
        const other = yield* service.command(director, {
          _tag: "item.create",
          initiativeId: initiativeId as never,
          title: "Answer the next five",
          spec: "Draft replies; never send.",
          laneAgentId: "writer",
        });
        const bare = yield* service.escalate(director, {
          itemId: other.itemId! as DirectorItemId,
          question: "Should replies go out in the owner's name?",
          kind: "run_again",
          choices: ["yes", "Yes"],
        });
        assert.equal(bare.state, "needs_owner");
        assert.deepEqual(bare.questionChoices, ["Approve", "Decline", "Tell Me More"]);
        assert.include(bare.warning, "default answers");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a worker can correct missing files without a report or a new attempt", () =>
    Effect.gen(function* () {
      const { layer, files, probes } = yield* harness;
      yield* Effect.gen(function* () {
        const { store, service } = yield* setup;
        const projectId = ProjectId.make("project-1");
        const acceptance = [
          { kind: "command", target: "exit 1", cwd: "/tmp" },
          { kind: "file", target: "review.md" },
          { kind: "file", target: "~/receipt.json" },
        ] as const;
        const { itemId } = yield* store.command(
          {
            _tag: "item.create",
            title: "Review",
            spec: "Review it.",
            laneAgentId: "writer",
            projectId,
            acceptance,
          },
          "owner",
        );
        const id = itemId!;
        const worker = scopeOf(`director-worker:item:${id}`);
        yield* store.applyActions(
          yield* store.kernelState({ hostMemoryUsedPercent: null }),
          [
            {
              type: "dispatch",
              itemId: id,
              laneAgentId: "writer",
              attempt: 1,
              leaseExpiresAt: "2026-10-30T09:15:00.000Z",
            },
          ],
          Date.parse(time),
        );
        const input = { summary: "Done" };
        const denied = yield* service
          .evidenceSubmit({ ...worker, capabilities: new Set() }, input)
          .pipe(Effect.flip);
        assert.equal(denied.code, "capability_denied");
        assert.deepEqual(probes, []);
        const before = (yield* store.inspectItem(id)).item;
        const missing = yield* service.evidenceSubmit(worker, input).pipe(Effect.flip);
        assert.equal(missing.code, "invalid_request");
        assert.include(missing.message, "review.md");
        assert.include(missing.message, "~/receipt.json");
        assert.include(missing.message, "retry evidence_submit");
        assert.deepEqual((yield* store.inspectItem(id)).item, before);
        const reports = store.eventsPage({ itemId: id, kindPrefix: "item.reported" });
        assert.equal((yield* reports).events.length, 0);
        files.add("/project/review.md");
        files.add(NodeOS.homedir() + "/receipt.json");
        assert.equal((yield* service.evidenceSubmit(worker, input)).state, "running");
        assert.equal((yield* reports).events.length, 1);
        const after = (yield* store.inspectItem(id)).item;
        assert.equal(after.attempts, 1);
        assert.deepEqual(after.acceptance, acceptance);
        // Verification still observes a file disappearing after the report.
        files.clear();
        const verifier = yield* Evidence.Evidence;
        assert.equal(
          (yield* verifier.check({ acceptance: acceptance.slice(1), projectId })).verdict,
          "fail",
        );
        probes.length = 0;
        yield* service.evidenceSubmit(worker, { ...input, needsOwner: "Approve this review?" });
        assert.deepEqual(probes, []);
        assert.equal((yield* reports).events.length, 2);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a worker reports only its own running item without releasing its run", () =>
    Effect.gen(function* () {
      const { layer, wakes } = yield* harness;
      yield* Effect.gen(function* () {
        const { store, service } = yield* setup;
        const { itemId } = yield* store.command(
          {
            _tag: "item.create",
            title: "Draft",
            spec: "Draft it.",
            laneAgentId: "writer",
            acceptance: [{ kind: "command", target: "test -f missing.md", cwd: "/tmp" }],
          },
          "owner",
        );
        const id = itemId!;
        const worker = scopeOf(`director-worker:item:${id}`);

        // Not running yet: nothing to report on.
        const early = yield* service.evidenceSubmit(worker, { summary: "Done" }).pipe(Effect.flip);
        assert.equal(early.code, "invalid_request");

        const state = yield* store.kernelState({ hostMemoryUsedPercent: null });
        yield* store.applyActions(
          state,
          [
            {
              type: "dispatch",
              itemId: id,
              laneAgentId: "writer",
              attempt: 1,
              leaseExpiresAt: "2026-10-30T09:15:00.000Z",
            },
          ],
          Date.parse(time),
        );
        const noCapability = yield* service
          .evidenceSubmit({ ...worker, capabilities: new Set() }, { summary: "Done" })
          .pipe(Effect.flip);
        assert.equal(noCapability.code, "capability_denied");
        const activeEscalation = yield* service
          .escalate(scopeOf("agent:director"), {
            itemId: id,
            question: "Done?",
            kind: "confirm_done",
          })
          .pipe(Effect.flip);
        assert.equal(activeEscalation.code, "invalid_request");
        const done = yield* service.evidenceSubmit(worker, {
          summary: "Drafts are in drafts.md",
        });
        assert.equal(done.state, "running");
        assert.deepEqual(yield* Ref.get(wakes), []);

        const outsider = yield* service
          .evidenceSubmit(scopeOf("agent:writer"), { summary: "Done" })
          .pipe(Effect.flip);
        assert.equal(outsider.code, "capability_denied");

        // A question without choices is saved with the default answers and a warning.
        const stuck = yield* service.evidenceSubmit(worker, {
          summary: "Ready to send",
          needsOwner: "May I send these five replies?",
        });
        assert.equal(stuck.state, "running");
        assert.include(stuck.warning, "Approve, Decline, Tell Me More");
        const reported = yield* store.eventsPage({ itemId: id, kindPrefix: "item.reported" });
        assert.equal(reported.events.length, 2);
      }).pipe(Effect.provide(layer));
    }),
  );
  it("choice labels keep product names, domains and ids as written", () => {
    assert.equal(DirectorMcpService.choiceLabel("buy the iPhone"), "Buy the iPhone");
    assert.equal(DirectorMcpService.choiceLabel("link example.com"), "Link example.com");
    assert.equal(DirectorMcpService.choiceLabel("close item_ab12 now"), "Close item_ab12 Now");
    assert.equal(
      DirectorMcpService.choiceLabel("send them as Team Inbox"),
      "Send Them as Team Inbox",
    );
  });

  describe("department owners", () => {
    const ownerSetup = Effect.gen(function* () {
      const base = yield* setup;
      const agents = yield* AgentWorkspace.AgentWorkspace;
      yield* agents.save({ agent: owner("sales", "agent:sales", "Sales"), expectedRevision: 0 });
      yield* agents.save({
        agent: owner("delivery", "agent:delivery", "Delivery"),
        expectedRevision: 0,
      });
      return base;
    });

    it.effect("keeps private board records and transcripts inside the local owner lane", () =>
      Effect.gen(function* () {
        const { layer } = yield* harness;
        yield* Effect.gen(function* () {
          const { store, service } = yield* ownerSetup;
          const id = "org:finance-admin";
          const director = scopeOf("agent:director");
          const agents = yield* AgentWorkspace.AgentWorkspace;
          yield* agents.save({ agent: owner(id, "agent:private", "Private"), expectedRevision: 0 });
          const privateScope = {
            ...scopeOf("agent:private"),
            providerInstanceId: ProviderInstanceId.make("local"),
          };
          const created = yield* store.command(
            {
              _tag: "item.create",
              title: "Private fixture",
              spec: "Local fixture only",
              laneAgentId: id,
            },
            "owner",
          );
          const itemId = created.itemId as DirectorItemId;
          assert.equal(
            (yield* service.itemInspect(privateScope, itemId)).item.title,
            "Private fixture",
          );
          assert.equal((yield* service.boardStatus(privateScope)).items.length, 1);
          const rule = {
            _tag: "rule.create",
            scope: "lane",
            laneAgentId: id,
            ruleText: "Private fixture",
          } as const;
          const createdRule = yield* store.command(rule, "owner");
          for (const command of [
            rule,
            { _tag: "rule.update", ruleId: createdRule.ruleId! as never, ruleText: "Changed" },
            { _tag: "rule.delete", ruleId: createdRule.ruleId! as never },
          ] as const) {
            assert.equal(
              (yield* Effect.flip(service.command(director, command))).code,
              "capability_denied",
            );
          }
          for (const thread of [
            "agent:org:finance-admin",
            "director-planner:org:finance-admin:001",
            "director-worker:wake:agent-goal:org:finance-admin:123:scheduled",
          ]) {
            assert.equal(
              (yield* Effect.flip(service.sessionAction(director, ThreadId.make(thread), "resume")))
                .code,
              "capability_denied",
            );
          }
          assert.deepEqual((yield* service.boardStatus(director)).items, []);
          assert.equal(
            (yield* service
              .sessionAction(director, ThreadId.make("agent:private"), "resume")
              .pipe(Effect.flip)).code,
            "capability_denied",
          );
          assert.equal(
            (yield* service.itemInspect(director, itemId).pipe(Effect.flip)).code,
            "capability_denied",
          );
          assert.equal(
            (yield* service.boardStatus(scopeOf("agent:private")).pipe(Effect.flip)).code,
            "capability_denied",
          );
          assert.equal(
            (yield* service
              .command(director, { _tag: "item.update", itemId, title: "Retitle" })
              .pipe(Effect.flip)).code,
            "capability_denied",
          );
          assert.equal(
            (yield* service
              .command(privateScope, {
                _tag: "item.create",
                title: "Private request",
                spec: "No forwarding",
                laneAgentId: "sales",
              })
              .pipe(Effect.flip)).code,
            "capability_denied",
          );
          assert.equal(
            (yield* service
              .escalate(director, { itemId, question: "Read?", kind: "run_again" })
              .pipe(Effect.flip)).code,
            "capability_denied",
          );
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect("an owner files in its own lane and chains a review after a draft", () =>
      Effect.gen(function* () {
        const { layer } = yield* harness;
        yield* Effect.gen(function* () {
          const { store, service } = yield* ownerSetup;
          const sales = scopeOf("agent:sales");
          const draft = yield* service.command(sales, {
            _tag: "item.create",
            title: "Draft the follow-up list",
            spec: "List the leads that went quiet this week.",
          });
          const review = yield* service.command(sales, {
            _tag: "item.create",
            title: "Review the follow-up list",
            spec: "Check the list against the CRM.",
            dependsOn: [draft.itemId as DirectorItemId],
          });
          const board = yield* store.board;
          const filed = board.items.filter((item) => item.laneAgentId === "sales");
          assert.equal(filed.length, 2);
          assert.deepEqual(board.items.find((item) => item.id === review.itemId)?.dependsOn, [
            draft.itemId as DirectorItemId,
          ]);
          // Own-lane work is not a request.
          assert.isTrue(filed.every((item) => item.requestedByAgentId === null));
          const created = yield* store.eventsPage({ kindPrefix: "item.created" });
          assert.isTrue(
            created.events.every((event) => event.detail?.includes('"byAgentId":"sales"')),
          );
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect("an owner may file only three items in its own lane per wake", () =>
      Effect.gen(function* () {
        const { layer } = yield* harness;
        yield* Effect.gen(function* () {
          const { service } = yield* ownerSetup;
          const create = (threadId: string, n: number) =>
            service.command(scopeOf(threadId), {
              _tag: "item.create",
              title: `Step ${n}`,
              spec: "Do the step.",
            });
          for (const n of [1, 2, 3]) yield* create("agent:sales", n);
          const fourth = yield* create("agent:sales", 4).pipe(Effect.flip);
          assert.equal(fourth.code, "invalid_request");
          assert.include(fourth.message, "already filed 3 items");
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect("a wake may file three sweep lookups on top of its three other items", () =>
      Effect.gen(function* () {
        const { layer } = yield* harness;
        yield* Effect.gen(function* () {
          const { store, service } = yield* ownerSetup;
          const create = (n: number, jobKind?: "sweep" | "build") =>
            service.command(scopeOf("agent:sales"), {
              _tag: "item.create",
              title: `Step ${n}`,
              spec: "Do the step.",
              ...(jobKind === undefined ? {} : { jobKind }),
            });
          for (const n of [1, 2, 3]) yield* create(n, "sweep");
          const fourthLookup = yield* create(4, "sweep").pipe(Effect.flip);
          assert.equal(fourthLookup.code, "invalid_request");
          assert.include(fourthLookup.message, "already filed 3 sweep lookups");
          // Lookups leave the other allowance whole: items with no job kind count there too.
          yield* create(5, "build");
          yield* create(6);
          yield* create(7, "build");
          const fourthItem = yield* create(8, "build").pipe(Effect.flip);
          assert.include(fourthItem.message, "already filed 3 items");
          const board = yield* store.board;
          const filed = board.items.filter((item) => item.laneAgentId === "sales");
          assert.equal(filed.length, 6);
          assert.equal(filed.filter((item) => item.jobKind === "sweep").length, 3);
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect("a filed item cannot switch between a sweep lookup and other work", () =>
      Effect.gen(function* () {
        const { layer } = yield* harness;
        yield* Effect.gen(function* () {
          const { store, service } = yield* ownerSetup;
          const sales = scopeOf("agent:sales");
          const lookup = yield* service.command(sales, {
            _tag: "item.create",
            title: "Count the quiet leads",
            spec: "Count the leads with no reply this week.",
            jobKind: "sweep",
          });
          const build = yield* service.command(sales, {
            _tag: "item.create",
            title: "Build the follow-up list",
            spec: "List the leads that went quiet this week.",
            jobKind: "build",
          });
          const update = (itemId: string, jobKind: "sweep" | "build" | null) =>
            service.command(sales, {
              _tag: "item.update",
              itemId: itemId as DirectorItemId,
              jobKind,
            });
          for (const [itemId, jobKind] of [
            [lookup.itemId!, "build"],
            [lookup.itemId!, null],
            [build.itemId!, "sweep"],
          ] as const) {
            const refused = yield* update(itemId, jobKind).pipe(Effect.flip);
            assert.include(refused.message, "the two are counted apart");
          }
          // A change that keeps the item on its side of the count is allowed.
          yield* update(build.itemId!, null);
          const board = yield* store.board;
          assert.equal(board.items.find((item) => item.id === lookup.itemId)?.jobKind, "sweep");
          assert.equal(board.items.find((item) => item.id === build.itemId)?.jobKind, null);
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect(
      "an owner's goal wake thread files in its lane, and each wake has its own limit",
      () =>
        Effect.gen(function* () {
          const { layer } = yield* harness;
          yield* Effect.gen(function* () {
            const { store, service } = yield* ownerSetup;
            const agents = yield* AgentWorkspace.AgentWorkspace;
            const sales = yield* agents.read("sales");
            const wakes = [
              "director-worker:wake:goal-sales:1",
              "director-worker:wake:goal-sales:2",
            ];
            yield* agents.save({
              agent: { ...sales, threadIds: [...(sales.threadIds ?? []), ...wakes] },
              expectedRevision: sales.revision,
            });
            const create = (threadId: string, n: number) =>
              service.command(scopeOf(threadId), {
                _tag: "item.create",
                title: `Step ${n}`,
                spec: "Do the step.",
              });
            for (const n of [1, 2, 3]) yield* create(wakes[0]!, n);
            const fourth = yield* create(wakes[0]!, 4).pipe(Effect.flip);
            assert.include(fourth.message, "already filed 3 items");
            // The next wake starts with a fresh allowance.
            yield* create(wakes[1]!, 5);
            const board = yield* store.board;
            assert.equal(board.items.filter((item) => item.laneAgentId === "sales").length, 4);
            // A wake thread no agent owns is refused like any stranger.
            const stray = yield* create("director-worker:wake:nobody:1", 6).pipe(Effect.flip);
            assert.equal(stray.code, "capability_denied");
            // An item worker still only reports.
            const worker = yield* create("director-worker:item:item_x", 7).pipe(Effect.flip);
            assert.include(worker.message, "Director workers cannot change the board");
          }).pipe(Effect.provide(layer));
        }),
    );

    it.effect("a request into another lane records the requester; the fourth is refused", () =>
      Effect.gen(function* () {
        const { layer } = yield* harness;
        yield* Effect.gen(function* () {
          const { store, service } = yield* ownerSetup;
          const sales = scopeOf("agent:sales");
          const ask = (n: number) =>
            service.command(sales, {
              _tag: "item.create",
              title: `Gallery link for client ${n}`,
              spec: "Find the delivered gallery link.",
              laneAgentId: "delivery",
            });
          const first = yield* ask(1);
          const item = (yield* store.board).items.find((i) => i.id === first.itemId);
          assert.equal(item?.laneAgentId, "delivery");
          assert.equal(item?.requestedByAgentId, "sales");
          yield* ask(2);
          yield* ask(3);
          const fourth = yield* ask(4).pipe(Effect.flip);
          assert.equal(fourth.code, "invalid_request");
          assert.include(fourth.message, "already has 3 open requests");

          // The requester sees its request; the other lane's own work stays out of its view.
          yield* store.command(
            { _tag: "item.create", title: "Delivery's own", spec: "x", laneAgentId: "delivery" },
            "owner",
          );
          const seen = yield* service.boardStatus(sales);
          assert.equal(seen.items.length, 3);
          assert.isTrue(seen.items.every((i) => i.requestedByAgentId === "sales"));
          const delivery = yield* service.boardStatus(scopeOf("agent:delivery"));
          assert.equal(delivery.items.length, 4);
          assert.deepEqual(
            delivery.lanes.map((lane) => lane.agentId),
            [],
          );

          // A finished request frees a slot.
          yield* store.command(
            { _tag: "item.cancel", itemId: first.itemId as DirectorItemId },
            "owner",
          );
          yield* ask(5);
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect("an owner cannot use initiatives, assignment, board settings or other lanes", () =>
      Effect.gen(function* () {
        const { layer } = yield* harness;
        yield* Effect.gen(function* () {
          const { store, service } = yield* ownerSetup;
          const sales = scopeOf("agent:sales");
          const theirs = yield* store.command(
            { _tag: "item.create", title: "Delivery work", spec: "x", laneAgentId: "delivery" },
            "owner",
          );
          const mine = yield* service.command(sales, {
            _tag: "item.create",
            title: "Mine",
            spec: "y",
          });
          const refusals: ReadonlyArray<Effect.Effect<unknown, OrchestratorMcpFailure>> = [
            service.command(sales, { _tag: "initiative.create", title: "Grow sales" }),
            service.command(sales, {
              _tag: "item.reassign",
              itemId: mine.itemId as DirectorItemId,
              laneAgentId: "delivery",
            }),
            service.command(sales, { _tag: "board.update", directorAgentId: "sales" }),
            service.command(sales, { _tag: "pause" }),
            service.command(sales, {
              _tag: "item.update",
              itemId: theirs.itemId as DirectorItemId,
              title: "Taken over",
            }),
            service.escalate(sales, {
              itemId: theirs.itemId as DirectorItemId,
              question: "?",
              kind: "run_again",
            }),
            service.command(sales, {
              _tag: "item.update",
              itemId: mine.itemId as DirectorItemId,
              budgetCapUsd: 50,
            }),
          ];
          for (const attempt of refusals) {
            const refused = yield* attempt.pipe(Effect.asVoid, Effect.flip);
            assert.equal(refused.code, "capability_denied", refused.message);
          }
          // Its own item it may change.
          yield* service.command(sales, {
            _tag: "item.update",
            itemId: mine.itemId as DirectorItemId,
            title: "Mine, clearer",
          });
          const board = yield* store.board;
          assert.equal(board.directorAgentId, "director");
          assert.equal(board.initiatives.length, 0);

          // Department owner cannot cancel another lane's item.
          const crossLaneCancel = yield* service
            .command(sales, {
              _tag: "item.cancel",
              itemId: theirs.itemId as DirectorItemId,
              note: "Not mine",
            })
            .pipe(Effect.flip);
          assert.equal(crossLaneCancel.code, "capability_denied");

          // Department owner can close a failed item in its own lane with a note.
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE director_items SET state = 'failed', last_error = 'Timed out' WHERE id = ${mine.itemId!}`;
          const noNoteCancel = yield* service
            .command(sales, {
              _tag: "item.cancel",
              itemId: mine.itemId as DirectorItemId,
            })
            .pipe(Effect.flip);
          assert.equal(noNoteCancel.code, "invalid_request");

          yield* service.command(sales, {
            _tag: "item.cancel",
            itemId: mine.itemId as DirectorItemId,
            note: "Overtaken by a newer workflow.",
          });
          const afterCancel = yield* store.board;
          assert.equal(afterCancel.items.find((i) => i.id === mine.itemId)?.state, "cancelled");
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect("an owner may ask for the owner's approval only on a hard stop", () =>
      Effect.gen(function* () {
        const { layer } = yield* harness;
        yield* Effect.gen(function* () {
          const { service } = yield* ownerSetup;
          const sales = scopeOf("agent:sales");
          const plain = yield* service
            .command(sales, {
              _tag: "item.create",
              title: "Tidy the lead notes",
              spec: "Tidy the notes.",
              acceptance: [{ kind: "owner_approval", target: "Owner" }],
            })
            .pipe(Effect.flip);
          assert.equal(plain.code, "capability_denied");
          const hardStop = yield* service.command(sales, {
            _tag: "item.create",
            title: "Send the follow-up email to the client",
            spec: "Send the approved follow-up email to the client.",
            acceptance: [{ kind: "owner_approval", target: "Owner" }],
          });
          assert.isNotNull(hardStop.itemId);

          // Structured itemStopCheck({ title, spec }) parity (R11-F3): benign chained or
          // unpunctuated VCS cleanup items must not qualify for owner_approval just because
          // title+spec concatenation forces Mode B.
          for (const benignVcs of [
            {
              title: "Merge PR #428",
              spec: "git status && git branch --delete feat/y and update files",
            },
            {
              title: "Branch cleanup",
              spec: "git branch --delete feat/x and update files",
            },
          ]) {
            const deniedCreate = yield* service
              .command(sales, {
                _tag: "item.create",
                ...benignVcs,
                acceptance: [{ kind: "owner_approval", target: "Owner" }],
              })
              .pipe(Effect.flip);
            assert.equal(deniedCreate.code, "capability_denied", benignVcs.title);
          }

          const cleanupItem = yield* service.command(sales, {
            _tag: "item.create",
            title: "Branch cleanup",
            spec: "git branch --delete feat/x and update files",
          });
          const deniedUpdate = yield* service
            .command(sales, {
              _tag: "item.update",
              itemId: cleanupItem.itemId as DirectorItemId,
              acceptance: [{ kind: "owner_approval", target: "Owner" }],
            })
            .pipe(Effect.flip);
          assert.equal(deniedUpdate.code, "capability_denied");

          // Deleting a protected integration branch IS a real delete_data hard stop.
          const protectedDelete = yield* service.command(sales, {
            _tag: "item.create",
            title: "Branch cleanup",
            spec: "git push origin --delete integrate/director2-20261030 and files",
            acceptance: [{ kind: "owner_approval", target: "Owner" }],
          });
          assert.isNotNull(protectedDelete.itemId);
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect("an archived owner or an agent without an organisation entry is refused", () =>
      Effect.gen(function* () {
        const { layer } = yield* harness;
        yield* Effect.gen(function* () {
          const { service } = yield* ownerSetup;
          const agents = yield* AgentWorkspace.AgentWorkspace;
          const sales = yield* agents.read("sales");
          yield* agents.save({
            agent: { ...sales, archivedAt: time },
            expectedRevision: sales.revision,
          });
          for (const threadId of ["agent:sales", "agent:writer"]) {
            const refused = yield* service.boardStatus(scopeOf(threadId)).pipe(Effect.flip);
            assert.equal(refused.code, "capability_denied", threadId);
          }
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect(
      "standing rules: Director gets full CRUD, department owners get scoped read-only list, workers are denied",
      () =>
        Effect.gen(function* () {
          const { layer } = yield* harness;
          yield* Effect.gen(function* () {
            const { service } = yield* ownerSetup;
            const director = scopeOf("agent:director");
            const sales = scopeOf("agent:sales");
            const delivery = scopeOf("agent:delivery");
            const worker = scopeOf("director-worker:item:item_1");

            // Director creates board + sales + delivery rules
            const boardRule = yield* service.command(director, {
              _tag: "rule.create",
              scope: "board",
              ruleText: "Always include links to PRs in summaries.",
            });
            assert.isDefined(boardRule.ruleId);
            const salesRule = yield* service.command(director, {
              _tag: "rule.create",
              scope: "lane",
              laneAgentId: "sales",
              ruleText: "Keep lead follow-ups under 3 sentences.",
            });
            const deliveryRule = yield* service.command(director, {
              _tag: "rule.create",
              scope: "lane",
              laneAgentId: "delivery",
              ruleText: "Double-check gallery URLs before delivery.",
            });

            // Director sees all 3 rules, and can filter by scope/lane/activeOnly
            assert.lengthOf(yield* service.ruleList(director), 3);
            assert.lengthOf(yield* service.ruleList(director, { scope: "board" }), 1);
            assert.lengthOf(yield* service.ruleList(director, { laneAgentId: "sales" }), 1);

            // Department owner (sales) sees ONLY board + sales rules, never delivery rules
            const salesVisible = yield* service.ruleList(sales);
            assert.deepEqual(
              salesVisible.map((r) => r.id).toSorted(),
              [boardRule.ruleId!, salesRule.ruleId!].toSorted(),
            );
            assert.lengthOf(yield* service.ruleList(sales, { laneAgentId: "delivery" }), 0);

            // Delivery owner sees ONLY board + delivery rules
            const deliveryVisible = yield* service.ruleList(delivery);
            assert.deepEqual(
              deliveryVisible.map((r) => r.id).toSorted(),
              [boardRule.ruleId!, deliveryRule.ruleId!].toSorted(),
            );

            // Department owner is denied on create, update, delete
            for (const attempt of [
              service.command(sales, {
                _tag: "rule.create",
                scope: "lane",
                laneAgentId: "sales",
                ruleText: "Should fail",
              }),
              service.command(sales, {
                _tag: "rule.update",
                ruleId: salesRule.ruleId! as never,
                ruleText: "Should fail",
              }),
              service.command(sales, {
                _tag: "rule.delete",
                ruleId: salesRule.ruleId! as never,
              }),
            ]) {
              const denied = yield* attempt.pipe(Effect.flip);
              assert.equal(denied.code, "capability_denied");
            }

            // Workers are denied on rule_list and mutations
            assert.equal(
              (yield* service.ruleList(worker).pipe(Effect.flip)).code,
              "capability_denied",
            );
            assert.equal(
              (yield* service
                .command(worker, { _tag: "rule.create", scope: "board", ruleText: "No" })
                .pipe(Effect.flip)).code,
              "capability_denied",
            );

            // Director can update (deactivate) and delete rules
            yield* service.command(director, {
              _tag: "rule.update",
              ruleId: salesRule.ruleId! as never,
              active: false,
            });
            assert.lengthOf(yield* service.ruleList(director, { activeOnly: true }), 2);
            yield* service.command(director, {
              _tag: "rule.delete",
              ruleId: deliveryRule.ruleId! as never,
            });
            assert.lengthOf(yield* service.ruleList(director), 2);
          }).pipe(Effect.provide(layer));
        }),
    );

    it.effect(
      "Wave 3: itemInspect, itemAnswer, escalate with recommendation, planner outcomeAdd guard, and checkin list/dismiss permissions",
      () =>
        Effect.gen(function* () {
          const { layer, request } = yield* harness;
          yield* Effect.gen(function* () {
            const { store, service } = yield* ownerSetup;
            const director = scopeOf("agent:director");
            const planner = scopeOf("director-planner:director:claudeAgent");
            const sales = scopeOf("agent:sales");
            const worker = scopeOf("director-worker:item:item_1");

            // Attach planner thread to the Director agent so threadAgent resolves it as the Director.
            const agents = yield* AgentWorkspace.AgentWorkspace;
            const dirAgent = yield* agents.read("director");
            yield* agents.save({
              agent: { ...dirAgent, threadIds: [...(dirAgent.threadIds ?? []), planner.threadId] },
              expectedRevision: dirAgent.revision,
            });

            // 1. outcomeAdd is blocked on background planner threads so the planner never invents new outcomes for Owner.
            const plannerOutcome = yield* service.outcomeAdd(planner, {}).pipe(Effect.flip);
            assert.equal(plannerOutcome.code, "capability_denied");
            assert.include(plannerOutcome.message, "outcome_add files the owner's request");

            // Director's direct chat thread can still add outcomes when Owner sent a message.
            yield* Ref.set(request, {
              messageId: "m-newsletter",
              text: "Please ship the Q4 newsletter.",
            });
            const createdOutcome = yield* service.outcomeAdd(director, {});
            assert.isNotNull(createdOutcome.initiativeId);

            // 2. itemInspect works for Director (including planner thread) and denies workers / cross-lane owners.
            const created = yield* service.command(director, {
              _tag: "item.create",
              initiativeId: createdOutcome.initiativeId as never,
              title: "Draft newsletter outline",
              spec: "Write a 3-section outline.",
              laneAgentId: "sales",
            });
            const inspected = yield* service.itemInspect(planner, created.itemId as DirectorItemId);
            assert.equal(inspected.item.id, created.itemId);
            assert.equal(inspected.initiative?.id, createdOutcome.initiativeId);
            assert.equal(
              (yield* service
                .itemInspect(worker, created.itemId as DirectorItemId)
                .pipe(Effect.flip)).code,
              "capability_denied",
            );
            assert.equal(
              (yield* service
                .itemInspect(scopeOf("agent:delivery"), created.itemId as DirectorItemId)
                .pipe(Effect.flip)).code,
              "capability_denied",
            );

            // 3. escalate with recommendation & checkedSummary persists them on the item.
            const escItem = yield* service.escalate(planner, {
              itemId: created.itemId as DirectorItemId,
              question: "Should we highlight the fall promo?",
              kind: "run_again",
              recommendation: "Yes — lead with the 20% fall promo.",
              checkedSummary: "Reviewed past 3 newsletters and sales notes.",
            });
            assert.equal(escItem.state, "needs_owner");
            assert.equal(escItem.directorRecommendation, "Yes — lead with the 20% fall promo.");
            assert.equal(escItem.directorChecked, "Reviewed past 3 newsletters and sales notes.");

            // 4. itemAnswer unblocks non-hard-stop items for the Director, and denies non-Directors.
            assert.equal(
              (yield* service
                .itemAnswer(sales, {
                  itemId: created.itemId as DirectorItemId,
                  answer: "Try again.",
                  decision: "answer",
                })
                .pipe(Effect.flip)).code,
              "capability_denied",
            );
            const answered = yield* service.itemAnswer(planner, {
              itemId: created.itemId as DirectorItemId,
              answer: "Include the fall promo and keep it concise.",
              decision: "answer",
              note: "Verified promo calendar.",
            });
            assert.equal(answered.itemId, created.itemId);
            const afterAnswer = yield* service.itemInspect(
              planner,
              created.itemId as DirectorItemId,
            );
            assert.equal(afterAnswer.item.state, "queued");
            assert.include(afterAnswer.item.ownerAnswer ?? "", "Include the fall promo");

            // 5. checkInList & checkInDismiss enforce permissions (workers denied list, non-Directors denied dismiss).
            assert.equal(
              (yield* service.checkInList(worker).pipe(Effect.flip)).code,
              "capability_denied",
            );
            assert.equal(
              (yield* service
                .checkInDismiss(sales, { checkInId: "ci-1", note: "Noise" })
                .pipe(Effect.flip)).code,
              "capability_denied",
            );
            // When AgentGoals is absent in this minimal unit harness, Director gets a clean orchestration_error (not capability_denied).
            assert.equal(
              (yield* service.checkInList(director).pipe(Effect.flip)).code,
              "orchestration_error",
            );
            assert.equal((yield* store.board).directorAgentId, "director");
          }).pipe(Effect.provide(layer));
        }),
    );
  });
});
