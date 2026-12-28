import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type OrgModelGuide,
  type WorkspaceAgent,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer } from "effect/unstable/ai";

import * as AgentWorkspace from "../../../agents/AgentWorkspace.ts";
import type { DirectorWake } from "../../../director/DirectorDecide.ts";
import * as DirectorKernel from "../../../director/DirectorKernel.ts";
import * as DirectorSessions from "../../../director/DirectorSessions.ts";
import * as Evidence from "../../../director/Evidence.ts";
import * as DirectorStore from "../../../director/DirectorStore.ts";
import * as ModelGuide from "../../../director/ModelGuide.ts";
import { SqlitePersistenceMemory } from "../../../persistence/Layers/Sqlite.ts";
import * as DirectorChatRequest from "../../DirectorChatRequest.ts";
import * as DirectorMcpService from "../../DirectorMcpService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { DirectorToolkitHandlersLive, ITEM_CREATE_MODEL_REQUIRED_MESSAGE } from "./handlers.ts";
import { DirectorToolkit } from "./tools.ts";

const TIME = "2026-12-13T12:00:00.000Z";
const FINANCE_LANE = "org:finance-admin";

const makeAgent = (id: string, primaryThreadId: string, department?: string): WorkspaceAgent => ({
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
    ...(department
      ? {
          org: {
            department,
            company: "Northwind Labs",
            reportsTo: "director",
            routes: [],
          },
        }
      : {}),
  },
  revision: 0,
  archive: null,
  recovery: { disposition: "ready", summary: "", blockers: [], verifiedAt: null, evidence: [] },
  memories: [],
  primaryThreadId,
  threadIds: [primaryThreadId],
  archivedAt: null,
  updatedAt: TIME,
});

const scopeOf = (
  threadId: string,
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability> = ["orchestration"],
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-director-toolkit"),
  threadId: ThreadId.make(threadId),
  providerSessionId: "session",
  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  capabilities: new Set(capabilities),
  issuedAt: 1,
});

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "director-toolkit-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "director-toolkit-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const guide: OrgModelGuide = {
  version: 1,
  accounts: {
    claudeAgent: { name: "Claude 1", effortOption: "effort" },
    codex: { name: "ChatGPT", effortOption: "reasoningEffort" },
    local: { name: "Local" },
  },
  models: {
    "claude-fable-5-2": "Fable 5.2",
    "claude-opus-5-5": "Opus 5.5",
    "claude-sonnet-5-5": "Sonnet 5.5",
    "claude-haiku-5-5": "Haiku 5.5",
    "gpt-6.2-astra": "GPT 6.2 Astra",
    "qwen4-35b-a3b-think": "Qwen4 35B Think",
  },
  jobs: {
    planning: {
      instanceId: "claudeAgent",
      model: "claude-fable-5-2",
      why: "Judgement.",
      effort: "high",
    },
    build: { instanceId: "claudeAgent", model: "claude-opus-5-5", why: "Code." },
    review: { instanceId: "codex", model: "gpt-6.2-astra", why: "Independent family review." },
    copy: { instanceId: "claudeAgent", model: "claude-sonnet-5-5", why: "Words." },
    research: { instanceId: "claudeAgent", model: "claude-opus-5-5", why: "Research." },
    sweep: { instanceId: "claudeAgent", model: "claude-haiku-5-5", why: "Cheap checks." },
  },
};

const makeHarness = Effect.gen(function* () {
  const wakes = yield* Ref.make<Array<DirectorWake>>([]);
  const storageLayer = Layer.mergeAll(NodeCrypto.layer, SqlitePersistenceMemory);
  const depsLayer = Layer.mergeAll(AgentWorkspace.layer, ModelGuide.layer).pipe(
    Layer.provideMerge(storageLayer),
  );
  const baseLayer = DirectorStore.layer.pipe(Layer.provideMerge(depsLayer));
  const serviceLayer = DirectorMcpService.layer.pipe(
    Layer.provide(Layer.mock(Evidence.Evidence)({})),
    Layer.provide(
      Layer.mock(DirectorSessions.DirectorSessions)({ sweep: () => Effect.succeed([]) }),
    ),
    Layer.provide(
      Layer.succeed(DirectorChatRequest.DirectorChatRequest)({
        latestOwnerRequest: () => Effect.succeed(null),
      }),
    ),
    Layer.provide(
      Layer.succeed(DirectorKernel.DirectorKernel)({
        start: Effect.void,
        step: () => Effect.succeed([]),
        settle: Effect.void,
        wake: (wake) => Ref.update(wakes, (all) => [...all, wake]),
      }),
    ),
    Layer.provideMerge(baseLayer),
  );
  const toolkitLayer = McpServer.toolkit(DirectorToolkit).pipe(
    Layer.provideMerge(McpServer.McpServer.layer),
    Layer.provide(DirectorToolkitHandlersLive),
    Layer.provideMerge(serviceLayer),
  );
  return { layer: toolkitLayer };
});

const setupBoard = Effect.gen(function* () {
  yield* TestClock.setTime(Date.parse(TIME));
  const agents = yield* AgentWorkspace.AgentWorkspace;
  yield* agents.save({ agent: makeAgent("director", "agent:director"), expectedRevision: 0 });
  yield* agents.save({
    agent: makeAgent("writer", "agent:writer", "Platform Engineering"),
    expectedRevision: 0,
  });
  yield* agents.save({
    agent: makeAgent(FINANCE_LANE, "agent:finance", "Finance"),
    expectedRevision: 0,
  });
  yield* (yield* ModelGuide.ModelGuide).set(guide);
  const store = yield* DirectorStore.DirectorStore;
  yield* store.command({ _tag: "board.update", directorAgentId: "director" }, "owner");
  const server = yield* McpServer.McpServer;
  const callItemCreate = (
    args: Record<string, unknown>,
    scope: McpInvocationContext.McpInvocationScope = scopeOf("agent:director"),
  ) =>
    server
      .callTool({ name: "item_create", arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      );
  return { store, callItemCreate };
});

describe("DirectorToolkit MCP item_create handler", () => {
  it.effect("rejects MCP item_create when both jobKind and model are omitted or null", () =>
    Effect.gen(function* () {
      const { layer } = yield* makeHarness;
      yield* Effect.gen(function* () {
        const { store, callItemCreate } = yield* setupBoard;

        const omitted = yield* callItemCreate({
          title: "Unlabelled work",
          spec: "Do the work.",
          laneAgentId: "writer",
        });
        expect(omitted.structuredContent).toEqual({
          _tag: "OrchestratorMcpFailure",
          code: "invalid_request",
          message: ITEM_CREATE_MODEL_REQUIRED_MESSAGE,
        });

        const explicitNulls = yield* callItemCreate({
          title: "Explicit nulls",
          spec: "Do the work.",
          laneAgentId: "writer",
          jobKind: null,
          model: null,
        });
        expect(explicitNulls.structuredContent).toEqual({
          _tag: "OrchestratorMcpFailure",
          code: "invalid_request",
          message: ITEM_CREATE_MODEL_REQUIRED_MESSAGE,
        });

        const unauthorized = yield* callItemCreate(
          {
            title: "No capability",
            spec: "Do the work.",
            laneAgentId: "writer",
          },
          scopeOf("agent:director", []),
        );
        expect(unauthorized.structuredContent).toMatchObject({
          _tag: "OrchestratorMcpFailure",
          code: "capability_denied",
        });

        expect((yield* store.board).items).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "accepts MCP item_create with jobKind or explicit model pin while keeping owner RPC backward-compatible",
    () =>
      Effect.gen(function* () {
        const { layer } = yield* makeHarness;
        yield* Effect.gen(function* () {
          const { store, callItemCreate } = yield* setupBoard;

          const withJobKind = yield* callItemCreate({
            title: "Build the endpoint",
            spec: "Implement and test it.",
            laneAgentId: "writer",
            jobKind: "build",
          });
          expect(withJobKind.isError).toBe(false);
          const jobKindItemId = (withJobKind.structuredContent as { itemId: string }).itemId;
          expect(jobKindItemId).toBeTruthy();

          const pinnedSelection = {
            instanceId: "claudeAgent",
            model: "claude-opus-5-5",
          };
          const withPinnedModel = yield* callItemCreate({
            title: "Pinned model task",
            spec: "Run on the explicitly pinned model.",
            laneAgentId: "writer",
            model: pinnedSelection,
          });
          expect(withPinnedModel.isError).toBe(false);
          const pinnedItemId = (withPinnedModel.structuredContent as { itemId: string }).itemId;
          expect(pinnedItemId).toBeTruthy();

          // Owner / UI RPC (`director.command` -> `DirectorStore.command(..., "owner")`) stays
          // backward-compatible when both jobKind and model are omitted.
          const ownerCreated = yield* store.command(
            {
              _tag: "item.create",
              title: "Owner board card",
              spec: "Created from the board UI without jobKind.",
              laneAgentId: "writer",
            },
            "owner",
          );
          expect(ownerCreated.itemId).not.toBeNull();

          const board = yield* store.board;
          const jobKindItem = board.items.find((item) => item.id === jobKindItemId);
          expect(jobKindItem?.jobKind).toBe("build");
          expect(jobKindItem?.model?.source).toBe("guide");
          expect(jobKindItem?.model?.selection.instanceId).toBe("claudeAgent");
          expect(jobKindItem?.model?.selection.model).toBe("claude-opus-5-5");

          const pinnedItem = board.items.find((item) => item.id === pinnedItemId);
          expect(pinnedItem?.jobKind).toBeNull();
          expect(pinnedItem?.model?.source).toBe("pinned");
          expect(pinnedItem?.model?.selection).toEqual(pinnedSelection);

          const ownerItem = board.items.find((item) => item.id === ownerCreated.itemId);
          expect(ownerItem?.jobKind).toBeNull();
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "preserves org:finance-admin local-only enforcement on MCP item_create with jobKind or model pin",
    () =>
      Effect.gen(function* () {
        const { layer } = yield* makeHarness;
        yield* Effect.gen(function* () {
          const { store, callItemCreate } = yield* setupBoard;

          // Guide maps `review` to third-party cloud (`codex / gpt-6.2-astra`), so finance-admin
          // must use its own local seat because this guide offers no local pick.
          const financeReview = yield* callItemCreate({
            title: "Review monthly reconciliation",
            spec: "Check ledger totals read-only.",
            laneAgentId: FINANCE_LANE,
            jobKind: "review",
          });
          expect(financeReview.isError).toBe(false);
          const reviewItemId = (financeReview.structuredContent as { itemId: string }).itemId;
          expect(reviewItemId).toBeTruthy();

          // Explicit on-prem local Qwen4 pin is allowed for finance-admin.
          const financeLocal = yield* callItemCreate({
            title: "Categorize local invoices",
            spec: "Keep all financial data on-prem.",
            laneAgentId: FINANCE_LANE,
            model: { instanceId: "local", model: "qwen4-35b-a3b-think" },
          });
          expect(financeLocal.isError).toBe(false);
          const localItemId = (financeLocal.structuredContent as { itemId: string }).itemId;
          expect(localItemId).toBeTruthy();

          // Third-party cloud pin on finance-admin is refused.
          const financeThirdParty = yield* callItemCreate({
            title: "Disallowed cloud pin",
            spec: "Should be refused.",
            laneAgentId: FINANCE_LANE,
            model: { instanceId: "codex", model: "gpt-6.2-astra" },
          });
          expect(financeThirdParty.structuredContent).toMatchObject({
            _tag: "OrchestratorMcpFailure",
            code: "invalid_request",
          });
          expect((financeThirdParty.structuredContent as { message: string }).message).toContain(
            "codex is not an allowed private account",
          );

          // Missing both jobKind and model on finance-admin is also refused.
          const financeUnlabelled = yield* callItemCreate({
            title: "Unlabelled finance item",
            spec: "Missing jobKind and model.",
            laneAgentId: FINANCE_LANE,
          });
          expect(financeUnlabelled.structuredContent).toEqual({
            _tag: "OrchestratorMcpFailure",
            code: "invalid_request",
            message: ITEM_CREATE_MODEL_REQUIRED_MESSAGE,
          });

          const board = yield* store.board;
          expect(board.items).toHaveLength(2);

          const reviewItem = board.items.find((item) => item.id === reviewItemId);
          expect(reviewItem?.jobKind).toBe("review");
          expect(reviewItem?.model).toBeNull();

          const localItem = board.items.find((item) => item.id === localItemId);
          expect(localItem?.model?.source).toBe("pinned");
          expect(localItem?.model?.selection).toEqual({
            instanceId: "local",
            model: "qwen4-35b-a3b-think",
          });
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "blocks a second open review of the same dependency without changing it, and skips private, director, person, and sensitive work",
    () =>
      Effect.gen(function* () {
        const { layer } = yield* makeHarness;
        yield* Effect.gen(function* () {
          const { store, callItemCreate } = yield* setupBoard;
          const agents = yield* AgentWorkspace.AgentWorkspace;
          yield* agents.save({
            agent: makeAgent("auditor", "agent:auditor", "System Auditing"),
            expectedRevision: 0,
          });
          const writer = scopeOf("agent:writer");
          const finance: McpInvocationContext.McpInvocationScope = {
            ...scopeOf("agent:finance"),
            providerInstanceId: ProviderInstanceId.make("local"),
          };
          const director = scopeOf("agent:director");

          // Build item + first open review filed by owner ("writer").
          const build = yield* callItemCreate(
            {
              title: "Fix queue stall on portal worker",
              spec: "Fix queue stall cleanly.\nMoves: reliability",
              jobKind: "build",
            },
            writer,
          );
          expect(build.isError).toBe(false);
          const buildId = (build.structuredContent as { itemId: string }).itemId;

          const firstReview = yield* callItemCreate(
            {
              title: "Review queue stall fix",
              spec: "Check the diff and tests.\nMoves: reliability",
              jobKind: "review",
              dependsOn: [buildId],
              acceptance: [{ kind: "file", target: "/tmp/rev-1.md" }],
            },
            writer,
          );
          expect(firstReview.isError).toBe(false);
          const rev1Id = (firstReview.structuredContent as { itemId: string }).itemId;
          expect(rev1Id).not.toBe(buildId);

          const beforeBoard = yield* store.board;
          const beforeRev = beforeBoard.items.find((item) => item.id === rev1Id)!;
          const beforeEvents = (yield* store.eventsPage({})).events.length;

          // Second open review of the same single dependency -> creates nothing, returns existing unchanged.
          const dup1 = yield* callItemCreate(
            {
              title: "Second review of queue stall fix",
              spec: "Another check pass with different wording.\nMoves: reliability",
              jobKind: "review",
              dependsOn: [buildId],
              acceptance: [{ kind: "file", target: "/tmp/rev-2.md" }],
            },
            writer,
          );
          expect(dup1.isError).toBe(false);
          const dup1Content = dup1.structuredContent as { itemId: string; message?: string };
          expect(dup1Content.itemId).toBe(rev1Id);
          expect(dup1Content.message).toContain("this spec was not saved");
          expect(dup1Content.message).toContain(rev1Id);

          // Existing review is completely untouched (spec, acceptance, timers, revision, events).
          const afterDupBoard = yield* store.board;
          expect(afterDupBoard.items).toHaveLength(2);
          const afterRev = afterDupBoard.items.find((item) => item.id === rev1Id)!;
          expect(afterRev.spec).toBe(beforeRev.spec);
          expect(afterRev.acceptance).toEqual(beforeRev.acceptance);
          expect(afterRev.revision).toBe(beforeRev.revision);
          expect(afterRev.updatedAt).toBe(beforeRev.updatedAt);
          expect(afterRev.lastProgressAt).toBe(beforeRev.lastProgressAt);
          expect((yield* store.eventsPage({})).events).toHaveLength(beforeEvents);

          // Repeat call gives the exact same answer.
          const dup2 = yield* callItemCreate(
            {
              title: "Third review of queue stall fix",
              spec: "Repeat call.\nMoves: reliability",
              jobKind: "review",
              dependsOn: [buildId],
            },
            writer,
          );
          expect(dup2.structuredContent).toEqual(dup1.structuredContent);

          // A build item titled "Verify CI and Merge..." is NOT blocked by title heuristics.
          const mergeBuild = yield* callItemCreate(
            {
              title: "Verify CI and Merge the Reviewed Queue Stall Fix",
              spec: "Confirm CI and merge.\nMoves: reliability",
              jobKind: "build",
              dependsOn: [buildId],
            },
            writer,
          );
          expect(mergeBuild.isError).toBe(false);
          expect((mergeBuild.structuredContent as { itemId: string }).itemId).not.toBe(rev1Id);

          // Different lane (request to auditor) is allowed even while rev1 is queued.
          const otherLane = yield* callItemCreate(
            {
              title: "Independent audit of queue stall fix",
              spec: "Cross-lane review.\nMoves: reliability",
              laneAgentId: "auditor",
              jobKind: "review",
              dependsOn: [buildId],
            },
            writer,
          );
          expect(otherLane.isError).toBe(false);
          expect((otherLane.structuredContent as { itemId: string }).itemId).not.toBe(rev1Id);

          // Different project is allowed even while rev1 (projectId: null) is open.
          const otherProject = yield* store.command(
            {
              _tag: "item.create",
              title: "Review in different project",
              spec: "Separate project check.\nMoves: reliability",
              laneAgentId: "writer",
              projectId: "proj-other" as never,
              jobKind: "review",
              dependsOn: [buildId as never],
            },
            "director",
            { agentId: "writer", threadId: "agent:writer:proj" as never },
          );
          expect(otherProject.itemId).not.toBe(rev1Id);
          expect(otherProject.message).toBeUndefined();

          // Different initiative when both have one is allowed.
          const { initiativeId: initA } = yield* store.command(
            { _tag: "initiative.create", title: "Outcome A", detail: "First." },
            "owner",
          );
          const { initiativeId: initB } = yield* store.command(
            { _tag: "initiative.create", title: "Outcome B", detail: "Second." },
            "owner",
          );
          const revInitA = yield* store.command(
            {
              _tag: "item.create",
              title: "Review for Outcome A",
              spec: "Outcome A check.\nMoves: reliability",
              laneAgentId: "writer",
              projectId: "proj-init" as never,
              initiativeId: initA,
              jobKind: "review",
              dependsOn: [buildId as never],
            },
            "director",
            { agentId: "writer", threadId: "agent:writer:initA" as never },
          );
          const revInitB = yield* store.command(
            {
              _tag: "item.create",
              title: "Review for Outcome B",
              spec: "Outcome B check.\nMoves: reliability",
              laneAgentId: "writer",
              projectId: "proj-init" as never,
              initiativeId: initB,
              jobKind: "review",
              dependsOn: [buildId as never],
            },
            "director",
            { agentId: "writer", threadId: "agent:writer:initB" as never },
          );
          expect(revInitB.itemId).not.toBe(revInitA.itemId);
          expect(revInitB.message).toBeUndefined();

          // Director (no filer) skips the duplicate-open-check rule.
          const byDirector = yield* callItemCreate(
            {
              title: "Director superseding review",
              spec: "Fresh check requested by Director.\nMoves: reliability",
              laneAgentId: "writer",
              jobKind: "review",
              dependsOn: [buildId],
            },
            director,
          );
          expect(byDirector.isError).toBe(false);
          expect((byDirector.structuredContent as { itemId: string }).itemId).not.toBe(rev1Id);

          // A person (owner or voice) is never refused.
          const byOwner = yield* store.command(
            {
              _tag: "item.create",
              title: "Owner requested extra review",
              spec: "Extra check.",
              laneAgentId: "writer",
              jobKind: "review",
              dependsOn: [buildId as never],
            },
            "owner",
          );
          expect(byOwner.itemId).not.toBe(rev1Id);
          expect(byOwner.message).toBeUndefined();

          const byVoice = yield* store.command(
            {
              _tag: "item.create",
              title: "Voice requested extra review",
              spec: "Extra voice check.",
              laneAgentId: "writer",
              jobKind: "review",
              dependsOn: [buildId as never],
            },
            "voice",
          );
          expect(byVoice.itemId).not.toBe(rev1Id);
          expect(byVoice.message).toBeUndefined();

          // Private lane both ways:
          // (a) Finance caller filing into a non-private lane (at store boundary) and into its own lane skips the rule.
          const localPin = { instanceId: "local", model: "qwen4-35b-a3b-think" };
          const finCallerOnWriter = yield* store.command(
            {
              _tag: "item.create",
              title: "Finance caller review on writer lane",
              spec: "Check ledger impact.\nMoves: cash",
              laneAgentId: "writer",
              jobKind: "review",
              dependsOn: [buildId as never],
            },
            "director",
            { agentId: FINANCE_LANE, threadId: "agent:finance:cross" as never },
          );
          expect(finCallerOnWriter.itemId).toBeTruthy();
          expect(finCallerOnWriter.itemId).not.toBe(rev1Id);
          expect(finCallerOnWriter.message).toBeUndefined();

          const finRev1 = yield* callItemCreate(
            {
              title: "Finance review 1",
              spec: "Check ledger impact.\nMoves: cash",
              jobKind: "review",
              model: localPin,
              dependsOn: [buildId],
            },
            finance,
          );
          const finRev2 = yield* callItemCreate(
            {
              title: "Finance review 2",
              spec: "Second ledger check.\nMoves: cash",
              jobKind: "review",
              model: localPin,
              dependsOn: [buildId],
            },
            finance,
          );
          const finRev1Id = (finRev1.structuredContent as { itemId?: string }).itemId;
          const finRev2Id = (finRev2.structuredContent as { itemId?: string }).itemId;
          expect(finRev1Id).toBeTruthy();
          expect(finRev2Id).toBeTruthy();
          expect(finRev1Id).not.toBe(finRev2Id);

          // (b) Non-private caller filing into Finance lane skips the rule.
          const toFin1 = yield* callItemCreate(
            {
              title: "Request finance review 1",
              spec: "Check cost.\nMoves: cash",
              laneAgentId: FINANCE_LANE,
              jobKind: "review",
              model: localPin,
              dependsOn: [buildId],
            },
            writer,
          );
          const toFin2 = yield* callItemCreate(
            {
              title: "Request finance review 2",
              spec: "Check cost again.\nMoves: cash",
              laneAgentId: FINANCE_LANE,
              jobKind: "review",
              model: localPin,
              dependsOn: [buildId],
            },
            writer,
          );
          const toFin1Id = (toFin1.structuredContent as { itemId?: string }).itemId;
          const toFin2Id = (toFin2.structuredContent as { itemId?: string }).itemId;
          expect(toFin1Id).toBeTruthy();
          expect(toFin2Id).toBeTruthy();
          expect(toFin1Id).not.toBe(toFin2Id);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("allows a new review once the first one has started", () =>
    Effect.gen(function* () {
      const { layer } = yield* makeHarness;
      yield* Effect.gen(function* () {
        const { store, callItemCreate } = yield* setupBoard;
        const writer = scopeOf("agent:writer");
        const { itemId: buildId } = yield* store.command(
          {
            _tag: "item.create",
            title: "Build report export",
            spec: "Export CSV cleanly.",
            laneAgentId: "writer",
            jobKind: "build",
          },
          "owner",
        );
        const review = (title: string) =>
          callItemCreate(
            {
              title,
              spec: "Check CSV output.\nMoves: delivery time",
              jobKind: "review",
              dependsOn: [buildId],
            },
            writer,
          ).pipe(Effect.map((r) => (r.structuredContent as { itemId: string }).itemId));

        const firstId = yield* review("Report export review");
        // Still queued: the same item comes back.
        expect(yield* review("Report export review again")).toBe(firstId);

        yield* store.applyActions(
          yield* store.kernelState({ hostMemoryUsedPercent: null }),
          [
            {
              type: "dispatch",
              itemId: firstId as never,
              laneAgentId: "writer",
              attempt: 1,
              leaseExpiresAt: TIME,
            },
          ],
          Date.parse(TIME),
        );
        // Running: it may have read the work before its latest fix, so a new review is created.
        const secondId = yield* review("Report export review after the fix");
        expect(secondId).toBeTruthy();
        expect(secondId).not.toBe(firstId);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "allows a new review once the prior review is done/closed/needs_owner, or when the dependency is hard-stop, sign-in, or data-migration",
    () =>
      Effect.gen(function* () {
        const { layer } = yield* makeHarness;
        yield* Effect.gen(function* () {
          const { store, callItemCreate } = yield* setupBoard;
          const writer = scopeOf("agent:writer");

          // Complete, cancel, fail, and park (needs_owner) prior reviews -> each allows a new review.
          const { itemId: buildId } = yield* store.command(
            {
              _tag: "item.create",
              title: "Build report export",
              spec: "Export CSV cleanly.",
              laneAgentId: "writer",
              jobKind: "build",
            },
            "owner",
          );
          const revDone = yield* callItemCreate(
            {
              title: "First report export review",
              spec: "Check CSV output.\nMoves: delivery time",
              jobKind: "review",
              dependsOn: [buildId],
            },
            writer,
          );
          const revDoneId = (revDone.structuredContent as { itemId: string }).itemId;
          expect(revDoneId).toBeTruthy();
          yield* store.applyActions(
            yield* store.kernelState({ hostMemoryUsedPercent: null }),
            [{ type: "complete", itemId: revDoneId as never, detail: "done" }],
            Date.parse(TIME),
          );

          const revCancel = yield* callItemCreate(
            {
              title: "Second report export review (cancelled)",
              spec: "Second pass.\nMoves: delivery time",
              jobKind: "review",
              dependsOn: [buildId],
            },
            writer,
          );
          const revCancelId = (revCancel.structuredContent as { itemId: string }).itemId;
          expect(revCancelId).toBeTruthy();
          expect(revCancelId).not.toBe(revDoneId);
          yield* store.command(
            { _tag: "item.cancel", itemId: revCancelId as never, note: "superseded" },
            "owner",
          );

          const revFail = yield* callItemCreate(
            {
              title: "Third report export review (failed)",
              spec: "Third pass.\nMoves: delivery time",
              jobKind: "review",
              dependsOn: [buildId],
            },
            writer,
          );
          const revFailId = (revFail.structuredContent as { itemId: string }).itemId;
          expect(revFailId).toBeTruthy();
          expect(revFailId).not.toBe(revCancelId);
          yield* store.applyActions(
            yield* store.kernelState({ hostMemoryUsedPercent: null }),
            [
              {
                type: "dispatch",
                itemId: revFailId as never,
                laneAgentId: "writer",
                attempt: 1,
                leaseExpiresAt: TIME,
              },
            ],
            Date.parse(TIME),
          );
          yield* store.applyActions(
            yield* store.kernelState({ hostMemoryUsedPercent: null }),
            [
              {
                type: "escalate",
                itemId: revFailId as never,
                question: "Check failed — cancel?",
                kind: "run_again",
                error: "failed check",
              },
            ],
            Date.parse(TIME),
          );
          yield* store.command(
            { _tag: "item.cancel", itemId: revFailId as never, note: "failed check" },
            "owner",
          );
          expect((yield* store.board).items.find((item) => item.id === revFailId)?.state).toBe(
            "failed",
          );

          const revAsk = yield* store.command(
            {
              _tag: "item.create",
              title: "Fourth report export review (needs_owner)",
              spec: "Fourth pass.\nMoves: delivery time",
              laneAgentId: "writer",
              jobKind: "review",
              dependsOn: [buildId!],
            },
            "director",
            { agentId: "writer", threadId: "agent:writer:ask" as never },
          );
          yield* store.applyActions(
            yield* store.kernelState({ hostMemoryUsedPercent: null }),
            [
              {
                type: "escalate",
                itemId: revAsk.itemId!,
                question: "Confirm edge case?",
                kind: "run_again",
                error: null,
              },
            ],
            Date.parse(TIME),
          );
          expect((yield* store.board).items.find((item) => item.id === revAsk.itemId)?.state).toBe(
            "needs_owner",
          );
          const revAfterAsk = yield* store.command(
            {
              _tag: "item.create",
              title: "Fifth report export review",
              spec: "Allowed because prior review is needs_owner.\nMoves: delivery time",
              laneAgentId: "writer",
              jobKind: "review",
              dependsOn: [buildId!],
            },
            "director",
            { agentId: "writer", threadId: "agent:writer:afterAsk" as never },
          );
          expect(revAfterAsk.itemId).not.toBe(revAsk.itemId);
          expect(revAfterAsk.message).toBeUndefined();

          // Sensitive dependencies (hard-stop, sign-in, data-migration) allow a second open check.
          for (const depSpec of [
            {
              title: "Send invoice email to client",
              spec: "Send email to the client about payment.",
            },
            { title: "Fix OAuth sign-in callback", spec: "Repair Google sign-in session cookie." },
            { title: "Run SQLite data migration", spec: "Backfill client rows across tables." },
          ]) {
            const { itemId: depId } = yield* store.command(
              {
                _tag: "item.create",
                title: depSpec.title,
                spec: depSpec.spec,
                laneAgentId: "writer",
                jobKind: "build",
              },
              "owner",
            );
            const r1 = yield* store.command(
              {
                _tag: "item.create",
                title: `Review 1: ${depSpec.title}`,
                spec: "Check safety.\nMoves: reliability",
                laneAgentId: "writer",
                jobKind: "review",
                dependsOn: [depId!],
              },
              "director",
              { agentId: "writer", threadId: `agent:writer:first:${depId}` as never },
            );
            const r2 = yield* store.command(
              {
                _tag: "item.create",
                title: `Review 2: ${depSpec.title}`,
                spec: "Independent second check.\nMoves: reliability",
                laneAgentId: "writer",
                jobKind: "review",
                dependsOn: [depId!],
              },
              "director",
              { agentId: "writer", threadId: `agent:writer:second:${depId}` as never },
            );
            expect(r1.itemId).toBeTruthy();
            expect(r2.itemId).toBeTruthy();
            expect(r2.itemId).not.toBe(r1.itemId);
            expect(r2.message).toBeUndefined();
          }
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "warns reply-only unless targetNumber or an exact 'Moves: <number>' line is present, and never records a guessed number",
    () =>
      Effect.gen(function* () {
        const { layer } = yield* makeHarness;
        yield* Effect.gen(function* () {
          const { store, callItemCreate } = yield* setupBoard;

          // Linked initiative + loose words ("clients", "cash", "reliable", "proposal") MUST NOT suppress warning or record a guessed number.
          const { initiativeId } = yield* store.command(
            {
              _tag: "initiative.create",
              title: "Keep platform reliable 24/7 for clients",
              detail: "Covers cash, proposals, and reliability.",
            },
            "owner",
          );
          const loose = yield* callItemCreate({
            title: "Help clients read cash proposal reliably",
            spec: "Keep the proposal view reliable for clients with cash balances.",
            initiativeId,
            laneAgentId: "writer",
            jobKind: "sweep",
          });
          expect(loose.isError).toBe(false);
          const looseContent = loose.structuredContent as {
            itemId: string;
            warning?: string;
          };
          expect(looseContent.itemId).toBeTruthy();
          expect(looseContent.warning).toContain("bookings");
          expect(looseContent.warning).toContain("reliability");
          expect(looseContent.warning).toContain("Moves:");

          // Verify no guessed targetNumber was recorded on the item.created event.
          const looseEvents = yield* store.eventsPage({ itemId: looseContent.itemId as never });
          const looseCreated = looseEvents.events.find((e) => e.kind === "item.created");
          expect(looseCreated?.detail ?? "").not.toContain("targetNumber");

          // Explicit targetNumber -> no warning, recorded in item.created.
          const explicit = yield* callItemCreate({
            title: "Shorten intake form",
            spec: "Remove unused fields.",
            laneAgentId: "writer",
            jobKind: "build",
            targetNumber: "bookings",
          });
          expect(explicit.isError).toBe(false);
          expect((explicit.structuredContent as { warning?: string }).warning).toBeUndefined();
          const explicitId = (explicit.structuredContent as { itemId: string }).itemId;
          const explicitCreated = (yield* store.eventsPage({
            itemId: explicitId as never,
          })).events.find((e) => e.kind === "item.created");
          expect(explicitCreated?.detail ?? "").toContain(`"targetNumber":"bookings"`);

          // Exact "Moves: <known number>" line in spec -> no warning, recorded in item.created.
          const fromMoves = yield* callItemCreate({
            title: "Trim gallery render queue",
            spec: "Parallelize preview encoding.\nMoves: delivery time",
            laneAgentId: "writer",
            jobKind: "build",
          });
          expect(fromMoves.isError).toBe(false);
          expect((fromMoves.structuredContent as { warning?: string }).warning).toBeUndefined();
          const fromMovesId = (fromMoves.structuredContent as { itemId: string }).itemId;
          const fromMovesCreated = (yield* store.eventsPage({
            itemId: fromMovesId as never,
          })).events.find((e) => e.kind === "item.created");
          expect(fromMovesCreated?.detail ?? "").toContain(`"targetNumber":"delivery time"`);
        }).pipe(Effect.provide(layer));
      }),
  );
});
