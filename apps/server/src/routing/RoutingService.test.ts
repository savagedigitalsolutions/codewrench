import { grokUsageResponseToLimits } from "../provider/Layers/grokUsageLimits.ts";
import * as ProviderQuotaStore from "../provider/ProviderQuotaStore.ts";
import * as KeyValueStore from "effect/unstable/persistence/KeyValueStore";
import * as Fiber from "effect/Fiber";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type { SkillOverride } from "../provider/Drivers/ClaudeSkills.ts";
import { JEV_MAX_SKILLS } from "./jevProtocol.ts";
import * as ManagedSkillCatalog from "../skills/ManagedSkillCatalog.ts";
import * as DateTime from "effect/DateTime";
import { it as effectIt } from "@effect/vitest";
import { describe, expect, it } from "vite-plus/test";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ManagedSkillError,
  RoutingJudgmentError,
  RoutingPreview,
  RoutingPreviewInput,
  type ServerProvider,
  type ServerSettings as ContractServerSettings,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import * as JevAdvisor from "./JevAdvisor.ts";
import * as RoutingService from "./RoutingService.ts";
import * as Qualification from "./RouteQualificationService.ts";
import * as SelectionBudgetStore from "./SelectionBudgetStore.ts";
import * as AutoPilotEndpoints from "./AutoPilotEndpoints.ts";
import type { Rate } from "./autoPilot.ts";
import type { BilledWindow } from "./subscriptionAdvice.ts";
import * as RoutingDecisionStore from "./RoutingDecisionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { previewRouting } from "./routingPolicy.ts";

const routingLayerWith = (
  options: {
    readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
    readonly advisor?: Partial<JevAdvisor.JevAdvisor["Service"]>;
    /** Replaces the catalog's library sync with one that records its inputs. */
    readonly syncs?: Array<{ readonly enable: boolean }>;
    readonly failSync?: boolean;
    readonly claudeConfigDir?: string;
    readonly skillOverrides?: ReadonlyMap<string, SkillOverride>;
    /** Signals that the skill folders changed, as the folder watch would send. */
    readonly folderChanges?: Stream.Stream<void>;
    /** Settings changes delivered to the service, as the settings runtime would. */
    readonly changes?: Queue.Queue<ContractServerSettings>;
    /** Paid-account prices, passed model checks (`instanceId model`) and today's paid spend. */
    readonly autoPilot?: {
      readonly rates?: Readonly<Record<string, ReadonlyMap<string, Rate>>>;
      readonly passed?: ReadonlyArray<string>;
      readonly spentTodayUsd?: number;
      /** Collects the checks the service starts on its own. */
      readonly checked?: string[];
      readonly rateRequests?: string[];
      /** Paid turns for the advisor, with their tokens. */
      readonly billed?: BilledWindow;
      /** Whether the advisor's weekly notice is due. */
      readonly noticeDue?: boolean;
      /** Answers the split judge's request; without it the endpoint cannot be reached. */
      readonly complete?: AutoPilotEndpoints.AutoPilotEndpoints["Service"]["complete"];
    };
  } = {},
) =>
  RoutingService.layer.pipe(
    Layer.provide(
      Layer.succeed(
        Qualification.RouteQualificationService,
        Qualification.RouteQualificationService.of({
          inspect: () => Effect.die("Unexpected qualification request without a model selection"),
        }),
      ),
    ),
    Layer.provide(
      Layer.succeed(
        JevAdvisor.JevAdvisor,
        JevAdvisor.JevAdvisor.of({
          configure: () => Effect.die("Preview must not change credentials"),
          configured: Effect.succeed(false),
          recover: () => Effect.succeed({ requestId: "test", state: "new", advice: null }),
          assess: () => Effect.die("Preview must not call Jev"),
          ...options.advisor,
        }),
      ),
    ),
    Layer.provideMerge(SelectionBudgetStore.layer),
    Layer.provide(
      Layer.succeed(
        AutoPilotEndpoints.AutoPilotEndpoints,
        AutoPilotEndpoints.AutoPilotEndpoints.of({
          rates: (instanceId) => {
            options.autoPilot?.rateRequests?.push(instanceId);
            return Effect.succeed(options.autoPilot?.rates?.[instanceId] ?? new Map());
          },
          checks: Effect.succeed(
            new Map(
              (options.autoPilot?.passed ?? []).map((key) => [
                key,
                { state: "passed" as const, checkedAt: "2026-10-19T00:00:00.000Z", detail: null },
              ]),
            ),
          ),
          check: (instanceId, model) => {
            options.autoPilot?.checked?.push(`${instanceId} ${model}`);
            return Effect.succeed({ state: "failed" as const, checkedAt: null, detail: "test" });
          },
          complete: options.autoPilot?.complete ?? (() => Effect.succeed(null)),
          spentToday: (_accounts, scope) =>
            Effect.succeed({
              usd: scope === "unattended" ? 0 : (options.autoPilot?.spentTodayUsd ?? 0),
              unpriced: 0,
              unpricedModels: [],
            }),
          spentSinceUsd: () => Effect.succeed(options.autoPilot?.spentTodayUsd ?? 0),
          billedSince: () =>
            Effect.succeed(options.autoPilot?.billed ?? { turns: [], unpricedTurns: 0 }),
          claimAdviceNotice: () => Effect.succeed(options.autoPilot?.noticeDue ?? false),
        }),
      ),
    ),
    Layer.provideMerge(
      Layer.effect(
        ManagedSkillCatalog.ManagedSkillCatalog,
        Effect.map(ManagedSkillCatalog.ManagedSkillCatalog, (real) =>
          ManagedSkillCatalog.ManagedSkillCatalog.of({
            ...real,
            // The real watch would follow whatever happens in the developer's own home folder.
            libraryChanges: () => options.folderChanges ?? Stream.empty,
            // Isolate tests from the host's real ~/.claude/settings.json unless explicitly configured.
            skillOverrides: (input) =>
              options.skillOverrides
                ? Effect.succeed(options.skillOverrides)
                : real.skillOverrides({
                    cwd: input?.cwd,
                    configDir: options.claudeConfigDir ?? "/nonexistent-test-claude-config",
                  }),
            ...(options.syncs
              ? {
                  syncLibrary: (input) => {
                    options.syncs!.push(input);
                    return options.failSync
                      ? Effect.fail(new ManagedSkillError({ reason: "storage" }))
                      : Effect.succeed({ found: 0, added: 0, skipped: 0, enabled: 0 });
                  },
                }
              : {}),
          }),
        ),
      ).pipe(Layer.provide(ManagedSkillCatalog.layer)),
    ),
    Layer.provideMerge(RoutingDecisionStore.layer),
    Layer.provideMerge(
      options.changes
        ? Layer.effect(
            ServerSettings.ServerSettingsService,
            Effect.map(ServerSettings.ServerSettingsService, (real) =>
              ServerSettings.ServerSettingsService.of({
                ...real,
                subscribeChanges: Effect.succeed(Stream.fromQueue(options.changes!)),
              }),
            ),
          ).pipe(Layer.provide(ServerSettings.layerTest(options.settings)))
        : ServerSettings.layerTest(options.settings),
    ),
    Layer.provide(NodeServices.layer),
    Layer.provideMerge(SqlitePersistenceMemory),
  );
const routingLayer = routingLayerWith();

const encodeRoutingFixture = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const isPreview = Schema.is(RoutingPreview);
const isPreviewInput = Schema.is(RoutingPreviewInput);
const now = Date.parse("2026-10-03T08:00:00Z");
const timestamp = DateTime.formatIso(DateTime.makeUnsafe(now));
const a = ProviderInstanceId.make("account-a");
const b = ProviderInstanceId.make("account-b");
const input: RoutingPreviewInput = { instanceId: a, task: "", cwd: null };
function provider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: a,
    driver: ProviderDriverKind.make("grok"),
    enabled: true,
    installed: true,
    status: "ready",
    version: "1",
    auth: { status: "authenticated", profileId: "profile-a" },
    checkedAt: timestamp,
    models: [{ slug: "model", name: "Model", isCustom: false, capabilities: null }],
    skills: [],
    slashCommands: [],
    usageLimits: {
      checkedAt: timestamp,
      windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 20 }],
    },
    ...overrides,
  };
}
const run = (providers: ServerProvider[], request = input) =>
  previewRouting(providers, request, now);
const mockRegistry = (providers: ServerProvider[]) => {
  const unexpected = () => Effect.die("Unexpected provider mutation");
  return ProviderRegistry.ProviderRegistry.of({
    getProviders: Effect.succeed(providers),
    refresh: unexpected,
    refreshInstance: unexpected,
    refreshWorkspaceSnapshot: unexpected,
    getProviderMaintenanceCapabilitiesForInstance: unexpected,
    setProviderMaintenanceActionState: unexpected,
    setSignInFailure: unexpected,
    streamChanges: Stream.empty,
  });
};

describe("routing preview", () => {
  it("compares exact provider accounts without starting a turn", () => {
    const first = provider();
    const second = provider({
      instanceId: b,
      auth: { status: "authenticated", profileId: "profile-b" },
      usageLimits: {
        checkedAt: timestamp,
        windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 5 }],
      },
    });
    const result = run([first, second]);
    expect(result.recommendedInstanceId).toBe(b);
    expect(result.automaticExecution).toBe(false);
    expect(result.judge).toBe("local");
    expect(isPreview(result)).toBe(true);
    expect(JSON.stringify(result)).not.toContain("profile-b");
  });
  it.each([
    ["missing quota", undefined, "quota_unknown"],
    [
      "failed refresh",
      { checkedAt: timestamp, windows: [], unavailable: { reason: "probeFailed" } },
      "quota_failed",
    ],
    [
      "old quota",
      {
        checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now - 301_000)),
        windows: [{ id: "w", kind: "weekly", label: "Weekly", usedPercent: 0 }],
      },
      "quota_stale",
    ],
    [
      "invalid time",
      {
        checkedAt: "invalid",
        windows: [{ id: "w", kind: "weekly", label: "Weekly", usedPercent: 0 }],
      },
      "quota_stale",
    ],
    [
      "future time",
      {
        checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now + 1_000)),
        windows: [{ id: "w", kind: "weekly", label: "Weekly", usedPercent: 0 }],
      },
      "quota_stale",
    ],
    [
      "passed reset",
      {
        checkedAt: timestamp,
        windows: [
          { id: "w", kind: "weekly", label: "Weekly", usedPercent: 0, resetsAt: timestamp },
        ],
      },
      "quota_stale",
    ],
  ] as const)("does not recommend an account with %s", (_name, limits, reason) => {
    const result = run([provider({ usageLimits: limits })]);
    expect(result.accounts[0]?.reason).toBe(reason);
    expect(result.recommendedInstanceId).toBeNull();
  });
  it("checks every window, including exhausted session allowance with spare weekly allowance", () => {
    const result = run([
      provider({
        usageLimits: {
          checkedAt: timestamp,
          windows: [
            { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 10 },
            { id: "session", kind: "session", label: "Session", usedPercent: 100 },
          ],
        },
      }),
    ]);
    expect(result.accounts[0]).toMatchObject({ remainingPercent: 0, reason: "quota_reserved" });
    expect(result.recommendedInstanceId).toBeNull();
  });
  it("deduplicates accounts even when one alias has an extra identity field", () => {
    const result = run([
      provider(),
      provider({
        instanceId: b,
        auth: { status: "authenticated", profileId: "profile-a", email: "owner@example.test" },
      }),
    ]);
    expect(result.accounts.filter((account) => account.reason === "available")).toHaveLength(1);
    expect(result.accounts.find((account) => account.instanceId === b)?.reason).toBe(
      "shared_account",
    );
  });
  it("uses the most restrictive fresh allowance across aliases", () => {
    const result = run([
      provider(),
      provider({
        instanceId: b,
        usageLimits: {
          checkedAt: timestamp,
          windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 60 }],
        },
      }),
    ]);
    expect(result.accounts.find((account) => account.instanceId === a)?.remainingPercent).toBe(40);
  });
  it("does not recommend a code review skill for a reel review from one generic word", () => {
    const result = run(
      [
        provider({
          skills: [
            {
              name: "review",
              description: "Pre-landing PR review",
              path: "/review",
              enabled: true,
            },
          ],
        }),
      ],
      { ...input, task: "Review a video reel and improve captions" },
    );
    expect(result.skills).toEqual([]);
  });
  it("does not escape exhausted quota through a conflicting alias", () => {
    const result = run([
      provider(),
      provider({
        instanceId: b,
        usageLimits: {
          checkedAt: timestamp,
          windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 100 }],
        },
      }),
    ]);
    expect(result.recommendedInstanceId).toBeNull();
  });
  it("does not qualify an unsigned or unidentified second account", () => {
    expect(run([provider({ auth: { status: "unauthenticated" } })]).accounts[0]?.reason).toBe(
      "sign_in_required",
    );
    expect(run([provider({ auth: { status: "authenticated" } })]).accounts[0]?.reason).toBe(
      "identity_unknown",
    );
  });
  it("returns bounded skill metadata, excludes disabled and user-only skills", () => {
    const result = run(
      [
        provider({
          skills: [
            {
              name: "video-editing",
              path: "/skills/video",
              description: "Edit video reels and captions",
              enabled: true,
            },
            {
              name: "disabled",
              path: "/skills/disabled",
              description: "video reels captions",
              enabled: false,
            },
            {
              name: "user-only",
              path: "/skills/manual",
              description: "video reels captions",
              enabled: true,
              userInvocationOnly: true,
            },
          ],
        }),
      ],
      { ...input, task: "Edit video reels with captions" },
    );
    expect(result.skills.map((skill) => skill.name)).toEqual(["video-editing"]);
    expect(JSON.stringify(result.skills)).not.toContain("/skills/");
    expect(run([provider()], { ...input, task: "What is the weather?" }).skills).toEqual([]);
  });
  it("never borrows another project's skills when the requested snapshot is absent", () => {
    const p = provider({
      skills: [{ name: "reels", path: "/other", enabled: true }],
      workspaceSnapshots: [
        {
          cwd: "/other",
          checkedAt: timestamp,
          slashCommands: [],
          skills: [{ name: "reels", path: "/other", enabled: true }],
        },
      ],
    });
    const result = run([p], { ...input, cwd: "/current", task: "reels" });
    expect(result.skillCatalogAvailable).toBe(false);
    expect(result.skills).toEqual([]);
  });
  it("uses the exact requested project snapshot", () => {
    const result = run(
      [
        provider({
          workspaceSnapshots: [
            {
              cwd: "/current",
              checkedAt: timestamp,
              slashCommands: [],
              skills: [{ name: "reels", path: "/current/reels", enabled: true }],
            },
          ],
        }),
      ],
      { ...input, cwd: "/current", task: "reels" },
    );
    expect(result.skills.map((skill) => skill.name)).toEqual(["reels"]);
  });
  it("rejects oversized requests at the transport contract", () => {
    expect(isPreviewInput({ ...input, task: "x".repeat(8_001) })).toBe(false);
  });
  it("preserves explicit native choices including invocation-only skills and punctuation", () => {
    const skills = [
      { name: "chosen", path: "/chosen", enabled: true, userInvocationOnly: true },
      ...[1, 2, 3].map((i) => ({
        name: `review-${i}`,
        path: "/review",
        enabled: true,
        description: "Review code parser bugs and verification",
      })),
    ];
    const task = "Review code parser bugs and verification using ($chosen).";
    expect(run([provider({ skills })], { ...input, task }).skills[0]?.name).toBe("chosen");
    expect(
      run([provider({ skills })], { ...input, task: "Review code parser bugs" }).skills.map(
        (s) => s.name,
      ),
    ).not.toContain("chosen");
    expect(
      run([provider({ skills: [{ ...skills[0]!, enabled: false }] })], { ...input, task }).skills,
    ).toEqual([]);
  });
  effectIt.effect("keeps an explicit native choice when the managed shortlist is full", () =>
    Effect.gen(function* () {
      const service = yield* RoutingService.RoutingService;
      for (let index = 0; index < 3; index++) {
        const entry = yield* service.skillsAdmit({
          id: `reel-${index}`,
          name: `Reel ${index}`,
          description: "Review video reel captions",
          source: "fixture",
          sourceRevision: "1",
          sourceSha256: "a".repeat(64),
          reviewNote: "Fixture",
          permissions: [],
          projectRoots: [],
          dependencies: [],
          stages: [{ stage: "review", instructions: "Fixture stage" }],
        });
        yield* service.skillsSetEnabled({ ...entry, enabled: true });
      }
      const result = yield* service.preview({
        ...input,
        task: "Review video reel captions using $chosen.",
      });
      expect(result.managedSkills).toHaveLength(3);
      expect(result.skills).toHaveLength(3);
      expect(result.skills[0]?.name).toBe("chosen");
      expect(result.skills.some((s) => s.description.includes("Fixture stage"))).toBe(false);
    }).pipe(
      Effect.provide(routingLayer),
      Effect.provideService(
        ProviderRegistry.ProviderRegistry,
        mockRegistry([
          provider({
            skills: [{ name: "chosen", path: "/chosen", enabled: true, userInvocationOnly: true }],
          }),
        ]),
      ),
    ),
  );
  effectIt.effect(
    "runs the service against server snapshots without refreshing or invoking providers",
    () =>
      Effect.gen(function* () {
        const registry = mockRegistry([provider()]);
        const result = yield* Effect.gen(function* () {
          return yield* (yield* RoutingService.RoutingService).preview(input);
        }).pipe(
          Effect.provide(routingLayer),
          Effect.provideService(ProviderRegistry.ProviderRegistry, registry),
        );
        expect(result.selectionBudget).toMatchObject({
          status: "ready",
          availableMicroUsd: 1_000_000,
        });
        expect(result.accounts[0]?.instanceId).toBe(a);
        expect(result.automaticExecution).toBe(true);
        const unavailable = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`DROP TABLE workbench_selection_charges`;
          return yield* (yield* RoutingService.RoutingService).preview(input);
        }).pipe(
          Effect.provide(routingLayer),
          Effect.provideService(ProviderRegistry.ProviderRegistry, registry),
        );
        expect(unavailable.selectionBudget).toEqual({ status: "unavailable" });
        expect(unavailable.accounts[0]?.instanceId).toBe(a);
      }),
  );
});

describe("automatic selection", () => {
  const effort = {
    id: "effort",
    label: "Effort",
    type: "select" as const,
    options: ["low", "medium", "high"].map((id) => ({ id, label: id })),
  };
  const claude = provider({
    driver: ProviderDriverKind.make("claudeAgent"),
    models: ["claude-opus-5", "claude-sonnet-5", "claude-haiku-5"].map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: { optionDescriptors: [effort] },
    })),
  });
  const current = { instanceId: a, model: "claude-sonnet-5" };
  // An account offering a model above Auto's three, with Opus as its default.
  const fableAccount = {
    ...claude,
    models: [
      {
        slug: "claude-fable-5",
        name: "claude-fable-5",
        isCustom: false,
        capabilities: { optionDescriptors: [effort] },
      },
      ...claude.models.map((model) => ({ ...model, isDefault: model.slug === "claude-opus-5" })),
    ],
  };
  const message = {
    commandId: "command-1",
    threadId: "thread-1",
    text: "Fix the production outage: a race condition in the billing worker corrupts invoices",
    attachmentCount: 0,
    current,
    pinned: false,
    newThread: true,
  };
  const select = (
    request: RoutingService.SelectInput,
    options: Parameters<typeof routingLayerWith>[0] = {},
    providers: ServerProvider[] = [claude],
  ) =>
    Effect.gen(function* () {
      const routing = yield* RoutingService.RoutingService;
      const decisions = yield* RoutingDecisionStore.RoutingDecisionStore;
      const { selection } = yield* routing.select(request);
      return {
        selection,
        last: yield* decisions.lastForThread(request.threadId),
        routing,
        decisions,
      };
    }).pipe(
      Effect.provide(routingLayerWith(options)),
      Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry(providers)),
    );

  effectIt.effect("permits Sonnet 5.5 selections without overriding manual choice", () =>
    Effect.gen(function* () {
      for (const model of ["claude-sonnet-5-5", "sonnet-5.5", "claude-sonnet-5.5"]) {
        const request = { ...message, current: { instanceId: a, model } };
        const result = yield* select(request, { settings: { routingMode: "manual" } });
        expect(result.selection).toEqual(request.current);
        expect(
          yield* result.routing.admitTurn({
            instanceId: a,
            model,
            startedByUser: true,
          }),
        ).toBeNull();
      }
    }),
  );

  effectIt.effect("shows pay-per-token spend next to a plan, and notices once a week", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const preview = Effect.gen(function* () {
        return yield* (yield* RoutingService.RoutingService).preview({
          ...input,
          task: "Refactor the billing module",
        });
      }).pipe(
        Effect.provide(
          routingLayerWith({
            settings: {
              autoPilotAccounts: { [a]: { billing: "paid", use: true } },
              autoPilotPlanUsdPerMonth: 5,
            },
            autoPilot: {
              billed: {
                turns: [
                  {
                    at: now - 60 * 60_000,
                    instanceId: a,
                    usd: 2,
                    inputTokens: 1_000,
                    cachedTokens: 0,
                    outputTokens: 100,
                  },
                ],
                unpricedTurns: 0,
              },
              noticeDue: true,
            },
          }),
        ),
        Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([claude])),
      );
      const result = yield* preview;
      expect(result.autoPilot?.planUsdPerMonth).toBe(5);
      // $2 in one day projects to $8.57 a month, above the $5 plan, so the notice is due.
      expect(result.autoPilot?.plan).toMatchObject({
        projectedUsdPerMonth: 8.57,
        monthToDateUsd: 2,
        suggestsPlan: true,
        savingsUsdPerMonth: 3.57,
        notice: true,
      });
      expect(result.autoPilot?.plan?.byInstance).toEqual([{ instanceId: a, usd: 2, turns: 1 }]);
    }),
  );

  effectIt.effect("shadow mode records its pick without changing the model", () =>
    Effect.gen(function* () {
      const { selection, last } = yield* select(message, { settings: { routingMode: "shadow" } });
      expect(selection).toEqual(current);
      expect(last).toMatchObject({
        mode: "shadow",
        applied: false,
        judge: "local",
        fromModel: "claude-sonnet-5",
        toModel: "claude-opus-5",
        toEffort: "high",
      });
    }),
  );

  effectIt.effect("automatic mode moves model and effort within the provider", () =>
    Effect.gen(function* () {
      const { selection, last } = yield* select(message, {
        settings: { routingMode: "automatic" },
      });
      expect(selection).toEqual({
        instanceId: a,
        model: "claude-opus-5",
        options: [{ id: "effort", value: "high" }],
      });
      expect(last?.applied).toBe(true);
    }),
  );

  effectIt.effect("an unclear task keeps the arriving model and effort", () =>
    Effect.gen(function* () {
      const { selection, last } = yield* select(
        { ...message, text: "Add a loading state to the upload button" },
        { settings: { routingMode: "automatic" } },
      );
      expect(selection).toEqual(current);
      expect(last?.toModel).toBe("claude-sonnet-5");
    }),
  );

  effectIt.effect("a provider without a ladder adapts effort only", () =>
    Effect.gen(function* () {
      const grok = provider({
        models: [
          {
            slug: "model",
            name: "Model",
            isCustom: false,
            capabilities: { optionDescriptors: [effort] },
          },
        ],
      });
      const { selection } = yield* select(
        { ...message, current: { instanceId: a, model: "model" } },
        { settings: { routingMode: "automatic" } },
        [grok],
      );
      expect(selection).toEqual({
        instanceId: a,
        model: "model",
        options: [{ id: "effort", value: "high" }],
      });
    }),
  );

  effectIt.effect("a configured ladder overrides the seeded one", () =>
    Effect.gen(function* () {
      const { selection } = yield* select(message, {
        settings: {
          routingMode: "automatic",
          routingLadders: { [a]: { advanced: "claude-sonnet-5" } },
        },
      });
      expect(selection.model).toBe("claude-sonnet-5");
    }),
  );

  effectIt.effect("a thread that already ran keeps its model and effort", () =>
    Effect.gen(function* () {
      const settings = { routingMode: "automatic" as const };
      const started = yield* select(message, { settings });
      expect(started.selection.model).toBe("claude-opus-5");

      // The same task that moved a new thread to Opus must not move a running one.
      const running = { ...message, commandId: "command-2", newThread: false };
      const kept = yield* select(running, { settings });
      expect(kept.selection).toEqual(current);
      expect(kept.last).toMatchObject({
        applied: true,
        fromModel: "claude-sonnet-5",
        toModel: "claude-sonnet-5",
      });
      expect(kept.last?.reason).toContain("Kept this thread's model");

      const question = { ...running, commandId: "command-3", text: "What does this do?" };
      expect((yield* select(question, { settings })).selection).toEqual(current);
    }),
  );

  effectIt.effect("an everyday request to review a pull request stays on the standard model", () =>
    Effect.gen(function* () {
      for (const text of [
        "review this PR",
        "Plan the next step and design the settings page",
        "Refactor the billing module and audit the error handling",
      ]) {
        const { selection, last } = yield* select(
          { ...message, text },
          { settings: { routingMode: "automatic" } },
        );
        expect(selection).toEqual(current);
        expect(last).toMatchObject({ capability: "standard", toModel: "claude-sonnet-5" });
      }
    }),
  );

  effectIt.effect("a production outage with a race condition goes to the advanced model", () =>
    Effect.gen(function* () {
      const { selection, last } = yield* select(
        { ...message, text: "Production outage: I think there is a race condition in the queue" },
        { settings: { routingMode: "automatic" } },
      );
      expect(selection.model).toBe("claude-opus-5");
      expect(last).toMatchObject({ judge: "local", capability: "advanced" });
    }),
  );

  effectIt.effect("Jev's advanced verdict moves up to the top model only from 0.7 on", () =>
    Effect.gen(function* () {
      const settings = { routingMode: "automatic" as const };
      const text = "Please look into why the invoices come out wrong";
      const doubtful = yield* select(
        { ...message, text },
        { settings, advisor: jevSays("advanced", "high", 0.6) },
      );
      expect(doubtful.selection.model).toBe("claude-sonnet-5");
      expect(doubtful.last).toMatchObject({ judge: "jev", capability: "standard" });
      const sure = yield* select(
        { ...message, text },
        { settings, advisor: jevSays("advanced", "high", 0.8) },
      );
      expect(sure.selection.model).toBe("claude-opus-5");
      expect(sure.last).toMatchObject({ judge: "jev", capability: "advanced" });
    }),
  );

  effectIt.effect("a thread keeps its model after a compaction only if nothing was compacted", () =>
    Effect.gen(function* () {
      const routing = yield* RoutingService.RoutingService;
      const decisions = yield* RoutingDecisionStore.RoutingDecisionStore;
      const started = yield* routing.select(message);
      expect(started.selection.model).toBe("claude-opus-5");
      const first = yield* decisions.lastForThread("thread-1");
      const at = Date.parse(first!.decidedAt);
      const running = {
        ...message,
        commandId: "command-2",
        newThread: false,
        current: started.selection,
        // Longer than a bare reply, so it is judged afresh rather than reusing the last judgment.
        text: "What does the formatDate helper in the utils file return for an empty string?",
      };
      // Compacted before the last decision: that decision already saw the short context.
      const stale = yield* routing.select({
        ...running,
        compactedAt: DateTime.formatIso(DateTime.makeUnsafe(at - 1_000)),
      });
      expect(stale.selection).toEqual(started.selection);
      expect((yield* decisions.lastForThread("thread-1"))?.reason).toContain("Kept this thread's");
      // Compacted since: the conversation is a summary now, so the new decision applies.
      const compacted = yield* routing.select({
        ...running,
        commandId: "command-3",
        compactedAt: DateTime.formatIso(DateTime.makeUnsafe(at + 60_000)),
      });
      expect(compacted.selection.model).toBe("claude-haiku-5");
      expect(yield* decisions.lastForThread("thread-1")).toMatchObject({
        commandId: "command-3",
        toModel: "claude-haiku-5",
      });
      // No compaction at all: held as before.
      const plain = yield* routing.select({ ...running, commandId: "command-4" });
      expect(plain.selection).toEqual(started.selection);
      // Compacted since, but background agents are still alive: a change would end them.
      const busy = yield* routing.select({
        ...running,
        commandId: "command-5",
        compactedAt: DateTime.formatIso(DateTime.makeUnsafe(at + 60_000)),
        backgroundWorkLive: true,
      });
      expect(busy.selection).toEqual(started.selection);
      expect((yield* decisions.lastForThread("thread-1"))?.reason).toContain(
        "background agents or commands",
      );
    }).pipe(
      Effect.provide(routingLayerWith({ settings: { routingMode: "automatic" } })),
      Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([claude])),
    ),
  );

  effectIt.effect("only a pick that changed something counts as overridden, however late", () =>
    Effect.gen(function* () {
      const routing = yield* RoutingService.RoutingService;
      const decisions = yield* RoutingDecisionStore.RoutingDecisionStore;
      const running = { ...message, newThread: false };
      // An unclear first message changes nothing, so a later hand pick overrides nothing.
      yield* routing.select({ ...message, text: "Add a loading state to the upload button" });
      const haiku = { instanceId: a, model: "claude-haiku-5" };
      yield* routing.select({ ...running, commandId: "command-2", current: haiku, pinned: true });
      expect(yield* decisions.scorecard).toMatchObject({ changed: 0, overridden: 0 });
      // The router moves a second thread to Opus; two messages later the person moves it back.
      const second = { ...message, threadId: "thread-2", commandId: "command-3" };
      const opus = {
        instanceId: a,
        model: "claude-opus-5",
        options: [{ id: "effort", value: "high" }],
      };
      yield* routing.select(second);
      yield* routing.select({ ...second, commandId: "command-4", newThread: false, current: opus });
      yield* routing.select({ ...second, commandId: "command-5", newThread: false, pinned: true });
      expect(yield* decisions.scorecard).toMatchObject({ changed: 1, overridden: 1 });
    }).pipe(
      Effect.provide(routingLayerWith({ settings: { routingMode: "automatic" } })),
      Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([claude])),
    ),
  );

  effectIt.effect("a pick that changed a model outlives the trimmed history and is counted", () =>
    Effect.gen(function* () {
      const routing = yield* RoutingService.RoutingService;
      const decisions = yield* RoutingDecisionStore.RoutingDecisionStore;
      yield* routing.select(message);
      const kept = yield* decisions.lastForThread("thread-1");
      // More than a full history of messages that changed nothing.
      for (let index = 0; index < 505; index++)
        yield* decisions.record({
          ...kept!,
          commandId: `quiet-${index}`,
          threadId: "thread-quiet",
          decidedAt: DateTime.formatIso(DateTime.makeUnsafe(now + 60_000 + index)),
          fromModel: "claude-opus-5",
          fromEffort: "high",
        });
      const { moves } = yield* decisions.movedThreads;
      expect(moves).toEqual([
        expect.objectContaining({ fromModel: "claude-sonnet-5", toModel: "claude-opus-5" }),
      ]);
      // No price table in this suite: the move is reported as unpriced, not as a saving.
      const preview = yield* routing.preview({ instanceId: a, task: "", cwd: null });
      expect(preview.scorecard?.savings).toMatchObject({
        unpricedThreads: 1,
        lighter: { threads: 0 },
      });
      // Moved back by hand, it is no longer counted at all.
      yield* decisions.markOverridden("command-1");
      expect((yield* decisions.movedThreads).moves).toEqual([]);
    }).pipe(
      Effect.provide(routingLayerWith({ settings: { routingMode: "automatic" } })),
      Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([claude])),
    ),
  );

  effectIt.effect("a hand-picked model is not rerouted and counts against the last pick", () =>
    Effect.gen(function* () {
      const routing = yield* RoutingService.RoutingService;
      const decisions = yield* RoutingDecisionStore.RoutingDecisionStore;
      yield* routing.select(message);
      const pinned = { instanceId: a, model: "claude-haiku-5" };
      expect(
        yield* routing.select({
          ...message,
          commandId: "command-2",
          current: pinned,
          pinned: true,
        }),
      ).toEqual({ selection: pinned, skill: null });
      expect(yield* decisions.scorecard).toMatchObject({ total: 1, changed: 1, overridden: 1 });
      // Keeping the router's model but choosing another effort is an override too.
      yield* routing.select({ ...message, commandId: "command-3" });
      yield* routing.select({
        ...message,
        commandId: "command-4",
        current: {
          instanceId: a,
          model: "claude-opus-5",
          options: [{ id: "effort", value: "low" }],
        },
        pinned: true,
      });
      expect(yield* decisions.scorecard).toMatchObject({ total: 2, overridden: 2 });
    }).pipe(
      Effect.provide(routingLayerWith({ settings: { routingMode: "automatic" } })),
      Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([claude])),
    ),
  );

  effectIt.effect("a pick holds unless the person lets Auto-Pilot change it", () =>
    Effect.gen(function* () {
      const pinned = { instanceId: a, model: "claude-haiku-5" };
      const request = { ...message, current: pinned, pinned: true };
      const held = yield* select(request, { settings: { routingMode: "automatic" } });
      expect(held.selection).toEqual(pinned);
      const moved = yield* select(request, {
        settings: { routingMode: "automatic", autoPilotChangeModelChoice: true },
      });
      expect(moved.selection).not.toEqual(pinned);
      expect(moved.last).toMatchObject({ applied: true, toModel: "claude-opus-5" });
    }),
  );

  effectIt.effect("falls back to local rules when the selection budget blocks Jev", () =>
    Effect.gen(function* () {
      const { last } = yield* select(message, {
        advisor: {
          configured: Effect.succeed(true),
          assess: () => Effect.fail(new RoutingJudgmentError({ reason: "budget_blocked" })),
        },
      });
      expect(last).toMatchObject({ judge: "local", toModel: "claude-opus-5" });
    }),
  );

  effectIt.effect("uses Jev's judgment when it answers", () =>
    Effect.gen(function* () {
      const { last } = yield* select(message, {
        advisor: {
          configured: Effect.succeed(true),
          assess: () =>
            Effect.succeed({
              requestId: "test",
              receiptId: "receipt",
              model: "typesafe/jev-1.13",
              costMicroUsd: 10,
              inputTokens: 10,
              capability: "basic",
              effort: "low",
              skillName: null,
              confidence: { capability: 0.7, effort: 0.9, skill: 0 },
            }),
        },
      });
      expect(last).toMatchObject({ judge: "jev", toModel: "claude-haiku-5", toEffort: "low" });
    }),
  );

  const jevSays = (
    capability: "basic" | "standard" | "advanced" | "unknown",
    effort: "low" | "medium" | "high",
    confidence: number,
  ) => ({
    configured: Effect.succeed(true),
    assess: () =>
      Effect.succeed({
        requestId: "test",
        receiptId: "receipt",
        model: "typesafe/jev-1.13",
        costMicroUsd: 10,
        inputTokens: 10,
        capability,
        effort,
        skillName: null,
        confidence: { capability: confidence, effort: confidence, skill: 0 },
      }),
  });

  effectIt.effect("caches full context and records cache, reuse, and context invalidation", () => {
    const tasks: string[] = [];
    const advisor = jevSays("advanced", "high", 0.95);
    return Effect.gen(function* () {
      const routing = yield* RoutingService.RoutingService;
      const decisions = yield* RoutingDecisionStore.RoutingDecisionStore;
      const request = {
        ...message,
        latestTaskSummary: "Billing migration",
        projectContext: "Payments",
        text: "START " + "x".repeat(12_000) + " END: protect production data",
      };
      yield* routing.select(request);
      expect(tasks[0]?.length).toBeLessThanOrEqual(8_000);
      expect(tasks[0]).toContain("START");
      expect(tasks[0]).toContain("END: protect production data");

      yield* routing.select({ ...request, commandId: "cached" });
      expect(tasks).toHaveLength(1);
      expect(
        (yield* decisions.lastForThread(message.threadId))?.diagnostics?.classificationSource,
      ).toBe("cache");
      yield* routing.select({
        ...request,
        commandId: "changed",
        latestTaskSummary: "Security migration",
      });
      expect(tasks).toHaveLength(2);
      const reply = yield* routing.select({
        ...request,
        commandId: "reply",
        newThread: false,
        text: "thanks",
      });
      expect(reply.selection).toEqual(current);
      expect(tasks).toHaveLength(2);
      expect(
        (yield* decisions.lastForThread(message.threadId))?.diagnostics?.classificationSource,
      ).toBe("reused");
      expect(
        (yield* decisions.forThread(message.threadId)).some((decision) =>
          decision.reason.includes("protect production data"),
        ),
      ).toBe(false);
    }).pipe(
      Effect.provide(
        routingLayerWith({
          settings: { routingMode: "automatic" },
          advisor: {
            ...advisor,
            assess: (request) => {
              tasks.push(request.task);
              return advisor.assess();
            },
          },
        }),
      ),
      Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([claude])),
    );
  });

  effectIt.effect("records a four-second classification timeout and dispatches safe fallback", () =>
    Effect.gen(function* () {
      const routing = yield* RoutingService.RoutingService;
      const decisions = yield* RoutingDecisionStore.RoutingDecisionStore;
      const fiber = yield* Effect.forkChild(routing.select(message));
      yield* TestClock.adjust("4 seconds");
      const result = yield* Fiber.join(fiber);
      expect(result.selection.instanceId).toBe(current.instanceId);
      expect((yield* decisions.lastForThread(message.threadId))?.diagnostics).toMatchObject({
        classificationSource: "timeout",
        classificationMs: 4_000,
        reasonCode: "classification_timeout",
      });
    }).pipe(
      Effect.provide(
        routingLayerWith({
          settings: { routingMode: "automatic" },
          advisor: { configured: Effect.succeed(true), recover: () => Effect.never },
        }),
      ),
      Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([claude])),
    ),
  );

  effectIt.effect("shadow evidence can disagree without changing legacy dispatch", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const routing = yield* RoutingService.RoutingService;
      const decisions = yield* RoutingDecisionStore.RoutingDecisionStore;
      const result = yield* routing.select({ ...message, text: "What is this variable?" });
      const recorded = yield* decisions.lastForThread(message.threadId);
      expect(result.selection.model).toBe("claude-haiku-5");
      expect(recorded?.toModel).toBe(result.selection.model);
      expect(recorded?.diagnostics?.shadow).toMatchObject({
        model: "claude-opus-5",
        changed: true,
      });
      expect(
        recorded?.diagnostics?.candidates.find((candidate) => candidate.model === "claude-haiku-5"),
      ).toMatchObject({
        eligible: false,
        reasons: expect.arrayContaining(["capability_evidence_missing"]),
      });
      const preview = yield* routing.preview({ ...input, threadId: message.threadId });
      expect(preview.autoPilotPolicy).toBe("quality-shadow");
      expect(preview.dismissedSkills).toEqual([]);
    }).pipe(
      Effect.provide(
        routingLayerWith({
          settings: {
            routingMode: "automatic",
            autoPilotCapabilities: {
              opus: {
                instanceId: a,
                model: "claude-opus-5",
                provenance: { source: "operator", reference: "offline verified" },
                verifiedAt: "2026-10-01T00:00:00Z",
                taskClasses: {
                  editing: 3,
                  "repo-investigation": 3,
                  debugging: 3,
                  writing: 3,
                  attachments: 3,
                  delegation: 3,
                },
                tools: ["read", "edit", "shell"],
                attachments: [],
                contextTokens: 200_000,
                efforts: ["low", "medium", "high", "default"],
              },
            },
          },
          advisor: jevSays("basic", "low", 0.99),
        }),
      ),
      Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([claude])),
    ),
  );

  effectIt.effect("dismissed automatic skills stay dismissed while explicit skills win", () =>
    Effect.gen(function* () {
      const routing = yield* RoutingService.RoutingService;
      const catalog = yield* ManagedSkillCatalog.ManagedSkillCatalog;
      const decisions = yield* RoutingDecisionStore.RoutingDecisionStore;
      const entry = yield* catalog.admit({
        id: "reel-review",
        name: "Reel Review",
        description: "Review billing",
        source: "fixture",
        sourceRevision: "1",
        sourceSha256: "a".repeat(64),
        reviewNote: "Fixture",
        permissions: [],
        projectRoots: [],
        dependencies: [],
        stages: [{ stage: "implement", instructions: "Check billing carefully." }],
      });
      yield* catalog.setEnabled({ ...entry, enabled: true });
      expect((yield* routing.select(message)).skill).toBeNull();
      expect(
        (yield* routing.select({
          ...message,
          commandId: "explicit",
          text: "Use $reel-review to check billing",
        })).skill,
      ).toContain("Check billing carefully.");
      expect((yield* decisions.lastForThread(message.threadId))?.skillIds).toEqual(["reel-review"]);
      expect((yield* decisions.lastForThread(message.threadId))?.skillName).toBe("Reel Review");
      expect((yield* decisions.lastForThread(message.threadId))?.skillReasons).toEqual([
        "Explicitly requested.",
      ]);
      expect(
        (yield* routing.select({
          ...message,
          commandId: "selection-only",
          text: "Use $reel-review to check billing",
          attachSkills: false,
        })).skill,
      ).toBeNull();
      expect((yield* decisions.lastForThread(message.threadId))?.skillIds).toBeUndefined();

      expect(
        (yield* routing.preview({ ...input, threadId: message.threadId })).dismissedSkills,
      ).toEqual(["reel-review"]);
    }).pipe(
      Effect.provide(
        routingLayerWith({
          settings: {
            routingMode: "automatic",
            autoPilotDismissedSkills: { "thread-1": ["reel-review"] },
          },
          advisor: {
            ...jevSays("advanced", "high", 0.99),
            assess: () =>
              jevSays("advanced", "high", 0.99)
                .assess()
                .pipe(Effect.map((advice) => ({ ...advice, skillName: "managed:reel-review" }))),
          },
        }),
      ),
      Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([claude])),
    ),
  );

  effectIt.effect(
    "held shadow evaluations never fetch endpoint prices or launch model probes",
    () => {
      const checked: string[] = [];
      const rateRequests: string[] = [];
      return Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const routing = yield* RoutingService.RoutingService;
        const decisions = yield* RoutingDecisionStore.RoutingDecisionStore;
        yield* routing.select({ ...message, newThread: false });
        expect(checked).toEqual([]);
        expect(rateRequests).toEqual([]);
        const recorded = yield* decisions.lastForThread(message.threadId);
        expect(
          recorded?.diagnostics?.candidates.find((candidate) => candidate.instanceId === b),
        ).toMatchObject({
          eligible: false,
          reasons: expect.arrayContaining([
            "model_unchecked",
            "paid_route_not_authorized",
            "paid_budget",
          ]),
        });
      }).pipe(
        Effect.provide(
          routingLayerWith({
            settings: {
              routingMode: "automatic",
              autoPilotPaidUse: "cheapest",
              autoPilotAccounts: { [b]: { billing: "paid", use: true } },
            },
            autoPilot: { checked, rateRequests },
          }),
        ),
        Effect.provideService(
          ProviderRegistry.ProviderRegistry,
          mockRegistry([
            claude,
            provider({
              instanceId: b,
              models: [
                { slug: "paid-model", name: "Paid model", isCustom: true, capabilities: null },
              ],
            }),
          ]),
        ),
      );
    },
  );

  effectIt.effect("harder follow-ups recommend at most one shadow escalation per task", () => {
    const profiles = Object.fromEntries(
      ["claude-sonnet-5", "claude-opus-5"].map((model) => [
        model,
        {
          instanceId: a,
          model,
          provenance: { source: "operator" as const, reference: "offline verified" },
          verifiedAt: "2026-10-01T00:00:00Z",
          taskClasses: { editing: model === "claude-sonnet-5" ? (1 as const) : (3 as const) },
          tools: ["read", "edit", "shell"],
          attachments: [],
          contextTokens: 200_000,
          efforts: ["low", "medium", "high", "default"],
        },
      ]),
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const routing = yield* RoutingService.RoutingService;
      const decisions = yield* RoutingDecisionStore.RoutingDecisionStore;
      yield* routing.select({ ...message, newThread: false, text: "What is this variable?" });
      yield* routing.select({
        ...message,
        commandId: "harder",
        newThread: false,
        text: "Design the architecture and refactor the distributed system",
      });
      expect((yield* decisions.lastForThread(message.threadId))?.diagnostics?.shadow).toMatchObject(
        { model: "claude-opus-5", reason: "quality_escalation", changed: true },
      );
      const escalation = (yield* decisions.lastForThread(message.threadId))!;
      for (let index = 1; index <= 51; index++) {
        yield* decisions.record({
          ...escalation,
          commandId: `later-${index}`,
          decidedAt: DateTime.formatIso(DateTime.makeUnsafe(now + index)),
          diagnostics: {
            ...escalation.diagnostics!,
            shadow: {
              model: current.model,
              instanceId: current.instanceId,
              changed: false,
              reason: "task_stable",
            },
          },
        });
      }
      yield* TestClock.setTime(now + 100);
      expect(
        (yield* decisions.forThread(message.threadId)).some(
          (decision) => decision.commandId === "harder",
        ),
      ).toBe(false);
      const result = yield* routing.select({
        ...message,
        commandId: "again",
        newThread: false,
        text: "Design the architecture and refactor the distributed system",
      });
      expect(result.selection).toEqual(current);
      expect((yield* decisions.lastForThread(message.threadId))?.diagnostics?.shadow?.reason).toBe(
        "task_escalation_limit",
      );
    }).pipe(
      Effect.provide(
        routingLayerWith({
          settings: { routingMode: "automatic", autoPilotCapabilities: profiles },
        }),
      ),
      Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([claude])),
    );
  });

  effectIt.effect(
    "a pinned Try Stronger retry records correction against the completed routed attempt",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const routing = yield* RoutingService.RoutingService;
        const decisions = yield* RoutingDecisionStore.RoutingDecisionStore;
        const sql = yield* SqlClient.SqlClient;
        const encode = encodeRoutingFixture;
        const first = yield* routing.select({ ...message, messageId: "original-message" });
        yield* sql`INSERT INTO orchestration_events
          (event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json,application_event_version)
          VALUES ('completed-event','thread',${message.threadId},1,'run.created',${timestamp},'server',${encode({ id: "completed-run", activeAttemptId: "completed-attempt", userMessageId: "original-message", modelSelection: first.selection })},'{}',2)`;

        yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id,thread_id,ordinal,provider,provider_instance_id,status,requested_at,payload_json)
        VALUES ('completed-run',${message.threadId},1,${a},${a},'completed',${timestamp},${encode({ userMessageId: "original-message", modelSelection: first.selection })})`;
        yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
        (attempt_id,thread_id,run_id,attempt_ordinal,root_node_id,provider,provider_instance_id,provider_thread_id,status,payload_json)
        VALUES ('completed-attempt',${message.threadId},'completed-run',1,'root',${a},${a},'native','completed',${encode({ completedAt: timestamp })})`;
        const retry = {
          ...message,
          commandId: "retry",
          messageId: "retry-message",
          pinned: true,
          newThread: false,
          text: "That didn't work. Please try that again.",
        };
        expect((yield* routing.select(retry)).selection).toEqual(current);
        yield* routing.select(retry);
        expect((yield* decisions.daily).outcomes.user_correction).toBe(1);
        expect((yield* decisions.qualityHistoryForThread(message.threadId)).outcomes).toMatchObject(
          [
            {
              turnId: "completed-attempt",
              kind: "user_correction",
              evidence: "user-correction:retry-message",
            },
          ],
        );
      }).pipe(
        Effect.provide(routingLayerWith({ settings: { routingMode: "automatic" } })),
        Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([claude])),
      ),
  );

  effectIt.effect("an unsure Jev moves nothing, whatever keywords the message holds", () =>
    Effect.gen(function* () {
      // "Refactor", "review" and "plan" would send this to Opus on keyword rules alone.
      const { selection, last } = yield* select(message, { advisor: jevSays("basic", "low", 0.4) });
      expect(selection).toEqual(current);
      expect(last).toMatchObject({ judge: "jev", toModel: "claude-sonnet-5" });
    }),
  );

  effectIt.effect("text that is no task on its own changes neither model nor effort", () =>
    Effect.gen(function* () {
      const { selection } = yield* select(
        { ...message, text: "try now" },
        { advisor: jevSays("unknown", "low", 0.95) },
      );
      expect(selection).toEqual(current);
    }),
  );

  effectIt.effect("a model chosen from outside the ladder is not moved down to its top rung", () =>
    Effect.gen(function* () {
      const withFable = {
        ...claude,
        models: [
          {
            slug: "claude-fable-5",
            name: "claude-fable-5",
            isCustom: false,
            capabilities: { optionDescriptors: [effort] },
          },
          ...claude.models.map((model) => ({
            ...model,
            isDefault: model.slug === "claude-opus-5",
          })),
        ],
      };
      const fable = { instanceId: a, model: "claude-fable-5" };
      const hard = yield* select(
        { ...message, current: fable },
        { advisor: jevSays("advanced", "high", 0.9) },
        [withFable],
      );
      expect(hard.last).toMatchObject({ toModel: "claude-fable-5", toEffort: "high" });
      expect(hard.last?.reason).toContain("outside Auto's three");
      // The account's default is where threads start, so it still moves.
      const fromDefault = yield* select(
        { ...message, current: { instanceId: a, model: "claude-opus-5" } },
        {
          advisor: jevSays("standard", "medium", 0.9),
          settings: { routingLadders: { [a]: { standard: "claude-sonnet-5" } } },
        },
        [withFable],
      );
      expect(fromDefault.last?.toModel).toBe("claude-sonnet-5");
    }),
  );

  effectIt.effect(
    "a model chosen above the top rung steps down to it after a compaction or split",
    () =>
      Effect.gen(function* () {
        const fable = { instanceId: a, model: "claude-fable-5" };
        const routing = yield* RoutingService.RoutingService;
        const decisions = yield* RoutingDecisionStore.RoutingDecisionStore;
        const started = yield* routing.select({ ...message, current: fable });
        expect(started.selection.model).toBe("claude-fable-5");
        const at = Date.parse((yield* decisions.lastForThread("thread-1"))!.decidedAt);
        const running = {
          ...message,
          commandId: "command-2",
          newThread: false,
          current: started.selection,
          text: "Production outage: I think there is a race condition in the queue",
        };
        // No compaction: held on Fable, as any mid-thread message is.
        const held = yield* routing.select(running);
        expect(held.selection.model).toBe("claude-fable-5");
        // Compacted since: even hard work goes to the top rung, not further down.
        const compacted = yield* routing.select({
          ...running,
          commandId: "command-3",
          compactedAt: DateTime.formatIso(DateTime.makeUnsafe(at + 60_000)),
        });
        expect(compacted.selection.model).toBe("claude-opus-5");
        expect((yield* decisions.lastForThread("thread-1"))?.reason).toContain(
          "stepped down from claude-fable-5 to claude-opus-5 after the compaction",
        );
        // A split child starts on Opus; a plain new Fable thread does not.
        const child = yield* routing.select({
          ...message,
          commandId: "command-4",
          threadId: "thread:split:command-x:0",
          current: fable,
          splitChild: true,
        });
        expect(child.selection.model).toBe("claude-opus-5");
        const fresh = yield* routing.select({
          ...message,
          commandId: "command-5",
          threadId: "thread-2",
          current: fable,
        });
        expect(fresh.selection.model).toBe("claude-fable-5");
      }).pipe(
        Effect.provide(routingLayerWith({ settings: { routingMode: "automatic" } })),
        Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([fableAccount])),
      ),
  );

  effectIt.effect("effort goes up for any task and down only for a simple one", () =>
    Effect.gen(function* () {
      const onHigh = { ...current, options: [{ id: "effort", value: "high" }] };
      const onLow = { ...current, options: [{ id: "effort", value: "low" }] };
      const ordinary = yield* select(
        { ...message, current: onHigh },
        { advisor: jevSays("standard", "low", 0.9) },
      );
      expect(ordinary.last).toMatchObject({ toModel: "claude-sonnet-5", toEffort: "high" });
      expect(ordinary.last?.reason).toContain("only simple tasks are turned down");
      const simple = yield* select(
        { ...message, current: onHigh },
        { advisor: jevSays("basic", "low", 0.9) },
      );
      expect(simple.last).toMatchObject({ toModel: "claude-haiku-5", toEffort: "low" });
      const hard = yield* select(
        { ...message, current: onLow },
        { advisor: jevSays("advanced", "high", 0.9) },
      );
      expect(hard.last).toMatchObject({ toModel: "claude-opus-5", toEffort: "high" });
    }),
  );

  effectIt.effect("writing for a reader is never turned down, other simple tasks still are", () =>
    Effect.gen(function* () {
      const onHigh = { ...current, options: [{ id: "effort", value: "high" }] };
      const writing = yield* select(
        { ...message, text: "write the download page", current: onHigh },
        { advisor: jevSays("basic", "low", 0.9) },
      );
      expect(writing.last).toMatchObject({ toModel: "claude-sonnet-5", toEffort: "high" });
      expect(writing.last?.reason).toContain("writing for a reader is never turned down");
      const fresh = yield* select(
        { ...message, text: "update my résumé" },
        { advisor: jevSays("basic", "low", 0.9) },
      );
      expect(fresh.last).toMatchObject({ toModel: "claude-sonnet-5", toEffort: "medium" });
      const simple = yield* select(
        { ...message, text: "what does this function do?" },
        { advisor: jevSays("basic", "low", 0.9) },
      );
      expect(simple.last).toMatchObject({ toModel: "claude-haiku-5", toEffort: "low" });
      expect(simple.last?.reason).not.toContain("writing for a reader");
    }),
  );

  effectIt.effect(
    "held threads without automatic skills skip classification; new requests classify",
    () =>
      Effect.gen(function* () {
        const tasks: string[] = [];
        const advisor = {
          configured: Effect.succeed(true),
          assess: (request: { task: string }) => {
            tasks.push(request.task);
            return Effect.fail(new RoutingJudgmentError({ reason: "budget_blocked" }));
          },
        };
        // Held at the top of its account (Opus): the judge could not move it, so it is not asked.
        const running = {
          ...message,
          newThread: false,
          current: { instanceId: a, model: "claude-opus-5" },
        };
        yield* select({ ...running, text: "i ran it, try now" }, { advisor });
        expect(tasks).toEqual([]);
        yield* select(
          { ...running, text: "Now add the same check to the invoice export page" },
          {
            advisor,
          },
        );
        expect(tasks).toEqual([]);
        // The same few words opening a thread are all there is to judge, so they are sent.
        yield* select({ ...message, text: "try now" }, { advisor });
        expect(tasks).toEqual(["try now"]);
        // Held below the top (Sonnet), a real request is judged: it may step up.
        yield* select(
          { ...running, current, text: "Now add the same check to the invoice export page" },
          { advisor },
        );
        expect(tasks).toEqual(["try now", "Now add the same check to the invoice export page"]);
      }),
  );

  describe("held threads step up, never down (2026-11-12)", () => {
    const running = {
      ...message,
      commandId: "command-held",
      newThread: false,
      current: { instanceId: a, model: "claude-sonnet-5" },
      text: "Now trace the race condition through the billing worker and fix it",
    };
    effectIt.effect("a confident hard verdict raises a held Sonnet thread to the top", () =>
      Effect.gen(function* () {
        const { selection, last } = yield* select(running, {
          advisor: jevSays("advanced", "high", 0.85),
        });
        expect(selection.model).toBe("claude-opus-5");
        expect(last?.reason).toContain("Stepped up from claude-sonnet-5 to claude-opus-5");
        expect(last?.diagnostics?.reasonCode).toBe("held_thread_stepped_up");
      }),
    );
    effectIt.effect("an unsure judge, a pinned model or easy work keeps it", () =>
      Effect.gen(function* () {
        const unsure = yield* select(running, { advisor: jevSays("advanced", "high", 0.75) });
        expect(unsure.selection).toEqual(running.current);
        const pinned = yield* select(
          { ...running, pinned: true },
          { advisor: jevSays("advanced", "high", 0.95) },
        );
        expect(pinned.selection).toEqual(running.current);
        const easy = yield* select(running, { advisor: jevSays("basic", "low", 0.95) });
        expect(easy.selection).toEqual(running.current);
      }),
    );
    effectIt.effect("never moves a held thread down", () =>
      Effect.gen(function* () {
        const atTop = { ...running, current: { instanceId: a, model: "claude-opus-5" } };
        const { selection } = yield* select(atTop, { advisor: jevSays("basic", "low", 0.95) });
        expect(selection).toEqual(atTop.current);
      }),
    );
  });

  describe("Fable's own allowance is guarded with pacing off (2026-11-12)", () => {
    const fable = { instanceId: a, model: "claude-fable-5" };
    // Fable's week is 43% gone and 70% used: ahead of pace, short of its limit.
    const fableAhead = {
      ...fableAccount,
      usageLimits: {
        checkedAt: timestamp,
        windows: [
          { id: "seven_day", kind: "weekly" as const, label: "Weekly", usedPercent: 20 },
          {
            id: "seven_day_fable",
            kind: "weekly" as const,
            label: "Weekly · Fable",
            usedPercent: 70,
            resetsAt: DateTime.formatIso(DateTime.makeUnsafe(now + 4 * 24 * 3_600_000)),
          },
        ],
      },
    };
    const settings = {
      routingMode: "automatic" as const,
      routingPacing: false,
      defaultModelSelection: fable,
    };
    effectIt.effect("a new thread on the Fable default runs on Opus instead", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        // An unsure verdict keeps the default, so it would start on Fable.
        const { selection, last } = yield* select(
          { ...message, current: fable },
          { advisor: jevSays("advanced", "high", 0.3), settings },
          [fableAhead],
        );
        expect(selection).toMatchObject({ instanceId: a, model: "claude-opus-5" });
        expect(last?.reason).toContain("claude-fable-5's own weekly allowance is ahead of pace");
      }),
    );
    effectIt.effect("a held thread stepping up to the Fable default goes to Opus instead", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const { selection, last } = yield* select(
          {
            ...message,
            commandId: "command-held",
            newThread: false,
            current,
            text: "Now trace the race condition through the billing worker and fix it",
          },
          { advisor: jevSays("advanced", "high", 0.9), settings },
          [fableAhead],
        );
        expect(selection).toMatchObject({ instanceId: a, model: "claude-opus-5" });
        expect(last?.reason).toContain("Stepped up from claude-sonnet-5 to claude-opus-5");
        expect(last?.reason).toContain("ahead of pace");
      }),
    );
  });

  describe("work an agent starts without naming a model (2026-11-12)", () => {
    effectIt.effect("never runs above the parent's model", () =>
      Effect.gen(function* () {
        const { selection, last } = yield* select(
          { ...message, ceiling: { instanceId: a, model: "claude-sonnet-5" } },
          { advisor: jevSays("advanced", "high", 0.95) },
        );
        expect(selection.model).toBe("claude-sonnet-5");
        expect(last?.reason).toContain(
          "work an agent started without naming a model runs at most on claude-sonnet-5",
        );
      }),
    );
    effectIt.effect("is not capped when the parent runs at the top", () =>
      Effect.gen(function* () {
        const { selection } = yield* select(
          { ...message, ceiling: { instanceId: a, model: "claude-opus-5" } },
          { advisor: jevSays("advanced", "high", 0.95) },
        );
        expect(selection.model).toBe("claude-opus-5");
      }),
    );
  });

  effectIt.effect("saving usage never leaves hard work on the lowest effort", () =>
    Effect.gen(function* () {
      const { last } = yield* select(message, {
        advisor: jevSays("advanced", "medium", 0.9),
        settings: { routingPreference: "save" },
      });
      expect(last).toMatchObject({ toModel: "claude-opus-5", toEffort: "medium" });
    }),
  );

  effectIt.effect("attaches the skill Jev picked, unless the message already carries one", () =>
    Effect.gen(function* () {
      const routing = yield* RoutingService.RoutingService;
      const catalog = yield* ManagedSkillCatalog.ManagedSkillCatalog;
      const decisions = yield* RoutingDecisionStore.RoutingDecisionStore;
      const entry = yield* catalog.admit({
        id: "billing-review",
        name: "Billing Review",
        description: "Review billing migrations",
        source: "local:fixture",
        sourceRevision: "1",
        sourceSha256: "a".repeat(64),
        reviewNote: "Fixture",
        permissions: ["read the repository"],
        projectRoots: [],
        dependencies: [],
        stages: [{ stage: "implement", instructions: "Check every migration twice." }],
      });
      yield* catalog.setEnabled({ ...entry, enabled: true });
      const routed = yield* routing.select(message);
      expect(routed.skill).toContain(`[Workbench skill billing-review@${entry.revision}`);
      expect(routed.skill).toContain("Check every migration twice.");
      expect(yield* decisions.lastForThread("thread-1")).toMatchObject({
        skillName: "Billing Review",
      });
      const already = yield* routing.select({
        ...message,
        commandId: "command-2",
        text: `${message.text}\n\n${routed.skill}`,
      });
      expect(already.skill).toBeNull();
    }).pipe(
      Effect.provide(
        routingLayerWith({
          settings: { routingMode: "automatic" },
          advisor: {
            configured: Effect.succeed(true),
            assess: () =>
              Effect.succeed({
                requestId: "test",
                receiptId: "receipt",
                model: "typesafe/jev-1.13",
                costMicroUsd: 10,
                inputTokens: 10,
                capability: "advanced",
                effort: "high",
                skillName: "managed:billing-review",
                confidence: { capability: 0.9, effort: 0.9, skill: 0.9 },
              }),
          },
        }),
      ),
      Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([claude])),
    ),
  );

  const admitBilling = (catalog: ManagedSkillCatalog.ManagedSkillCatalog["Service"]) =>
    catalog
      .admit({
        id: "billing-review",
        name: "Billing Review",
        description: "Review billing migrations",
        source: "local:fixture",
        sourceRevision: "1",
        sourceSha256: "c".repeat(64),
        reviewNote: "Fixture",
        permissions: ["read the repository"],
        projectRoots: [],
        dependencies: [],
        stages: [{ stage: "implement", instructions: "Check every migration twice." }],
      })
      .pipe(Effect.tap((entry) => catalog.setEnabled({ ...entry, enabled: true })));
  const jevPicksBilling = {
    configured: Effect.succeed(true),
    assess: () =>
      Effect.succeed({
        requestId: "test",
        receiptId: "receipt",
        model: "jev-1.13.0",
        costMicroUsd: 10,
        inputTokens: 10,
        capability: "standard" as const,
        effort: "medium" as const,
        skillName: "managed:billing-review",
        skillNames: ["managed:billing-review"],
        confidence: { capability: 0.9, effort: 0.9, skill: 0.9 },
      }),
  };
  const withBillingPicked = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provide(
        routingLayerWith({ settings: { routingMode: "automatic" }, advisor: jevPicksBilling }),
      ),
      Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([claude])),
    );

  effectIt.effect("a follow-up never gets a skill picked for it", () =>
    Effect.gen(function* () {
      const routing = yield* RoutingService.RoutingService;
      yield* admitBilling(yield* ManagedSkillCatalog.ManagedSkillCatalog);
      const first = yield* routing.select(message);
      expect(first.skill).toContain("Check every migration twice.");
      const second = yield* routing.select({
        ...message,
        threadId: "thread-2",
        newThread: false,
        text: "Now go through the March invoices and tell me which ones are wrong",
      });
      expect(second.skill).toBeNull();
    }).pipe(withBillingPicked),
  );

  effectIt.effect("a skill the thread already had is not attached again", () =>
    Effect.gen(function* () {
      const routing = yield* RoutingService.RoutingService;
      yield* admitBilling(yield* ManagedSkillCatalog.ManagedSkillCatalog);
      expect((yield* routing.select(message)).skill).toContain("Check every migration twice.");
      // Jev picks it again and the person names it: it is already in the conversation.
      const again = yield* routing.select({
        ...message,
        commandId: "command-2",
        text: `${message.text} Use $billing-review for it.`,
      });
      expect(again.skill).toBeNull();
      // Another thread has not had it yet.
      const other = yield* routing.select({
        ...message,
        commandId: "command-3",
        threadId: "thread-2",
      });
      expect(other.skill).toContain("Check every migration twice.");
    }).pipe(withBillingPicked),
  );

  effectIt.effect("attaches no skill to text Jev calls no task of its own", () =>
    Effect.gen(function* () {
      const routing = yield* RoutingService.RoutingService;
      const catalog = yield* ManagedSkillCatalog.ManagedSkillCatalog;
      const entry = yield* catalog.admit({
        id: "deploy-check",
        name: "Deploy Check",
        description: "Verify a deploy",
        source: "local:fixture",
        sourceRevision: "1",
        sourceSha256: "b".repeat(64),
        reviewNote: "Fixture",
        permissions: ["read the repository"],
        projectRoots: [],
        dependencies: [],
        stages: [{ stage: "implement", instructions: "Check the release." }],
      });
      yield* catalog.setEnabled({ ...entry, enabled: true });
      const routed = yield* routing.select({
        ...message,
        newThread: false,
        text: "finish everything first and THEN we will get to that other part",
      });
      expect(routed.skill).toBeNull();
    }).pipe(
      Effect.provide(
        routingLayerWith({
          settings: { routingMode: "automatic" },
          advisor: {
            configured: Effect.succeed(true),
            assess: () =>
              Effect.succeed({
                requestId: "test",
                receiptId: "receipt",
                model: "typesafe/jev-1.13",
                costMicroUsd: 10,
                inputTokens: 10,
                capability: "unknown",
                effort: "low",
                skillName: "managed:deploy-check",
                confidence: { capability: 0.9, effort: 0.9, skill: 0.9 },
              }),
          },
        }),
      ),
      Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([claude])),
    ),
  );

  effectIt.effect("attaches every skill Jev rated relevant, and a named skill without Jev", () =>
    Effect.gen(function* () {
      const routing = yield* RoutingService.RoutingService;
      const catalog = yield* ManagedSkillCatalog.ManagedSkillCatalog;
      const decisions = yield* RoutingDecisionStore.RoutingDecisionStore;
      const admit = (id: string, name: string) =>
        catalog
          .admit({
            id,
            name,
            description: `${name} description`,
            source: "local:fixture",
            sourceRevision: "1",
            sourceSha256: "a".repeat(64),
            reviewNote: "Fixture",
            permissions: [],
            projectRoots: [],
            dependencies: [],
            stages: [{ stage: "implement", instructions: `Follow ${name}.` }],
          })
          .pipe(Effect.tap((entry) => catalog.setEnabled({ ...entry, enabled: true })));
      yield* admit("billing-review", "Billing Review");
      yield* admit("migrations", "Migrations");
      yield* admit("premortem", "Premortem");
      const routed = yield* routing.select(message);
      expect(routed.skill).toContain("Follow Billing Review.");
      expect(routed.skill).toContain("Follow Migrations.");
      expect(routed.skill).not.toContain("Follow Premortem.");
      expect(yield* decisions.lastForThread("thread-1")).toMatchObject({
        skillName: "Billing Review",
        skillNames: ["Billing Review", "Migrations"],
        skillReasons: [
          "Selected by Jev for this request. Skill scope: Billing Review description",
          "Selected by Jev for this request. Skill scope: Migrations description",
        ],
      });
      // A skill named in the message is attached first, whatever Jev thought.
      const named = yield* routing.select({
        ...message,
        commandId: "command-2",
        threadId: "thread-2",
        text: `${message.text} Use $premortem first.`,
      });
      expect(named.skill?.indexOf("Follow Premortem.")).toBeLessThan(
        named.skill?.indexOf("Follow Billing Review.") ?? -1,
      );
    }).pipe(
      Effect.provide(
        routingLayerWith({
          settings: { routingMode: "automatic" },
          advisor: {
            configured: Effect.succeed(true),
            assess: () =>
              Effect.succeed({
                requestId: "test",
                receiptId: "receipt",
                model: "jev-1.13.0",
                costMicroUsd: 10,
                inputTokens: 10,
                capability: "advanced",
                effort: "high",
                skillName: "managed:billing-review",
                skillNames: ["managed:billing-review", "managed:migrations"],
                confidence: { capability: 0.9, effort: 0.9, skill: 0.9 },
              }),
          },
        }),
      ),
      Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([claude])),
    ),
  );

  const seen: string[][] = [];
  effectIt.effect("shows Jev one candidate for a skill that arrived twice", () =>
    Effect.gen(function* () {
      seen.length = 0;
      const routing = yield* RoutingService.RoutingService;
      const catalog = yield* ManagedSkillCatalog.ManagedSkillCatalog;
      const admit = (id: string, source: string, sha: string) =>
        catalog
          .admit({
            id,
            name: id,
            description: "Find the root cause of a bug.",
            source,
            sourceRevision: "1",
            sourceSha256: sha.repeat(64),
            reviewNote: "Fixture",
            permissions: [],
            projectRoots: [],
            dependencies: [],
            stages: [{ stage: "implement", instructions: `Follow ${id}.` }],
          })
          .pipe(Effect.tap((entry) => catalog.setEnabled({ ...entry, enabled: true })));
      yield* admit("plugin-superpowers-debugging", "plugin-library:superpowers/debugging", "b");
      yield* admit("debugging", "local-library:debugging/SKILL.md", "a");
      yield* routing.select({ ...message, text: "Add a loading state to the upload button" });
      expect(seen).toEqual([["managed:debugging"]]);
    }).pipe(
      Effect.provide(
        routingLayerWith({
          settings: { routingMode: "automatic" },
          advisor: {
            configured: Effect.succeed(true),
            assess: (request) => {
              seen.push(request.skills.map((skill) => skill.name));
              return Effect.die("stop here");
            },
          },
        }),
      ),
      Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([claude])),
    ),
  );

  effectIt.effect("a typed /name attaches that skill while the list is hidden, and only then", () =>
    Effect.gen(function* () {
      const routing = yield* RoutingService.RoutingService;
      const catalog = yield* ManagedSkillCatalog.ManagedSkillCatalog;
      const entry = yield* catalog.admit({
        id: "billing-review",
        name: "Billing Review",
        description: "Review billing migrations",
        source: "local:fixture",
        sourceRevision: "1",
        sourceSha256: "a".repeat(64),
        reviewNote: "Fixture",
        permissions: [],
        projectRoots: [],
        dependencies: [],
        stages: [{ stage: "implement", instructions: "Check every migration twice." }],
      });
      yield* catalog.setEnabled({ ...entry, enabled: true });
      const typed = yield* routing.select({
        ...message,
        text: "/billing-review the March invoices",
      });
      expect(typed.skill).toContain("Check every migration twice.");
      // The provider reads `$name`, which it leaves as prose; `/name` would be an unknown command.
      expect(typed.text).toBe("$billing-review the March invoices");
      // Uppercase and the skill's display name work too.
      expect((yield* routing.select({ ...message, text: "/Billing-Review go" })).text).toBe(
        "$Billing-Review go",
      );
      // A slash command that is not a skill, or a slash later in the message, is left alone.
      const command = yield* routing.select({ ...message, text: "/compact now" });
      expect(command.skill).toBeNull();
      expect(command.text).toBeUndefined();
      const later = yield* routing.select({ ...message, text: "please run /billing-review" });
      expect(later.text).toBeUndefined();
    }).pipe(
      Effect.provide(
        routingLayerWith({
          settings: { routingMode: "automatic", skillListing: "selected" },
          syncs: [],
        }),
      ),
      Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([claude])),
    ),
  );

  describe("an agent's message, with its history ahead of the request", () => {
    const history = `<workbench-agent>\n${"Earlier work on the billing module.\n".repeat(400)}\n</workbench-agent>\n\n`;
    const admit = (catalog: ManagedSkillCatalog.ManagedSkillCatalog["Service"]) =>
      catalog
        .admit({
          id: "billing-review",
          name: "Billing Review",
          description: "Review billing migrations",
          source: "local:fixture",
          sourceRevision: "1",
          sourceSha256: "a".repeat(64),
          reviewNote: "Fixture",
          permissions: [],
          projectRoots: [],
          dependencies: [],
          stages: [{ stage: "implement", instructions: "Check every migration twice." }],
        })
        .pipe(Effect.tap((entry) => catalog.setEnabled({ ...entry, enabled: true })));

    effectIt.effect("judges the request, not the history, even when the history is long", () =>
      Effect.gen(function* () {
        const tasks: string[] = [];
        const { selection, last } = yield* select(
          { ...message, text: `${history}whats the weather today?` },
          {
            settings: { routingMode: "automatic" },
            advisor: {
              configured: Effect.succeed(true),
              assess: (request) => {
                tasks.push(request.task);
                return Effect.fail(new RoutingJudgmentError({ reason: "budget_blocked" }));
              },
            },
          },
        );
        expect(history.length).toBeGreaterThan(10_000);
        expect(tasks).toEqual(["whats the weather today?"]);
        expect(last?.judge).toBe("local");
        expect(selection).toEqual({
          instanceId: a,
          model: "claude-haiku-5",
          options: [{ id: "effort", value: "low" }],
        });
      }),
    );

    effectIt.effect("sends Jev only the request", () =>
      Effect.gen(function* () {
        const tasks: string[] = [];
        yield* select(
          { ...message, text: `${history}Add a loading state to the upload button` },
          {
            settings: { routingMode: "automatic" },
            advisor: {
              configured: Effect.succeed(true),
              assess: (request) => {
                tasks.push(request.task);
                return Effect.die("stop here");
              },
            },
          },
        );
        expect(tasks).toEqual(["Add a loading state to the upload button"]);
      }),
    );

    effectIt.effect("a $name or /name in the request attaches, and /name keeps the history", () =>
      Effect.gen(function* () {
        const routing = yield* RoutingService.RoutingService;
        yield* admit(yield* ManagedSkillCatalog.ManagedSkillCatalog);
        const named = yield* routing.select({
          ...message,
          text: `${history}Use $billing-review on the March invoices`,
        });
        expect(named.skill).toContain("Check every migration twice.");
        const typed = yield* routing.select({
          ...message,
          commandId: "command-2",
          threadId: "thread-2",
          text: `${history}/billing-review the March invoices`,
        });
        expect(typed.skill).toContain("Check every migration twice.");
        expect(typed.text).toBe(`${history}$billing-review the March invoices`);
        // A skill named only in the history is not the person's request.
        const inHistory = yield* routing.select({
          ...message,
          commandId: "command-3",
          threadId: "thread-3",
          text: `<workbench-agent>\nUse $billing-review\n</workbench-agent>\n\nwhats the weather?`,
        });
        expect(inHistory.skill).toBeNull();
      }).pipe(
        Effect.provide(
          routingLayerWith({
            settings: { routingMode: "automatic", skillListing: "selected" },
            syncs: [],
          }),
        ),
        Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([claude])),
      ),
    );
  });

  effectIt.effect("a typed /name is not special while every provider lists its own skills", () =>
    Effect.gen(function* () {
      const routing = yield* RoutingService.RoutingService;
      const catalog = yield* ManagedSkillCatalog.ManagedSkillCatalog;
      const entry = yield* catalog.admit({
        id: "billing-review",
        name: "Billing Review",
        description: "Review billing migrations",
        source: "local:fixture",
        sourceRevision: "1",
        sourceSha256: "a".repeat(64),
        reviewNote: "Fixture",
        permissions: [],
        projectRoots: [],
        dependencies: [],
        stages: [{ stage: "implement", instructions: "Check every migration twice." }],
      });
      yield* catalog.setEnabled({ ...entry, enabled: true });
      const typed = yield* routing.select({
        ...message,
        text: "/billing-review the March invoices",
      });
      expect(typed.text).toBeUndefined();
      expect(typed.skill).toBeNull();
    }).pipe(
      Effect.provide(
        routingLayerWith({
          settings: { routingMode: "automatic", skillListing: "all" },
        }),
      ),
      Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([claude])),
    ),
  );

  effectIt.effect("a short follow-up reuses the thread's last judgment", () =>
    Effect.gen(function* () {
      const routing = yield* RoutingService.RoutingService;
      const decisions = yield* RoutingDecisionStore.RoutingDecisionStore;
      yield* routing.select(message);
      yield* routing.select({ ...message, commandId: "command-2", text: "continue" });
      expect(yield* decisions.lastForThread("thread-1")).toMatchObject({
        commandId: "command-2",
        judge: "reused",
        toModel: "claude-opus-5",
      });
    }).pipe(
      Effect.provide(routingLayerWith()),
      Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([claude])),
    ),
  );

  effectIt.effect("a plain question goes to the small model when Jev cannot answer", () =>
    Effect.gen(function* () {
      const { selection, last } = yield* select(
        { ...message, text: "whats the weather today?" },
        {
          advisor: {
            configured: Effect.succeed(true),
            assess: () => Effect.fail(new RoutingJudgmentError({ reason: "budget_blocked" })),
          },
        },
      );
      expect(selection).toEqual({
        instanceId: a,
        model: "claude-haiku-5",
        options: [{ id: "effort", value: "low" }],
      });
      expect(last?.judge).toBe("local");
    }),
  );

  effectIt.effect("the preference shifts effort without overriding the judgment", () =>
    Effect.gen(function* () {
      // Hard work keeps its effort under Save Usage (2026-10-27).
      const save = yield* select(message, { settings: { routingPreference: "save" } });
      expect(save.last).toMatchObject({ toModel: "claude-opus-5", toEffort: "high" });
      const quality = yield* select(
        { ...message, text: "whats the weather today?" },
        { settings: { routingPreference: "quality" } },
      );
      expect(quality.last).toMatchObject({ toModel: "claude-sonnet-5", toEffort: "medium" });
    }),
  );

  effectIt.effect(
    "usage ahead of the week steps down, and hard work keeps its model and effort",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        // Three and a half days left of seven: half the week gone, 80% used.
        const resetsAt = DateTime.formatIso(DateTime.makeUnsafe(now + 3.5 * 24 * 3_600_000));
        const paced = {
          ...claude,
          usageLimits: {
            checkedAt: timestamp,
            windows: [
              { id: "weekly", kind: "weekly" as const, label: "Weekly", usedPercent: 80, resetsAt },
            ],
          },
        };
        const ordinary = yield* select(
          { ...message, text: "Add a loading state to the upload button" },
          { settings: { routingLadders: { [a]: { basic: "claude-haiku-5" } } } },
          [paced],
        );
        // "standard" at 50% confidence would normally hold; pacing only applies to a clear call.
        expect(ordinary.last?.reason).toContain(
          "ahead of weekly pace (80% used, 50% of the week gone)",
        );
        // Hard work keeps both its model and its effort when ahead of pace (2026-10-27).
        const hard = yield* select(message, {}, [paced]);
        expect(hard.last).toMatchObject({ toModel: "claude-opus-5", toEffort: "high" });
        const off = yield* select(message, { settings: { routingPacing: false } }, [paced]);
        expect(off.last).toMatchObject({ toModel: "claude-opus-5", toEffort: "high" });
      }),
  );

  effectIt.effect(
    "Auto-Pilot stretches a plan running ahead by sending simple work to a cheap paid model",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const resetsAt = DateTime.formatIso(DateTime.makeUnsafe(now + 3.5 * 24 * 3_600_000));
        const paced = {
          ...claude,
          usageLimits: {
            checkedAt: timestamp,
            windows: [
              { id: "weekly", kind: "weekly" as const, label: "Weekly", usedPercent: 80, resetsAt },
            ],
          },
        };
        const deepseek = "deepseek/deepseek-v4.1-flash-1017";
        const openrouter = ProviderInstanceId.make("openrouter");
        const paid = provider({
          instanceId: openrouter,
          driver: ProviderDriverKind.make("claudeAgent"),
          displayName: "OpenRouter",
          auth: { status: "unknown" },
          usageLimits: undefined,
          models: [{ slug: deepseek, name: deepseek, isCustom: true, capabilities: null }],
        });
        const options = {
          settings: {
            autoPilotPaidUse: "stretch" as const,
            providerInstances: {
              [openrouter]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                environment: [
                  {
                    name: "ANTHROPIC_BASE_URL",
                    value: "https://openrouter.ai/api",
                    sensitive: false,
                  },
                ],
              },
            },
          },
          autoPilot: {
            rates: {
              [openrouter]: new Map([
                [deepseek, { input: 0.15e-6, cachedInput: 0.003e-6, output: 0.6e-6 }],
              ]),
            },
            passed: [`${openrouter} ${deepseek}`],
          },
        };
        const question = { ...message, text: "What does the upload button do?" };
        const simple = yield* select(question, options, [paced, paid]);
        expect(simple.selection).toEqual({ instanceId: openrouter, model: deepseek });
        expect(simple.last?.reason).toContain("ahead of its weekly pace");
        expect(simple.last?.toInstanceId).toBe(openrouter);

        // Hard work stays on the plan: the paid model is only simple-tier.
        const hard = yield* select(message, options, [paced, paid]);
        expect(hard.selection.instanceId).toBe(a);

        // At the daily cap, or with paid use off, simple work stays too.
        const capped = yield* select(
          question,
          { ...options, autoPilot: { ...options.autoPilot, spentTodayUsd: 5 } },
          [paced, paid],
        );
        expect(capped.selection.instanceId).toBe(a);
        const never = yield* select(
          question,
          { ...options, settings: { ...options.settings, autoPilotPaidUse: "never" as const } },
          [paced, paid],
        );
        expect(never.selection.instanceId).toBe(a);

        // A model that has not passed its check is never picked, and a check is started for it.
        const checked: string[] = [];
        const unchecked = yield* select(
          question,
          { ...options, autoPilot: { ...options.autoPilot, passed: [], checked } },
          [paced, paid],
        );
        expect(unchecked.selection.instanceId).toBe(a);
        yield* Effect.yieldNow;
        expect(checked).toEqual([`${openrouter} ${deepseek}`]);
      }),
  );

  effectIt.effect(
    "a paid turn is checked against the day's limit every time, a plan's is not",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const deepseek = "deepseek/deepseek-v4.1-flash-1017";
        const openrouter = ProviderInstanceId.make("openrouter");
        const paid = provider({
          instanceId: openrouter,
          driver: ProviderDriverKind.make("claudeAgent"),
          displayName: "OpenRouter",
          auth: { status: "unknown" },
          usageLimits: undefined,
          models: [{ slug: deepseek, name: deepseek, isCustom: true, capabilities: null }],
        });
        const settings = {
          autoPilotPaidUse: "stretch" as const,
          providerInstances: {
            [openrouter]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              environment: [
                {
                  name: "ANTHROPIC_BASE_URL",
                  value: "https://openrouter.ai/api",
                  sensitive: false,
                },
              ],
            },
          },
        };
        const rates = {
          [openrouter]: new Map([
            [deepseek, { input: 0.15e-6, cachedInput: 0.003e-6, output: 0.6e-6 }],
          ]),
        };
        const admit = (
          options: Parameters<typeof routingLayerWith>[0],
          instanceId: string,
          model: string,
        ) =>
          Effect.gen(function* () {
            const routing = yield* RoutingService.RoutingService;
            return yield* routing.admitTurn({ instanceId, model, startedByUser: true });
          }).pipe(
            Effect.provide(routingLayerWith(options)),
            Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([claude, paid])),
          );
        const over = yield* admit(
          { settings, autoPilot: { rates, spentTodayUsd: 5 } },
          openrouter,
          deepseek,
        );
        expect(over?.title).toBe("Daily paid limit reached");
        // The refusal is a limit with a reset at the next New York midnight, so it resumes.
        expect(over).toMatchObject({ failureClass: "usage_limit", code: "paid_spend_limit" });
        expect(over?.resetAt).toMatch(/T04:00:00\.000Z$/);
        const under = yield* admit({ settings, autoPilot: { rates } }, openrouter, deepseek);
        expect(under).toBeNull();
        // Opting out of automatic paid routing must not hide prices from manual turns.
        for (const use of [true, false]) {
          const manualSettings = {
            ...settings,
            autoPilotPaidUse: "never" as const,
            autoPilotAccounts: { [openrouter]: { use } },
          };
          expect(
            yield* admit({ settings: manualSettings, autoPilot: { rates } }, openrouter, deepseek),
          ).toBeNull();
          expect(
            (yield* admit(
              { settings: manualSettings, autoPilot: { rates, spentTodayUsd: 5 } },
              openrouter,
              deepseek,
            ))?.title,
          ).toBe("Daily paid limit reached");
          expect((yield* admit({ settings: manualSettings }, openrouter, deepseek))?.title).toBe(
            "Paid model has no known price",
          );
        }
        // A plan costs nothing per turn, so the paid limit never stops it.
        expect(
          yield* admit({ settings, autoPilot: { rates, spentTodayUsd: 50 } }, a, "claude-sonnet-5"),
        ).toBeNull();
      }),
  );

  effectIt.effect(
    "Auto-Pilot moves a usage-limited thread once and preserves its explicit task boundary",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const codexId = ProviderInstanceId.make("codex");
        const codex = provider({
          instanceId: codexId,
          displayName: "Codex",
          auth: { status: "authenticated", profileId: "profile-codex" },
          models: [
            {
              slug: "gpt-big",
              name: "GPT Big",
              isCustom: false,
              isDefault: true,
              capabilities: null,
            },
          ],
        });
        const request = {
          commandId: "limit-move:thread-9:run-1",
          threadId: "thread-9",
          messageId: "limit-move:thread-9:run-1",
          current,
        };
        const result = yield* Effect.gen(function* () {
          const routing = yield* RoutingService.RoutingService;
          yield* routing.select({
            ...message,
            threadId: request.threadId,
            commandId: "explicit-task",
            text: "New task: review the invoice export",
            newThread: false,
          });
          const first = yield* routing.failoverTarget(request);
          const again = yield* routing.failoverTarget(request);
          yield* routing.select({
            ...message,
            threadId: request.threadId,
            commandId: "after-failover",
            text: "thanks",
            newThread: false,
            current: first!.selection,
          });
          const decisions = yield* RoutingDecisionStore.RoutingDecisionStore;
          return { first, again, recorded: yield* decisions.forThread("thread-9") };
        }).pipe(
          Effect.provide(routingLayerWith({ settings: { autoPilotChangeModelChoice: true } })),
          Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([claude, codex])),
        );
        expect(result.first?.selection).toEqual({ instanceId: codexId, model: "gpt-big" });
        expect(result.first?.reason).toContain("hit its usage limit");
        expect(result.again).toEqual(result.first);
        expect(
          result.recorded.filter((decision) => decision.commandId === request.commandId),
        ).toHaveLength(1);
        expect(
          result.recorded.every((decision) => decision.diagnostics?.taskId === "explicit-task"),
        ).toBe(true);
        expect(
          result.recorded.find((decision) => decision.commandId === request.commandId),
        ).toMatchObject({
          messageId: "limit-move:thread-9:run-1",
          applied: true,
          toInstanceId: codexId,
        });

        const off = yield* Effect.gen(function* () {
          return yield* (yield* RoutingService.RoutingService).failoverTarget(request);
        }).pipe(
          Effect.provide(routingLayerWith({ settings: { autoPilotFailover: false } })),
          Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([claude, codex])),
        );
        expect(off).toBeNull();

        const alone = yield* Effect.gen(function* () {
          return yield* (yield* RoutingService.RoutingService).failoverTarget(request);
        }).pipe(
          Effect.provide(routingLayerWith({ settings: { autoPilotChangeModelChoice: true } })),
          Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([claude])),
        );
        expect(alone).toBeNull();

        // Without leave to change the model, another model is no place to go: the thread waits.
        for (const routingMode of ["automatic", "manual"] as const) {
          const kept = yield* Effect.gen(function* () {
            return yield* (yield* RoutingService.RoutingService).failoverTarget(request);
          }).pipe(
            Effect.provide(routingLayerWith({ settings: { routingMode } })),
            Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([claude, codex])),
          );
          expect(kept).toBeNull();
        }

        // An Auto-routed thread (not user-pinned) still fails over across models when its
        // account runs out, even when autoPilotChangeModelChoice is false.
        const autoMoved = yield* Effect.gen(function* () {
          const routing = yield* RoutingService.RoutingService;
          yield* routing.select({
            ...message,
            threadId: request.threadId,
            commandId: "auto-start",
            text: "New task: review the invoice export",
            newThread: true,
            pinned: false,
            current,
          });
          return yield* routing.failoverTarget(request);
        }).pipe(
          Effect.provide(routingLayerWith({ settings: { routingMode: "automatic" } })),
          Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([claude, codex])),
        );
        expect(autoMoved?.selection).toEqual({ instanceId: codexId, model: "gpt-big" });
        expect(autoMoved?.reason).toContain("hit its usage limit");

        // admitTurn reports cross-model failover for an Auto-routed thread even when
        // autoPilotChangeModelChoice is false, while keeping same-model copy for pinned threads.
        const admitCopy = yield* Effect.gen(function* () {
          const routing = yield* RoutingService.RoutingService;
          const quota = yield* ProviderQuotaStore.ProviderQuotaStore;
          yield* quota.record(a);
          yield* routing.select({
            ...message,
            threadId: "thread-auto-admit",
            commandId: "auto-admit-start",
            text: "New task: review the invoice export",
            newThread: true,
            pinned: false,
            current,
          });
          const autoRefusal = yield* routing.admitTurn({
            threadId: "thread-auto-admit",
            instanceId: a,
            model: current.model,
            startedByUser: true,
          });
          const pinnedRefusal = yield* routing.admitTurn({
            threadId: "thread-pinned-admit",
            instanceId: a,
            model: current.model,
            startedByUser: true,
          });
          return { autoRefusal, pinnedRefusal };
        }).pipe(
          Effect.provide(routingLayerWith({ settings: { routingMode: "automatic" } })),
          Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([claude, codex])),
          Effect.provide(ProviderQuotaStore.layer.pipe(Layer.provide(KeyValueStore.layerMemory))),
        );
        expect(admitCopy.autoRefusal?.message).toContain("another account or model has room");
        expect(admitCopy.pinnedRefusal?.message).toContain("It is never moved to another model.");

        // Another account with the same model takes it, with Auto-Pilot on or off.
        const twinId = ProviderInstanceId.make("claude-twin");
        const twin = {
          ...claude,
          instanceId: twinId,
          displayName: "Claude Twin",
          auth: { status: "authenticated" as const, profileId: "profile-twin" },
        };
        for (const settings of [
          { routingMode: "manual" },
          { routingMode: "automatic" },
          { routingMode: "manual", autoPilotChangeModelChoice: true },
        ] as const) {
          const moved = yield* Effect.gen(function* () {
            return yield* (yield* RoutingService.RoutingService).failoverTarget(request);
          }).pipe(
            Effect.provide(routingLayerWith({ settings })),
            Effect.provideService(
              ProviderRegistry.ProviderRegistry,
              mockRegistry([claude, twin, codex]),
            ),
          );
          expect(moved?.selection).toEqual({ ...current, instanceId: twinId });
          expect(moved?.reason).toContain("with the same model");
        }
      }),
  );

  effectIt.effect("never moves a thread limited to the Claude accounts onto another account", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const codexId = ProviderInstanceId.make("codex");
      const codex = provider({
        instanceId: codexId,
        displayName: "Codex",
        auth: { status: "authenticated", profileId: "profile-codex" },
        models: [
          {
            slug: "gpt-big",
            name: "GPT Big",
            isCustom: false,
            isDefault: true,
            capabilities: null,
          },
        ],
      });
      const request = {
        commandId: "limit-move:finance:run-1",
        threadId: "finance-thread",
        messageId: "limit-move:finance:run-1",
        current,
      };
      const result = yield* Effect.gen(function* () {
        const routing = yield* RoutingService.RoutingService;
        const onlyClaude = { ...request, onlyInstanceIds: ["claudeAgent", "claude-2"] };
        const held = yield* routing.failoverTarget(onlyClaude);
        // Even a move already recorded for the run is not replayed onto another account.
        const free = yield* routing.failoverTarget(request);
        const replay = yield* routing.failoverTarget(onlyClaude);
        return { held, free, replay };
      }).pipe(
        Effect.provide(routingLayerWith({ settings: { autoPilotChangeModelChoice: true } })),
        Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([claude, codex])),
      );
      expect(result.held).toBeNull();
      expect(result.free?.selection.instanceId).toBe(codexId);
      expect(result.replay).toBeNull();
    }),
  );

  effectIt.effect(
    "preserves the advanced tier when failing over a manually-started Opus or Fable thread",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const codexId = ProviderInstanceId.make("codex");
        const claudeWithFable = {
          ...claude,
          models: [
            ...claude.models,
            {
              slug: "claude-fable-5-2",
              name: "Claude Fable 5.2",
              isCustom: false,
              isDefault: false,
              capabilities: null,
            },
          ],
        };
        const codexWithTiers = provider({
          instanceId: codexId,
          displayName: "Codex",
          auth: { status: "authenticated", profileId: "profile-codex" },
          models: [
            {
              slug: "gpt-5.4-mini",
              name: "GPT 5.4 Mini",
              isCustom: false,
              isDefault: false,
              capabilities: null,
            },
            {
              slug: "gpt-6.1-sol",
              name: "GPT 6.1 Sol",
              isCustom: false,
              isDefault: true,
              capabilities: null,
            },
            {
              slug: "gpt-6.2-astra",
              name: "GPT 6.2 Astra",
              isCustom: false,
              isDefault: false,
              capabilities: null,
            },
          ],
        });
        const moved = yield* Effect.gen(function* () {
          return yield* (yield* RoutingService.RoutingService).failoverTarget({
            commandId: "limit-move:fable:run-1",
            threadId: "manual-fable-thread",
            messageId: "limit-move:fable:run-1",
            current: {
              instanceId: claude.instanceId,
              model: "claude-fable-5-2",
            } as never,
          });
        }).pipe(
          Effect.provide(
            routingLayerWith({
              settings: {
                routingMode: "automatic",
                autoPilotChangeModelChoice: true,
                routingLadders: {
                  [codexId]: {
                    basic: "gpt-5.4-mini",
                    standard: "gpt-6.1-sol",
                    advanced: "gpt-6.2-astra",
                  },
                },
              },
            }),
          ),
          Effect.provideService(
            ProviderRegistry.ProviderRegistry,
            mockRegistry([claudeWithFable, codexWithTiers]),
          ),
        );
        expect(moved?.selection).toEqual({ instanceId: codexId, model: "gpt-6.2-astra" });
      }),
  );

  effectIt.effect("counts picks without treating manual overrides as quality evidence", () =>
    Effect.gen(function* () {
      const records = yield* Effect.gen(function* () {
        const decisions = yield* RoutingDecisionStore.RoutingDecisionStore;
        for (const index of [1, 2, 3])
          yield* decisions.record({
            commandId: `pick-${index}`,
            threadId: `thread-${index}`,
            decidedAt: "2026-10-19T10:00:00.000Z",
            mode: "automatic",
            judge: "local",
            capability: "basic",
            effort: "low",
            fromInstanceId: a,
            fromModel: "claude-sonnet-5",
            fromEffort: null,
            toInstanceId: b,
            toModel: "cheap",
            toEffort: null,
            applied: true,
            reason: "test",
            overridden: false,
          });
        yield* decisions.markOverridden("pick-2");
        return {
          recent: yield* decisions.modelRecords("2026-10-18T00:00:00.000Z"),
          later: yield* decisions.modelRecords("2026-10-20T00:00:00.000Z"),
          moves: yield* decisions.movesSince("2026-10-18T00:00:00.000Z"),
        };
      }).pipe(
        Effect.provide(routingLayerWith()),
        Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([claude])),
      );
      expect(records.recent).toEqual([{ instanceId: b, model: "cheap", picks: 3, problems: 0 }]);
      expect(records.later).toEqual([]);
      expect(records.moves).toHaveLength(3);
    }),
  );

  effectIt.effect("tiers are read from model names on any provider", () =>
    Effect.gen(function* () {
      const other = provider({
        models: ["gemini-3-pro", "gemini-3", "gemini-3-flash"].map((slug) => ({
          slug,
          name: slug,
          isCustom: false,
          isDefault: slug === "gemini-3",
          capabilities: null,
        })),
      });
      const question = yield* select(
        { ...message, text: "what is a monad?", current: { instanceId: a, model: "gemini-3" } },
        {},
        [other],
      );
      expect(question.last?.toModel).toBe("gemini-3-flash");
      const hard = yield* select(
        { ...message, current: { instanceId: a, model: "gemini-3" } },
        {},
        [other],
      );
      expect(hard.last?.toModel).toBe("gemini-3-pro");
    }),
  );

  effectIt.effect("manual mode decides nothing", () =>
    Effect.gen(function* () {
      const { selection, last } = yield* select(message, { settings: { routingMode: "manual" } });
      expect(selection).toEqual(current);
      expect(last).toBeNull();
    }),
  );

  effectIt.effect(
    "moves an existing Auto thread off a quota_reserved account without a hard hold, preserving tier and previewing the move",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const agCsId = ProviderInstanceId.make("antigravity");
        const agRmId = ProviderInstanceId.make("antigravity_rm");
        const depletedClaude = {
          ...claude,
          usageLimits: {
            checkedAt: "2026-10-03T07:55:00.000Z",
            windows: [
              {
                id: "seven_day",
                label: "Weekly",
                kind: "weekly" as const,
                usedPercent: 100,
                resetsAt: "2026-10-04T00:00:00.000Z",
              },
            ],
          },
        };
        const makeAg = (instanceId: ProviderInstanceId, displayName: string) =>
          provider({
            instanceId,
            driver: ProviderDriverKind.make("antigravity"),
            displayName,
            auth: { status: "authenticated", profileId: `profile-${instanceId}` },
            models: [
              {
                slug: "gemini-3.8-flash",
                name: "Gemini 3.8 Flash",
                isCustom: false,
                isDefault: false,
                capabilities: null,
              },
              {
                slug: "gemini-4-carbon",
                name: "Gemini 4 Carbon",
                isCustom: false,
                isDefault: true,
                capabilities: null,
              },
            ],
            usageLimits: {
              checkedAt: "2026-10-03T07:55:00.000Z",
              windows: [
                {
                  id: "seven_day",
                  label: "Weekly",
                  kind: "weekly" as const,
                  usedPercent: 0,
                  resetsAt: "2026-10-10T00:00:00.000Z",
                },
              ],
            },
          });
        const agCs = makeAg(agCsId, "Antigravity - CS");
        const agRm = makeAg(agRmId, "Antigravity - RM");
        const settings = {
          routingMode: "automatic" as const,
          autoPilotEndpointOrder: [agRmId, agCsId],
          routingLadders: {
            [agCsId]: {
              basic: "gemini-3.8-flash",
              standard: "gemini-3.8-flash",
              advanced: "gemini-4-carbon",
            },
            [agRmId]: {
              basic: "gemini-3.8-flash",
              standard: "gemini-3.8-flash",
              advanced: "gemini-4-carbon",
            },
          },
        };
        const opusCurrent = { instanceId: a, model: "claude-opus-5" };

        // 1. Existing thread preview while Claude is depleted reports the destination account and
        // preserves the advanced rung, breaking the 100% tie in favor of autoPilotEndpointOrder.
        const depletedPreview = yield* Effect.gen(function* () {
          return yield* (yield* RoutingService.RoutingService).preview({
            instanceId: null,
            cwd: "/repo",
            task: "keep iterating",
            threadId: "existing-auto-thread",
            modelSelection: opusCurrent,
          });
        }).pipe(
          Effect.provide(routingLayerWith({ settings })),
          Effect.provideService(
            ProviderRegistry.ProviderRegistry,
            mockRegistry([depletedClaude, agCs, agRm]),
          ),
        );
        expect(depletedPreview.predicted?.instanceId).toBe(agRmId);
        expect(depletedPreview.predicted?.model).toBe("gemini-4-carbon");
        expect(depletedPreview.predicted?.accountName).toBe("Antigravity - RM");
        expect(depletedPreview.predicted?.accountReason).toContain("100%");

        // 2. Existing thread preview while Claude is healthy returns null so the composer shows
        // "Continuing This Thread".
        const healthyPreview = yield* Effect.gen(function* () {
          return yield* (yield* RoutingService.RoutingService).preview({
            instanceId: null,
            cwd: "/repo",
            task: "keep iterating",
            threadId: "existing-auto-thread",
            modelSelection: opusCurrent,
          });
        }).pipe(
          Effect.provide(routingLayerWith({ settings })),
          Effect.provideService(
            ProviderRegistry.ProviderRegistry,
            mockRegistry([claude, agCs, agRm]),
          ),
        );
        expect(healthyPreview.predicted).toBeUndefined();

        // 3. Existing unpinned Auto turn on depleted Claude moves to Antigravity - RM immediately
        // (even without a hard ProviderQuotaStore hold) and preserves the advanced model.
        const moved = yield* select(
          {
            ...message,
            threadId: "existing-auto-thread",
            newThread: false,
            pinned: false,
            text: "keep iterating",
            current: opusCurrent,
          },
          { settings },
          [depletedClaude, agCs, agRm],
        );
        expect(moved.selection.instanceId).toBe(agRmId);
        expect(moved.selection.model).toBe("gemini-4-carbon");

        // 4. Existing Auto turn with live background work holds on the current provider process
        // when only quota_reserved (no hard quota block) so running background tasks are not killed.
        const heldLive = yield* select(
          {
            ...message,
            threadId: "existing-live-bg-thread",
            newThread: false,
            pinned: false,
            backgroundWorkLive: true,
            text: "status?",
            current: opusCurrent,
          },
          { settings },
          [depletedClaude, agCs, agRm],
        );
        expect(heldLive.selection.instanceId).toBe(a);
      }),
  );

  effectIt.effect(
    "thread_held and same-model failover do not turn a user-pinned or overridden thread into an Auto-routed one",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const agAId = ProviderInstanceId.make("antigravity");
        const agBId = ProviderInstanceId.make("antigravity_rm");
        const codexId = ProviderInstanceId.make("codex");
        const weeklyLimits = (usedPercent: number) => ({
          checkedAt: "2026-10-03T07:55:00.000Z",
          windows: [
            {
              id: "seven_day",
              label: "Weekly",
              kind: "weekly" as const,
              usedPercent,
              resetsAt: "2026-10-10T00:00:00.000Z",
            },
          ],
        });
        const agModels = [
          {
            slug: "gemini-3.8-flash",
            name: "Gemini 3.8 Flash",
            isCustom: false,
            isDefault: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Effort",
                  type: "select" as const,
                  options: [
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                  ],
                },
              ],
            },
          },
          {
            slug: "gemini-4-carbon",
            name: "Gemini 4 Carbon",
            isCustom: false,
            isDefault: true,
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Effort",
                  type: "select" as const,
                  options: [
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                  ],
                },
              ],
            },
          },
          {
            slug: "gemini-4-neon",
            name: "Gemini 4 Neon",
            isCustom: false,
            isDefault: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Effort",
                  type: "select" as const,
                  options: [
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                  ],
                },
              ],
            },
          },
        ];
        const agA = provider({
          instanceId: agAId,
          driver: ProviderDriverKind.make("antigravity"),
          displayName: "Antigravity",
          auth: { status: "authenticated", profileId: "ag-a" },
          models: agModels,
          usageLimits: weeklyLimits(10),
        });
        const agB = provider({
          instanceId: agBId,
          driver: ProviderDriverKind.make("antigravity"),
          displayName: "Antigravity RM",
          auth: { status: "authenticated", profileId: "ag-b" },
          models: agModels,
          usageLimits: weeklyLimits(5),
        });
        const agBExhausted = provider({
          instanceId: agBId,
          driver: ProviderDriverKind.make("antigravity"),
          displayName: "Antigravity RM",
          auth: { status: "authenticated", profileId: "ag-b" },
          models: agModels,
          usageLimits: weeklyLimits(100),
        });
        const codex = provider({
          instanceId: codexId,
          driver: ProviderDriverKind.make("codex"),
          displayName: "Codex",
          auth: { status: "authenticated", profileId: "codex-a" },
          models: [
            {
              slug: "gpt-6.1-sol",
              name: "GPT 6.1 Sol",
              isCustom: false,
              isDefault: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "reasoningEffort",
                    label: "Reasoning",
                    type: "select" as const,
                    options: [{ id: "high", label: "High" }],
                  },
                ],
              },
            },
            {
              slug: "gpt-6.2-astra",
              name: "GPT 6.2 Astra",
              isCustom: false,
              isDefault: true,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "reasoningEffort",
                    label: "Reasoning",
                    type: "select" as const,
                    options: [{ id: "high", label: "High" }],
                  },
                ],
              },
            },
          ],
          usageLimits: weeklyLimits(5),
        });
        const settings = {
          routingMode: "automatic" as const,
          autoPilotFailover: true,
          autoPilotChangeModelChoice: false,
          routingLadders: {
            antigravity: {
              basic: "gemini-3.8-flash",
              standard: "gemini-3.8-flash",
              advanced: "gemini-4-carbon",
            },
            antigravity_rm: {
              basic: "gemini-3.8-flash",
              standard: "gemini-3.8-flash",
              advanced: "gemini-4-carbon",
            },
            codex: {
              basic: "gpt-6.1-sol",
              standard: "gpt-6.1-sol",
              advanced: "gpt-6.2-astra",
            },
          },
        };
        const neonHigh = {
          instanceId: agAId,
          model: "gemini-4-neon",
          options: [{ id: "effort", value: "high" }],
        };

        // 1. Auto picked a model on turn 1, user overrode to gemini-4-neon on turn 2, and turn 3
        // recorded thread_held. When both Antigravity accounts are out and only Codex has room,
        // failoverTarget and admitTurn MUST treat the thread as user-pinned (no cross-model move).
        const afterOverride = yield* Effect.gen(function* () {
          const routing = yield* RoutingService.RoutingService;
          const quota = yield* ProviderQuotaStore.ProviderQuotaStore;
          yield* routing.select({
            ...message,
            threadId: "thread-overridden-held",
            commandId: "cmd-1",
            messageId: "msg-1",
            text: "fix a typo in README",
            newThread: true,
            pinned: false,
            current: { instanceId: agAId, model: "gemini-4-carbon" },
          });
          yield* routing.select({
            ...message,
            threadId: "thread-overridden-held",
            commandId: "cmd-2",
            messageId: "msg-2",
            text: "switch to neon",
            newThread: false,
            pinned: true,
            current: neonHigh,
          });
          yield* routing.select({
            ...message,
            threadId: "thread-overridden-held",
            commandId: "cmd-3",
            messageId: "msg-3",
            text: "keep going",
            newThread: false,
            pinned: false,
            current: neonHigh,
          });
          yield* quota.record(agAId);
          yield* quota.record(agBId);
          const moved = yield* routing.failoverTarget({
            threadId: "thread-overridden-held",
            commandId: "failover-override-1",
            messageId: "failover-override-1",
            current: neonHigh,
          });
          const refusal = yield* routing.admitTurn({
            threadId: "thread-overridden-held",
            instanceId: agAId,
            model: "gemini-4-neon",
            startedByUser: true,
          });
          return { moved, refusal };
        }).pipe(
          Effect.provide(routingLayerWith({ settings })),
          Effect.provideService(
            ProviderRegistry.ProviderRegistry,
            mockRegistry([agA, agBExhausted, codex]),
          ),
          Effect.provide(ProviderQuotaStore.layer.pipe(Layer.provide(KeyValueStore.layerMemory))),
        );
        expect(afterOverride.moved).toBeNull();
        expect(afterOverride.refusal?.message).toContain("It is never moved to another model.");

        // 2. User-pinned thread moves via same-model failover (agA -> agB keeping gemini-4-neon
        // and effort: "high"), then agB ALSO runs out. The second failover must NOT cross-model
        // switch to Codex just because the first move recorded usage_limit_failover.
        const pinnedTwoHops = yield* Effect.gen(function* () {
          const routing = yield* RoutingService.RoutingService;
          const decisions = yield* RoutingDecisionStore.RoutingDecisionStore;
          const quota = yield* ProviderQuotaStore.ProviderQuotaStore;
          yield* quota.record(agAId);
          const first = yield* routing.failoverTarget({
            threadId: "thread-pinned-two-hops",
            commandId: "failover-hop-1",
            messageId: "failover-hop-1",
            current: neonHigh,
          });
          // Idempotent replay of the recorded failover preserves options too.
          const replayed = yield* routing.failoverTarget({
            threadId: "thread-pinned-two-hops",
            commandId: "failover-hop-1",
            messageId: "failover-hop-1",
            current: neonHigh,
          });
          yield* quota.record(agBId);
          const second = yield* routing.failoverTarget({
            threadId: "thread-pinned-two-hops",
            commandId: "failover-hop-2",
            messageId: "failover-hop-2",
            current: first!.selection,
          });
          const recorded = (yield* decisions.forThread("thread-pinned-two-hops"))[0];
          return { first, replayed, second, recorded };
        }).pipe(
          Effect.provide(routingLayerWith({ settings })),
          Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([agA, agB, codex])),
          Effect.provide(ProviderQuotaStore.layer.pipe(Layer.provide(KeyValueStore.layerMemory))),
        );
        expect(pinnedTwoHops.first?.selection).toEqual({
          instanceId: agBId,
          model: "gemini-4-neon",
          options: [{ id: "effort", value: "high" }],
        });
        expect(pinnedTwoHops.replayed?.selection).toEqual(pinnedTwoHops.first?.selection);
        expect(pinnedTwoHops.recorded?.toEffort).toBe("high");
        expect(pinnedTwoHops.second).toBeNull();

        // 3. With autoPilotChangeModelChoice: true, same-driver failover (agA -> agB) preserves
        // gemini-4-neon AND compatible effort, while cross-driver failover (agA -> codex) strips
        // Antigravity's incompatible `effort` option.
        const crossModel = yield* Effect.gen(function* () {
          const routing = yield* RoutingService.RoutingService;
          const decisions = yield* RoutingDecisionStore.RoutingDecisionStore;
          const quota = yield* ProviderQuotaStore.ProviderQuotaStore;
          yield* quota.record(agAId);
          const sameDriver = yield* routing.failoverTarget({
            threadId: "thread-same-driver-neon",
            commandId: "failover-same-driver",
            messageId: "failover-same-driver",
            current: neonHigh,
          });
          const sameDriverDecision = (yield* decisions.forThread("thread-same-driver-neon"))[0];
          yield* quota.record(agBId);
          const crossDriver = yield* routing.failoverTarget({
            threadId: "thread-cross-driver-codex",
            commandId: "failover-cross-driver",
            messageId: "failover-cross-driver",
            current: neonHigh,
          });
          return { sameDriver, sameDriverDecision, crossDriver };
        }).pipe(
          Effect.provide(
            routingLayerWith({ settings: { ...settings, autoPilotChangeModelChoice: true } }),
          ),
          Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([agA, agB, codex])),
          Effect.provide(ProviderQuotaStore.layer.pipe(Layer.provide(KeyValueStore.layerMemory))),
        );
        expect(crossModel.sameDriver?.selection).toEqual({
          instanceId: agBId,
          model: "gemini-4-neon",
          options: [{ id: "effort", value: "high" }],
        });
        expect(crossModel.sameDriverDecision?.toEffort).toBe("high");
        expect(crossModel.crossDriver?.selection).toEqual({
          instanceId: codexId,
          model: "gpt-6.2-astra",
        });
      }),
  );

  effectIt.effect(
    "ignores unused Antigravity 3P buckets so real Gemini headroom and reserve govern Auto-Pilot selection",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const agCsId = ProviderInstanceId.make("antigravity");
        const agRmId = ProviderInstanceId.make("antigravity_antigravity_rm");
        const makeAg = (
          instanceId: ProviderInstanceId,
          displayName: string,
          gemini5hUsed: number,
          geminiWeeklyUsed: number,
        ) =>
          provider({
            instanceId,
            driver: ProviderDriverKind.make("antigravity"),
            displayName,
            auth: { status: "authenticated", profileId: `profile-${instanceId}` },
            models: [
              {
                slug: "gemini-3.8-flash",
                name: "Gemini 3.8 Flash",
                isCustom: false,
                isDefault: false,
                capabilities: null,
              },
              {
                slug: "gemini-4-carbon",
                name: "Gemini 4 Carbon",
                isCustom: false,
                isDefault: true,
                capabilities: null,
              },
            ],
            usageLimits: {
              checkedAt: "2026-10-03T07:55:00.000Z",
              windows: [
                {
                  id: "3p-5h",
                  label: "Claude & GPT · 5h",
                  kind: "session" as const,
                  usedPercent: 0,
                  windowDurationMins: 300,
                },
                {
                  id: "gemini-5h",
                  label: "Gemini · 5h",
                  kind: "session" as const,
                  usedPercent: gemini5hUsed,
                  resetsAt: "2026-10-03T12:00:00.000Z",
                  windowDurationMins: 300,
                },
                {
                  id: "3p-weekly",
                  label: "Claude & GPT · Weekly",
                  kind: "weekly" as const,
                  usedPercent: 0,
                  windowDurationMins: 10080,
                },
                {
                  id: "gemini-weekly",
                  label: "Gemini · Weekly",
                  kind: "weekly" as const,
                  usedPercent: geminiWeeklyUsed,
                  resetsAt: "2026-10-10T00:00:00.000Z",
                  windowDurationMins: 10080,
                },
              ],
            },
          });
        // Antigravity - CS is heavily used on Gemini (80% used -> 20% left) while 3p-* is 0% used;
        // Antigravity - RM has 90% Gemini left. Without filtering dead 3p-* buckets, both looked
        // 100% remaining and alphabetical order wrongly kept picking Antigravity - CS.
        const agCsBusy = makeAg(agCsId, "Antigravity - CS", 80, 40);
        const agRmFresh = makeAg(agRmId, "Antigravity - RM", 10, 5);
        const settings = {
          routingMode: "automatic" as const,
          routingLadders: {
            [agCsId]: { standard: "gemini-3.8-flash", advanced: "gemini-4-carbon" },
            [agRmId]: { standard: "gemini-3.8-flash", advanced: "gemini-4-carbon" },
          },
        };
        const preview = yield* Effect.gen(function* () {
          return yield* (yield* RoutingService.RoutingService).preview({
            instanceId: null,
            cwd: "/repo",
            task: "refactor the router",
            modelSelection: { instanceId: agCsId, model: "gemini-4-carbon" },
          });
        }).pipe(
          Effect.provide(routingLayerWith({ settings })),
          Effect.provideService(
            ProviderRegistry.ProviderRegistry,
            mockRegistry([agCsBusy, agRmFresh]),
          ),
        );
        const csAccount = preview.accounts.find((item) => item.instanceId === agCsId);
        const rmAccount = preview.accounts.find((item) => item.instanceId === agRmId);
        expect(csAccount?.remainingPercent).toBe(20);
        expect(rmAccount?.remainingPercent).toBe(90);
        expect(preview.predicted?.instanceId).toBe(agRmId);

        // When Antigravity - CS enters reserve (96% used -> 4% left), an existing Auto thread on
        // Antigravity - CS moves to Antigravity - RM even though 3p-5h and 3p-weekly are 0% used.
        const agCsReserved = makeAg(agCsId, "Antigravity - CS", 96, 40);
        const moved = yield* select(
          {
            ...message,
            threadId: "ag-reserved-thread",
            newThread: false,
            pinned: false,
            text: "continue",
            current: { instanceId: agCsId, model: "gemini-4-carbon" },
          },
          { settings },
          [agCsReserved, agRmFresh],
        );
        expect(moved.selection.instanceId).toBe(agRmId);
        expect(moved.selection.model).toBe("gemini-4-carbon");
      }),
  );

  effectIt.effect("a new thread starts on the recommended account when its own is signed out", () =>
    Effect.gen(function* () {
      // Allowance freshness is judged against the clock.
      yield* TestClock.setTime(now);
      const signedOut = { ...claude, auth: { status: "unauthenticated" as const } };
      const other = {
        ...claude,
        instanceId: b,
        auth: { status: "authenticated" as const, profileId: "profile-b" },
      };
      const { selection } = yield* select(
        { ...message, newThread: true },
        { settings: { routingMode: "automatic" } },
        [signedOut, other],
      );
      expect(selection.instanceId).toBe(b);
      expect(selection.model).toBe("claude-opus-5");
    }),
  );
});

describe("switching on the user's skills", () => {
  const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));
  const withSyncs = <A, E, R = never>(
    options: Parameters<typeof routingLayerWith>[0],
    use: (routing: RoutingService.RoutingService["Service"]) => Effect.Effect<A, E, R>,
  ) =>
    Effect.gen(function* () {
      const routing = yield* RoutingService.RoutingService;
      yield* settle;
      return yield* use(routing);
    }).pipe(
      Effect.provide(routingLayerWith(options)),
      Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([provider()])),
    );

  effectIt.effect("syncs once on start when only the needed skills are loaded", () =>
    Effect.gen(function* () {
      const syncs: Array<{ enable: boolean }> = [];
      yield* withSyncs({ settings: { skillListing: "selected" }, syncs }, () => Effect.void);
      expect(syncs).toEqual([{ enable: true }]);
    }),
  );

  effectIt.effect("does nothing on start while every skill is listed", () =>
    Effect.gen(function* () {
      const syncs: Array<{ enable: boolean }> = [];
      yield* withSyncs({ settings: { skillListing: "all" }, syncs }, () => Effect.void);
      expect(syncs).toEqual([]);
    }),
  );

  effectIt.effect("syncs when the listing changes to selected, and not on other changes", () =>
    Effect.gen(function* () {
      const syncs: Array<{ enable: boolean }> = [];
      const changes = yield* Queue.unbounded<ContractServerSettings>();
      yield* withSyncs({ settings: { skillListing: "all" }, syncs, changes }, () =>
        Effect.gen(function* () {
          const store = yield* ServerSettings.ServerSettingsService;
          const selected = yield* store.updateSettings({ skillListing: "selected" });
          yield* Queue.offer(changes, selected);
          yield* settle;
          expect(syncs).toHaveLength(1);
          // Another setting changing while the listing stays selected is not a reason to sync.
          const other = yield* store.updateSettings({ routingPacing: false });
          yield* Queue.offer(changes, other);
          yield* settle;
          expect(syncs).toHaveLength(1);
        }),
      );
    }),
  );

  effectIt.effect("connecting Jev syncs while selected, and a failed sync does not fail it", () =>
    Effect.gen(function* () {
      const syncs: Array<{ enable: boolean }> = [];
      const connected = yield* withSyncs(
        {
          settings: { skillListing: "selected" },
          syncs,
          failSync: true,
          advisor: { configure: () => Effect.succeed({ configured: true }) },
        },
        (routing) => routing.configure({ action: "connect", key: Redacted.make("test-key") }),
      );
      expect(connected).toEqual({ configured: true });
      // One on start and one for the connection, both failing without effect.
      expect(syncs).toHaveLength(2);

      // While every provider lists its own skills, a Jev that is not yet connected has no
      // catalog to read, so the connection alone is not a reason to sync.
      const quiet: Array<{ enable: boolean }> = [];
      yield* withSyncs(
        {
          settings: { skillListing: "all" },
          syncs: quiet,
          advisor: { configure: () => Effect.succeed({ configured: true }) },
        },
        (routing) => routing.configure({ action: "connect", key: Redacted.make("test-key") }),
      );
      expect(quiet).toEqual([]);
    }),
  );

  effectIt.effect(
    "a connected Jev has the skills switched on even while providers list theirs",
    () =>
      Effect.gen(function* () {
        const syncs: Array<{ enable: boolean }> = [];
        yield* withSyncs(
          {
            settings: { skillListing: "all" },
            syncs,
            advisor: { configured: Effect.succeed(true) },
          },
          () => Effect.void,
        );
        expect(syncs).toEqual([{ enable: true }]);
      }),
  );

  effectIt.effect("a change in the skill folders syncs again, and only when skills matter", () =>
    Effect.gen(function* () {
      const folder = yield* Queue.unbounded<void>();
      const syncs: Array<{ enable: boolean }> = [];
      yield* withSyncs(
        {
          settings: { skillListing: "selected" },
          syncs,
          folderChanges: Stream.fromQueue(folder),
        },
        () =>
          Effect.gen(function* () {
            expect(syncs).toHaveLength(1);
            yield* Queue.offer(folder, undefined);
            yield* settle;
            expect(syncs).toHaveLength(2);
            yield* Queue.offer(folder, undefined);
            yield* settle;
            expect(syncs).toHaveLength(3);
          }),
      );

      const idle = yield* Queue.unbounded<void>();
      const unused: Array<{ enable: boolean }> = [];
      yield* withSyncs(
        { settings: { skillListing: "all" }, syncs: unused, folderChanges: Stream.fromQueue(idle) },
        () =>
          Effect.gen(function* () {
            yield* Queue.offer(idle, undefined);
            yield* settle;
            expect(unused).toEqual([]);
          }),
      );
    }),
  );

  effectIt.effect("a message re-syncs at most once every ten minutes", () =>
    Effect.gen(function* () {
      const syncs: Array<{ enable: boolean }> = [];
      yield* withSyncs({ settings: { skillListing: "selected" }, syncs }, (routing) =>
        Effect.gen(function* () {
          yield* routing.preview({ ...input, task: "write a report" });
          expect(syncs).toHaveLength(1);
          yield* TestClock.adjust("11 minutes");
          yield* routing.preview({ ...input, task: "write a report" });
          yield* routing.preview({ ...input, task: "write a report" });
          expect(syncs).toHaveLength(2);
        }),
      );
    }),
  );

  effectIt.effect("predicts a new thread's pick only while Auto is on and never for a thread", () =>
    Effect.gen(function* () {
      const routing = yield* RoutingService.RoutingService;
      // A null account skips the qualification lookup, which these tests do not stub.
      const request = {
        ...input,
        instanceId: null,
        task: "What does this function do?",
        modelSelection: { instanceId: a, model: "model" },
      };
      expect((yield* routing.preview(request)).predicted).toMatchObject({
        instanceId: a,
        model: "model",
        basis: "local",
      });
      expect((yield* routing.preview({ ...request, threadId: "thread-1" })).predicted).toBe(
        undefined,
      );
      expect((yield* routing.preview({ ...input, task: "hi" })).predicted).toBe(undefined);
    }).pipe(
      Effect.provide(routingLayerWith({ settings: { routingMode: "automatic" } })),
      Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([provider()])),
    ),
  );
  effectIt.effect("makes no prediction when Auto is off", () =>
    Effect.gen(function* () {
      const routing = yield* RoutingService.RoutingService;
      const result = yield* routing.preview({
        ...input,
        instanceId: null,
        task: "What does this function do?",
        modelSelection: { instanceId: a, model: "model" },
      });
      expect(result.predicted).toBe(undefined);
    }).pipe(
      Effect.provide(routingLayerWith({ settings: { routingMode: "manual" } })),
      Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([provider()])),
    ),
  );
});

describe("splitting a first message into threads", () => {
  const openrouter = ProviderInstanceId.make("openrouter");
  const deepseek = "deepseek/deepseek-v4.1-flash-1017";
  const claude = provider({
    driver: ProviderDriverKind.make("claudeAgent"),
    models: ["claude-opus-5", "claude-sonnet-5", "claude-haiku-5"].map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: null,
    })),
  });
  const paid = provider({
    instanceId: openrouter,
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "OpenRouter",
    auth: { status: "unknown" },
    usageLimits: undefined,
    models: [{ slug: deepseek, name: deepseek, isCustom: true, capabilities: null }],
  });
  const current = { instanceId: a, model: "claude-sonnet-5" };
  const one = (text: string, overrides: Partial<RoutingService.SelectInput> = {}) => ({
    commandId: "command-1",
    threadId: "thread-1",
    text,
    attachmentCount: 0,
    current,
    pinned: false,
    newThread: true,
    splitEligible: true,
    ...overrides,
  });
  const three = [
    "I need three things done in the app.",
    "",
    "1. The invoice export drops the last row when a customer has more than fifty line items.",
    "2. The dark mode toggle in the settings page forgets its value after a full page reload.",
    "3. The nightly email digest should also list the pull requests that were merged today.",
  ].join("\n");
  const taskPrompts = [
    "The app has a few problems. The invoice export drops the last row when a customer has more than fifty line items.",
    "The app has a few problems. The dark mode toggle in the settings page forgets its value after a full page reload.",
    "The app has a few problems. The nightly email digest should also list the pull requests that were merged today.",
  ];
  const verdict = (overrides: Record<string, unknown> = {}) =>
    JSON.stringify({
      split: true,
      confidence: 0.9,
      tasks: ["Fix invoice export", "Persist dark mode", "Add merged PRs to digest"].map(
        (title, index) => ({ title, prompt: taskPrompts[index] }),
      ),
      ...overrides,
    });
  const options = (
    complete: AutoPilotEndpoints.AutoPilotEndpoints["Service"]["complete"],
    settings: Parameters<typeof ServerSettings.layerTest>[0] = {},
  ): {
    settings: Parameters<typeof ServerSettings.layerTest>[0];
    autoPilot: NonNullable<NonNullable<Parameters<typeof routingLayerWith>[0]>["autoPilot"]>;
  } => ({
    settings: {
      autoPilotPaidUse: "stretch" as const,
      providerInstances: {
        [openrouter]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          environment: [
            { name: "ANTHROPIC_BASE_URL", value: "https://openrouter.ai/api", sensitive: false },
          ],
        },
      },
      ...settings,
    },
    autoPilot: {
      rates: {
        [openrouter]: new Map([
          [deepseek, { input: 0.15e-6, cachedInput: 0.003e-6, output: 0.6e-6 }],
        ]),
      },
      passed: [`${openrouter} ${deepseek}`],
      complete,
    },
  });
  const reply = (text: string) => Effect.succeed({ text, inputTokens: 900, outputTokens: 250 });
  const run = (request: RoutingService.SelectInput, config: ReturnType<typeof options>) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const routing = yield* RoutingService.RoutingService;
      const decisions = yield* RoutingDecisionStore.RoutingDecisionStore;
      const budget = yield* SelectionBudgetStore.SelectionBudgetStore;
      const result = yield* routing.select(request);
      return {
        result,
        last: yield* decisions.lastForThread(request.threadId),
        scorecard: yield* decisions.scorecard,
        budget: yield* budget.snapshot,
      };
    }).pipe(
      Effect.provide(routingLayerWith(config)),
      Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([claude, paid])),
    );

  effectIt.effect("a message with one problem is never sent to a judge", () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const config = options((input) => {
        calls.push(input.user);
        return reply(verdict());
      });
      const text =
        "The invoice export drops the last row when a customer has more than fifty line items, and I think it is an off by one in the pagination code that builds the CSV. Please find it and fix it.";
      const { result, last } = yield* run(one(text), config);
      expect(calls).toEqual([]);
      expect(result.split).toBeUndefined();
      expect(last?.split).toBeUndefined();
    }),
  );

  effectIt.effect("three independent problems become three threads that keep the context", () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const config = options((input) => {
        calls.push(input.model);
        return reply(`Here is my verdict:\n${verdict()}`);
      });
      const { result, last, scorecard, budget } = yield* run(one(three), config);
      expect(calls).toEqual([deepseek]);
      expect(result.selection).toEqual(current);
      expect(result.split?.tasks.map((task) => task.prompt)).toEqual(taskPrompts);
      expect(result.split?.tasks.every((task) => task.prompt.startsWith("The app has a few"))).toBe(
        true,
      );
      expect(last?.split?.children.map((child) => child.title)).toEqual([
        "Fix invoice export",
        "Persist dark mode",
        "Add merged PRs to digest",
      ]);
      expect(last?.split?.children[0]?.threadId).toBe("thread:split:command-1:0");
      expect(last).toMatchObject({ applied: true, toModel: current.model });
      expect(scorecard.split).toBe(1);
      // The judge was paid for from the daily judging budget, by what it reported using.
      expect(budget).toMatchObject({ status: "ready", spentMicroUsd: 285, heldMicroUsd: 0 });
    }),
  );

  effectIt.effect("related problems stay in one thread and the message is routed as usual", () =>
    Effect.gen(function* () {
      const config = options(() => reply('{"split": false, "confidence": 0.95, "tasks": []}'));
      const { result, last } = yield* run(one(three), config);
      expect(result.split).toBeUndefined();
      expect(last?.split).toBeUndefined();
      expect(last?.judge).not.toBe("reused");
    }),
  );

  effectIt.effect("an error, a bad answer or low confidence all leave the message alone", () =>
    Effect.gen(function* () {
      for (const complete of [
        () => Effect.succeed(null),
        () => reply("I think you should split this."),
        () => reply(verdict({ confidence: 0.69 })),
        () => reply(verdict({ tasks: [{ title: "Only one", prompt: taskPrompts[0] }] })),
      ]) {
        const { result, last } = yield* run(one(three), options(complete));
        expect(result.split).toBeUndefined();
        expect(last?.split).toBeUndefined();
      }
    }),
  );

  effectIt.effect(
    "a judge that does not answer in time is left to settle and the message runs",
    () =>
      Effect.gen(function* () {
        const asked = yield* Deferred.make<void>();
        const config = options(() =>
          Deferred.succeed(asked, undefined).pipe(Effect.andThen(Effect.never)),
        );
        const fiber = yield* Effect.forkChild(run(one(three), config));
        yield* Deferred.await(asked);
        yield* TestClock.adjust("4 seconds");
        const { result } = yield* Fiber.join(fiber);
        expect(result.split).toBeUndefined();
      }),
  );

  effectIt.effect("nothing is sent when splitting is off, not automatic, or not offered", () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const config = (settings: Parameters<typeof ServerSettings.layerTest>[0] = {}) =>
        options((input) => {
          calls.push(input.user);
          return reply(verdict());
        }, settings);
      const off = yield* run(one(three), config({ autoSplitThreads: false }));
      const shadow = yield* run(one(three), config({ routingMode: "shadow" }));
      const notOffered = yield* run(one(three, { splitEligible: false }), config());
      const followUp = yield* run(one(three, { newThread: false }), config());
      const pinned = yield* run(one(three, { pinned: true }), config());
      expect(calls).toEqual([]);
      for (const { result } of [off, shadow, notOffered, followUp, pinned])
        expect(result.split).toBeUndefined();
    }),
  );

  effectIt.effect(
    "no judge is used without an allowed, checked, affordable paid or local model",
    () =>
      Effect.gen(function* () {
        const calls: string[] = [];
        const complete: AutoPilotEndpoints.AutoPilotEndpoints["Service"]["complete"] = (input) => {
          calls.push(input.user);
          return reply(verdict());
        };
        const base = options(complete);
        const never = yield* run(one(three), options(complete, { autoPilotPaidUse: "never" }));
        const capped = yield* run(one(three), {
          ...base,
          autoPilot: { ...base.autoPilot, spentTodayUsd: 5 },
        });
        const unchecked = yield* run(one(three), {
          ...base,
          autoPilot: { ...base.autoPilot, passed: [] },
        });
        expect(calls).toEqual([]);
        for (const { result } of [never, capped, unchecked]) expect(result.split).toBeUndefined();
      }),
  );
});

effectIt.effect(
  "durable quota blocks every turn source and both initial and fallback routing",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const quota = yield* ProviderQuotaStore.ProviderQuotaStore;
      const routing = yield* RoutingService.RoutingService;
      yield* quota.record(a);
      for (const startedByUser of [true, false]) {
        const refusal = yield* routing.admitTurn({
          instanceId: a,
          model: "claude-sonnet-5",
          startedByUser,
        });
        expect(refusal?.title).toBe("Provider usage limit reached");
        expect(refusal?.message).toContain("Reset time is unknown");
      }
      const input = {
        commandId: "quota-initial",
        threadId: "quota-thread",
        text: "Fix this bug",
        attachmentCount: 0,
        current: { instanceId: a, model: "claude-sonnet-5" },
        pinned: false,
        newThread: true,
      };
      const initial = yield* routing.select(input);
      expect(initial.selection.instanceId).toBe(b);
      yield* quota.record(b);
      expect(
        yield* routing.failoverTarget({
          commandId: "quota-fallback",
          threadId: "quota-thread",
          messageId: "quota-message",
          current: input.current,
        }),
      ).toBeNull();
      expect(
        (yield* routing.admitTurn({
          instanceId: b,
          model: "claude-sonnet-5",
          startedByUser: false,
        }))?.title,
      ).toBe("Provider usage limit reached");
      yield* quota.retryUnknown(a);
      expect(
        yield* routing.admitTurn({ instanceId: a, model: "claude-sonnet-5", startedByUser: true }),
      ).toBeNull();
    }).pipe(
      Effect.provide(
        routingLayerWith({ settings: { routingMode: "automatic", autoPilotFailover: true } }),
      ),
      Effect.provideService(
        ProviderRegistry.ProviderRegistry,
        mockRegistry(
          [a, b].map((instanceId) =>
            provider({
              instanceId,
              driver: ProviderDriverKind.make("claudeAgent"),
              auth: { status: "authenticated", profileId: instanceId },
              models: [
                { slug: "claude-sonnet-5", name: "Sonnet", isCustom: false, capabilities: null },
              ],
            }),
          ),
        ),
      ),
      Effect.provide(ProviderQuotaStore.layer.pipe(Layer.provide(KeyValueStore.layerMemory))),
    ),
);

effectIt.effect(
  "a used-up model allowance leaves the account's other models running, on fresh usage windows",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const routing = yield* RoutingService.RoutingService;
      const fable = { instanceId: a, model: "claude-fable-5-2" };
      expect((yield* routing.admitTurn({ ...fable, startedByUser: true }))?.title).toBe(
        "Provider usage limit reached",
      );
      expect(
        yield* routing.admitTurn({ instanceId: a, model: "claude-sonnet-5", startedByUser: true }),
      ).toBeNull();
      // The only account: the thread carries on there with a model that still has room.
      const moved = yield* routing.failoverTarget({
        commandId: "limit-move:model-thread:run-1",
        threadId: "model-thread",
        messageId: "limit-move:model-thread:run-1",
        current: fable,
      });
      expect(moved?.selection).toEqual({ instanceId: a, model: "claude-sonnet-5" });
    }).pipe(
      Effect.provide(
        routingLayerWith({
          settings: {
            routingMode: "automatic",
            autoPilotFailover: true,
            autoPilotChangeModelChoice: true,
          },
        }),
      ),
      Effect.provideService(
        ProviderRegistry.ProviderRegistry,
        mockRegistry([
          provider({
            driver: ProviderDriverKind.make("claudeAgent"),
            models: [
              { slug: "claude-fable-5-2", name: "Fable", isCustom: false, capabilities: null },
              {
                slug: "claude-sonnet-5",
                name: "Sonnet",
                isCustom: false,
                isDefault: true,
                capabilities: null,
              },
            ],
            usageLimits: {
              checkedAt: timestamp,
              windows: [
                { id: "five_hour", kind: "session", label: "Session", usedPercent: 20 },
                { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 30 },
                {
                  id: "seven_day_fable",
                  kind: "weekly",
                  label: "Weekly · Fable",
                  usedPercent: 100,
                  resetsAt: "2026-10-05T05:00:00.000Z",
                },
              ],
            },
          }),
        ]),
      ),
      Effect.provide(ProviderQuotaStore.layer.pipe(Layer.provide(KeyValueStore.layerMemory))),
    ),
);

effectIt.effect(
  "repaired Grok exhaustion excludes cached zero and missing billing from automatic Claude routing",
  () => {
    const providers = [
      provider({
        instanceId: a,
        auth: { status: "authenticated" },
        usageLimits: {
          checkedAt: timestamp,
          windows: [{ id: "subscription", kind: "weekly", label: "Weekly", usedPercent: 0 }],
        },
      }),
      provider({
        instanceId: b,
        driver: ProviderDriverKind.make("claudeAgent"),
        auth: { status: "authenticated", profileId: "claude" },
        models: [{ slug: "claude-sonnet-5", name: "Sonnet", isCustom: false, capabilities: null }],
      }),
    ];
    return Effect.gen(function* () {
      yield* TestClock.setTime(now + 1000);
      const sql = yield* SqlClient.SqlClient;
      const backing = yield* KeyValueStore.KeyValueStore;
      yield* backing.set(`instance:${a}`, '{"reportedAt":0,"resetAt":null,"released":true}');
      yield* backing.set(`bootstrapped:${a}`, "1");
      yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json, provider_instance_id)
      VALUES ('denial', 'thread', 1, 'grok', 'failed', '1970-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z', '{"rootNodeId":null}', ${a})`;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
      VALUES ('failure', 'thread', 'denial', 1, 'error', 'failed', '1970-01-01T00:00:00.000Z',
      '{"updatedAt":"1970-01-01T00:00:00.000Z","failure":{"class":"usage_limit"}}')`;
      const routing = yield* RoutingService.RoutingService;
      const quota = yield* ProviderQuotaStore.ProviderQuotaStore;
      const request = {
        commandId: "legacy-grok-routing",
        threadId: "thread",
        text: "Fix this bug",
        attachmentCount: 0,
        current: { instanceId: b, model: "claude-sonnet-5" },
        pinned: false,
        newThread: true,
      };
      for (const refresh of [false, true]) {
        if (refresh) {
          yield* TestClock.adjust("1 second");
          providers[0] = {
            ...providers[0]!,
            usageLimits: grokUsageResponseToLimits(
              {
                config: {
                  currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: "2026-10-10T00:00:00Z" },
                },
              },
              DateTime.formatIso(yield* DateTime.now),
            ),
          };
        }
        expect(
          (yield* routing.select({ ...request, commandId: `${request.commandId}:${refresh}` }))
            .selection.instanceId,
        ).toBe(b);
        expect(
          (yield* routing.admitTurn({ instanceId: a, model: "model", startedByUser: false }))
            ?.title,
        ).toBe("Provider usage limit reached");
        expect(
          yield* routing.failoverTarget({
            commandId: `fallback:${refresh}`,
            threadId: "thread",
            messageId: "message",
            current: request.current,
          }),
        ).toBeNull();
        yield* quota.retryUnknown(b, providers[1]);
        expect((yield* quota.inspect(providers[0]!)).blocked).toBe(true);
      }
    }).pipe(
      Effect.provide(
        routingLayerWith({ settings: { routingMode: "automatic", autoPilotFailover: true } }).pipe(
          Layer.provideMerge(
            ProviderQuotaStore.layer.pipe(
              Layer.provideMerge(KeyValueStore.layerMemory),
              Layer.provideMerge(SqlitePersistenceMemory),
            ),
          ),
          Layer.provide(Layer.succeed(ProviderRegistry.ProviderRegistry, mockRegistry(providers))),
        ),
      ),
    );
  },
);

describe("scheduledRunAccount for a board item on a usage hold (onlyWhenHeld)", () => {
  const model = (slug: string) => ({ slug, name: slug, isCustom: false, capabilities: null });
  const claude1 = provider({
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driver: ProviderDriverKind.make("claudeAgent"),
    models: [model("claude-fable-5-2"), model("claude-opus-5-5")],
  });
  const claude2 = provider({
    ...claude1,
    instanceId: ProviderInstanceId.make("claude-2"),
    auth: { status: "authenticated", profileId: "profile-claude-2" },
  });
  const codex = provider({
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    auth: { status: "authenticated", profileId: "profile-codex" },
    models: [model("gpt-6.2-astra")],
  });
  const fable = { instanceId: claude1.instanceId, model: "claude-fable-5-2" };
  const astra = { instanceId: codex.instanceId, model: "gpt-6.2-astra" };
  const fableHold: ProviderQuotaStore.QuotaEligibility = {
    blocked: true,
    resetAt: "2026-10-06T05:00:00.000Z",
    scope: ["fable"],
  };
  const accountHold: ProviderQuotaStore.QuotaEligibility = {
    blocked: true,
    resetAt: "2026-10-06T05:00:00.000Z",
  };
  /** The account each run would start on, with the router off as on the live server. */
  const ask = (
    holds: Readonly<Record<string, ProviderQuotaStore.QuotaEligibility | "unreadable">>,
    request: Parameters<RoutingService.RoutingService["Service"]["scheduledRunAccount"]>[0],
    routingMode: "manual" | "automatic" = "manual",
  ) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      return yield* (yield* RoutingService.RoutingService).scheduledRunAccount(request);
    }).pipe(
      Effect.provide(
        routingLayerWith({ settings: { routingMode } }).pipe(
          Layer.provide(
            Layer.mock(ProviderQuotaStore.ProviderQuotaStore)({
              inspect: (target) => {
                const hold = holds[target.instanceId];
                return hold === "unreadable"
                  ? Effect.fail(new ProviderQuotaStore.ProviderQuotaError({ cause: "test" }))
                  : Effect.succeed(hold ?? { blocked: false, resetAt: null });
              },
            }),
          ),
          Layer.provide(
            Layer.succeed(
              ProviderRegistry.ProviderRegistry,
              mockRegistry([claude1, claude2, codex]),
            ),
          ),
        ),
      ),
    );

  effectIt.effect("releases the item when the hold narrows to a model it does not run", () =>
    Effect.gen(function* () {
      // Claude 1's hold is Fable only; an Opus item stays on Claude 1 and nothing moves it.
      const opus = { instanceId: claude1.instanceId, model: "claude-opus-5-5" };
      for (const routingMode of ["manual", "automatic"] as const)
        expect(
          yield* ask(
            { claudeAgent: fableHold, "claude-2": accountHold },
            { current: opus, fallback: astra, what: "this item", onlyWhenHeld: true },
            routingMode,
          ),
        ).toBeNull();
      // With the router off a run that is not held is never balanced onto another account.
      expect(
        yield* ask({}, { current: fable, fallback: astra, what: "this item", onlyWhenHeld: true }),
      ).toBeNull();
    }),
  );

  effectIt.effect("runs the same model on the other account while the hold stays", () =>
    Effect.gen(function* () {
      const pick = yield* ask(
        { claudeAgent: fableHold },
        { current: fable, fallback: astra, what: "this item", onlyWhenHeld: true },
      );
      expect(pick?.selection).toEqual({ instanceId: "claude-2", model: "claude-fable-5-2" });
      expect(pick?.reason).toContain("so this item started on");
    }),
  );

  effectIt.effect("runs on the fallback the item names when no Claude account is free", () =>
    Effect.gen(function* () {
      const pick = yield* ask(
        { claudeAgent: fableHold, "claude-2": accountHold },
        { current: fable, fallback: astra, what: "this item", onlyWhenHeld: true },
      );
      expect(pick?.selection).toEqual(astra);
      // Before the fix the router being off kept every board item on its held account.
      expect(
        yield* ask(
          { claudeAgent: fableHold, "claude-2": accountHold },
          { current: fable, fallback: astra, what: "this item" },
        ),
      ).toBeNull();
    }),
  );

  effectIt.effect("keeps a held item with no fallback, or an unreadable quota, waiting", () =>
    Effect.gen(function* () {
      // Its own model is held on both Claude accounts and it names no fallback.
      expect(
        yield* ask(
          { claudeAgent: fableHold, "claude-2": fableHold },
          { current: fable, fallback: null, what: "this item", onlyWhenHeld: true },
        ),
      ).toBeNull();
      // The fallback's account is held too.
      expect(
        yield* ask(
          { claudeAgent: fableHold, "claude-2": accountHold, codex: accountHold },
          { current: fable, fallback: astra, what: "this item", onlyWhenHeld: true },
        ),
      ).toBeNull();
      // A quota that cannot be read counts as held: the item is not let go on its own account.
      const unreadable = yield* ask(
        { claudeAgent: "unreadable", "claude-2": accountHold, codex: accountHold },
        { current: fable, fallback: astra, what: "this item", onlyWhenHeld: true },
      );
      expect(unreadable).toBeNull();
    }),
  );

  effectIt.effect(
    "moves to the fallback when the planned account does not offer the requested model",
    () =>
      Effect.gen(function* () {
        const missing = { instanceId: claude1.instanceId, model: "claude-unoffered-9" };
        const pick = yield* ask(
          {},
          { current: missing, fallback: astra, what: "this item", onlyWhenHeld: true },
          "manual",
        );
        expect(pick?.selection).toEqual(astra);
      }),
  );

  effectIt.effect(
    "with balanceSameDriver in manual mode, balances across healthier same-driver accounts without changing model, and falls back only when all same-driver accounts are held",
    () =>
      Effect.gen(function* () {
        const windowAt = (usedPercent: number) => ({
          checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now - 60_000)),
          windows: [
            {
              id: "weekly",
              kind: "weekly" as const,
              label: "Weekly",
              usedPercent,
              resetsAt: "2026-10-12T00:00:00.000Z",
            },
          ],
        });
        const busyClaude1 = provider({
          ...claude1,
          usageLimits: windowAt(70),
        });
        const roomyClaude2 = provider({
          ...claude2,
          usageLimits: windowAt(20),
        });
        const roomyCodex = provider({
          ...codex,
          usageLimits: windowAt(5),
        });
        const askBalanced = (
          providersList: ReadonlyArray<ServerProvider>,
          holds: Readonly<Record<string, ProviderQuotaStore.QuotaEligibility>>,
        ) =>
          Effect.gen(function* () {
            yield* TestClock.setTime(now);
            return yield* (yield* RoutingService.RoutingService).scheduledRunAccount({
              current: fable,
              fallback: astra,
              what: "this item",
              balanceSameDriver: true,
            });
          }).pipe(
            Effect.provide(
              routingLayerWith({ settings: { routingMode: "manual" } }).pipe(
                Layer.provide(
                  Layer.mock(ProviderQuotaStore.ProviderQuotaStore)({
                    inspect: (target) =>
                      Effect.succeed(holds[target.instanceId] ?? { blocked: false, resetAt: null }),
                  }),
                ),
                Layer.provide(
                  Layer.succeed(
                    ProviderRegistry.ProviderRegistry,
                    mockRegistry([...providersList]),
                  ),
                ),
              ),
            ),
          );

        // 1. Healthy claude1 (30% left) vs claude2 (80% left) in manual mode -> moves to claude2 keeping exact model.
        const balanced = yield* askBalanced([busyClaude1, roomyClaude2, roomyCodex], {});
        expect(balanced?.selection).toEqual({
          ...fable,
          instanceId: claude2.instanceId,
        });

        // 2. Healthy claude1 (30% left) with claude2 held -> stays on claude1 (never switches to codex fallback while healthy).
        const staysHealthy = yield* askBalanced([busyClaude1, roomyClaude2, roomyCodex], {
          "claude-2": fableHold,
        });
        expect(staysHealthy).toBeNull();

        // 3. Both claude accounts held -> falls back to codex fallback even in manual mode.
        const fallback = yield* askBalanced([busyClaude1, roomyClaude2, roomyCodex], {
          claudeAgent: fableHold,
          "claude-2": fableHold,
        });
        expect(fallback?.selection).toEqual(astra);
      }),
  );
});

describe("background stale quota refresh in autoPilotPool", () => {
  const model = (slug: string) => ({ slug, name: slug, isCustom: false, capabilities: null });

  effectIt.effect(
    "kicks a throttled background refresh when a subscription account has quota_stale during routing",
    () =>
      Effect.gen(function* () {
        const refreshed: Array<string> = [];
        const staleCodex = provider({
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          auth: { status: "authenticated", profileId: "profile-codex" },
          models: [model("gpt-6.2-astra")],
          usageLimits: {
            checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now - 10 * 60_000)),
            windows: [
              {
                id: "weekly",
                kind: "weekly",
                label: "Weekly",
                usedPercent: 10,
                resetsAt: "2026-10-12T00:00:00.000Z",
                windowDurationMins: 10_080,
              },
            ],
          },
        });
        const claude = provider({
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
          models: [model("claude-opus-5-5")],
        });

        const registry = ProviderRegistry.ProviderRegistry.of({
          ...mockRegistry([claude, staleCodex]),
          refreshInstance: (instanceId) =>
            Effect.sync(() => {
              refreshed.push(instanceId);
            }).pipe(Effect.as([claude, staleCodex])),
        });

        yield* Effect.gen(function* () {
          yield* TestClock.setTime(now);
          const routing = yield* RoutingService.RoutingService;

          // Read-only preview must not trigger background provider refreshes.
          yield* routing.preview({
            instanceId: claude.instanceId,
            task: "general",
            cwd: null,
          });
          yield* Effect.yieldNow;
          expect(refreshed).toEqual([]);

          // Active failover inspection triggers a background refresh for the stale account.
          yield* routing.failoverTarget({
            commandId: "cmd-stale-1",
            threadId: "thread-stale",
            messageId: "msg-stale-1",
            current: { instanceId: claude.instanceId, model: "claude-opus-5-5" },
          });
          yield* Effect.yieldNow;
          expect(refreshed).toEqual(["codex"]);

          // Repeated calls within the 2-minute cooldown do not re-trigger refresh.
          yield* routing.failoverTarget({
            commandId: "cmd-stale-2",
            threadId: "thread-stale",
            messageId: "msg-stale-2",
            current: { instanceId: claude.instanceId, model: "claude-opus-5-5" },
          });
          yield* Effect.yieldNow;
          expect(refreshed).toEqual(["codex"]);

          // After the 2-minute cooldown expires, scheduledRunAccount also triggers a refresh.
          yield* TestClock.adjust("2 minutes");
          yield* routing.scheduledRunAccount({
            current: { instanceId: claude.instanceId, model: "claude-opus-5-5" },
            fallback: { instanceId: staleCodex.instanceId, model: "gpt-6.2-astra" },
            what: "scheduled test",
            onlyWhenHeld: true,
          });
          yield* Effect.yieldNow;
          expect(refreshed).toEqual(["codex", "codex"]);
        }).pipe(
          Effect.provide(
            routingLayerWith({
              settings: { routingMode: "manual", autoPilotFailover: true },
            }).pipe(
              Layer.provide(
                Layer.mock(ProviderQuotaStore.ProviderQuotaStore)({
                  inspect: (target) =>
                    Effect.succeed(
                      target.instanceId === claude.instanceId
                        ? { blocked: true, resetAt: "2026-10-06T05:00:00.000Z" }
                        : { blocked: false, resetAt: null },
                    ),
                }),
              ),
              Layer.provide(Layer.succeed(ProviderRegistry.ProviderRegistry, registry)),
            ),
          ),
        );
      }),
  );

  effectIt.effect(
    "proactively refreshes approaching-stale subscription accounts during new-thread routing",
    () =>
      Effect.gen(function* () {
        const refreshed: Array<string> = [];
        const agingCodex = provider({
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          auth: { status: "authenticated", profileId: "profile-codex" },
          models: [model("gpt-6.2-astra")],
          usageLimits: {
            // 3.5 minutes old: still available (< 5 min MAX_QUOTA_AGE_MS), but past the 3-minute proactive refresh threshold.
            checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now - 210_000)),
            windows: [
              {
                id: "weekly",
                kind: "weekly",
                label: "Weekly",
                usedPercent: 15,
                resetsAt: "2026-10-12T00:00:00.000Z",
                windowDurationMins: 10_080,
              },
            ],
          },
        });
        const freshClaude = provider({
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
          models: [model("claude-opus-5-5")],
          usageLimits: {
            checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now - 30_000)),
            windows: [
              {
                id: "weekly",
                kind: "weekly",
                label: "Weekly",
                usedPercent: 10,
                resetsAt: "2026-10-12T00:00:00.000Z",
                windowDurationMins: 10_080,
              },
            ],
          },
        });

        const registry = ProviderRegistry.ProviderRegistry.of({
          ...mockRegistry([freshClaude, agingCodex]),
          refreshInstance: (instanceId) =>
            Effect.sync(() => {
              refreshed.push(instanceId);
            }).pipe(Effect.as([freshClaude, agingCodex])),
        });

        yield* Effect.gen(function* () {
          yield* TestClock.setTime(now);
          const routing = yield* RoutingService.RoutingService;

          yield* routing.select({
            commandId: "cmd-route-proactive-1",
            threadId: "thread-route-proactive",
            messageId: "msg-route-proactive-1",
            text: "implement a small helper",
            attachmentCount: 0,
            current: { instanceId: freshClaude.instanceId, model: "claude-opus-5-5" },
            pinned: false,
            cwd: null,
            newThread: true,
          });
          yield* Effect.yieldNow;

          // Only the approaching-stale account (>= 3 min) is proactively refreshed; the 30s-old account is untouched.
          expect(refreshed).toEqual(["codex"]);
        }).pipe(
          Effect.provide(
            routingLayerWith({
              settings: { routingMode: "automatic" },
            }).pipe(
              Layer.provide(
                Layer.mock(ProviderQuotaStore.ProviderQuotaStore)({
                  inspect: () => Effect.succeed({ blocked: false, resetAt: null }),
                }),
              ),
              Layer.provide(Layer.succeed(ProviderRegistry.ProviderRegistry, registry)),
            ),
          ),
        );
      }),
  );

  effectIt.effect(
    "deduplicates routing.failover.no-target info logs across remainingPercent drift",
    () =>
      Effect.gen(function* () {
        let antigravityUsedPercent = 87.37;
        const claude = provider({
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
          models: [model("claude-opus-5-5")],
          usageLimits: {
            checkedAt: timestamp,
            windows: [
              {
                id: "weekly",
                kind: "weekly",
                label: "Weekly",
                usedPercent: 100,
                resetsAt: "2026-10-12T00:00:00.000Z",
                windowDurationMins: 10_080,
              },
            ],
          },
        });
        const makeAntigravity = () =>
          provider({
            instanceId: ProviderInstanceId.make("antigravity"),
            driver: ProviderDriverKind.make("antigravity"),
            auth: { status: "authenticated", profileId: "profile-ag" },
            models: [model("gemini-4-neon")],
            usageLimits: {
              checkedAt: timestamp,
              windows: [
                {
                  id: "weekly",
                  kind: "weekly",
                  label: "Weekly",
                  usedPercent: antigravityUsedPercent,
                  resetsAt: "2026-10-12T00:00:00.000Z",
                  windowDurationMins: 10_080,
                },
              ],
            },
          });

        const registry = ProviderRegistry.ProviderRegistry.of({
          ...mockRegistry([claude, makeAntigravity()]),
          getProviders: Effect.sync(() => [claude, makeAntigravity()]),
        });

        const infoMessages: Array<string> = [];
        const testLogger = Logger.make(({ logLevel, message }) => {
          if (logLevel === "Info") {
            const text = Array.isArray(message) ? message.map(String).join(" ") : String(message);
            if (text.includes("routing.failover.no-target")) {
              infoMessages.push(text);
            }
          }
        });

        yield* Effect.gen(function* () {
          yield* TestClock.setTime(now);
          const routing = yield* RoutingService.RoutingService;

          yield* routing.failoverTarget({
            commandId: "cmd-notarget-1",
            threadId: "thread-notarget",
            messageId: "msg-notarget-1",
            current: { instanceId: claude.instanceId, model: "claude-opus-5-5" },
          });

          // Drift remainingPercent on an ineligible (different-model) account without changing any reason.
          antigravityUsedPercent = 87.79;
          yield* routing.failoverTarget({
            commandId: "cmd-notarget-2",
            threadId: "thread-notarget",
            messageId: "msg-notarget-2",
            current: { instanceId: claude.instanceId, model: "claude-opus-5-5" },
          });

          expect(infoMessages).toHaveLength(1);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              routingLayerWith({
                settings: {
                  routingMode: "manual",
                  autoPilotFailover: true,
                },
              }).pipe(
                Layer.provide(
                  Layer.mock(ProviderQuotaStore.ProviderQuotaStore)({
                    inspect: (target) =>
                      Effect.succeed(
                        target.instanceId === claude.instanceId
                          ? { blocked: true, resetAt: "2026-10-06T05:00:00.000Z" }
                          : { blocked: false, resetAt: null },
                      ),
                  }),
                ),
                Layer.provide(Layer.succeed(ProviderRegistry.ProviderRegistry, registry)),
              ),
              Logger.layer([testLogger]),
            ),
          ),
        );
      }),
  );

  effectIt.effect(
    "preview with includeAnalytics: false skips scorecard and autoPilot analytics while returning forecast and thread decisions",
    () =>
      Effect.gen(function* () {
        const account = provider({
          instanceId: ProviderInstanceId.make("claude-analytics-skip"),
          driver: ProviderDriverKind.make("claudeAgent"),
          models: [model("claude-opus-5-5"), model("claude-sonnet-5"), model("claude-haiku-4-5")],
          usageLimits: {
            checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now - 30_000)),
            windows: [
              {
                id: "weekly",
                kind: "weekly",
                label: "Weekly",
                usedPercent: 10,
                resetsAt: "2026-10-12T00:00:00.000Z",
                windowDurationMins: 10_080,
              },
            ],
          },
        });
        yield* Effect.gen(function* () {
          yield* TestClock.setTime(now);
          const routing = yield* RoutingService.RoutingService;
          const selected = yield* routing.select({
            commandId: "cmd-analytics-skip-1",
            threadId: "thread-analytics-skip",
            messageId: "msg-analytics-skip-1",
            cwd: null,
            text: "Fix a typo in the README.",
            attachmentCount: 0,
            current: { instanceId: account.instanceId, model: "claude-opus-5-5" },
            pinned: false,
            newThread: true,
          });

          const forecast = yield* routing.preview({
            instanceId: null,
            cwd: null,
            task: "Fix a typo in the README.",
            modelSelection: selected.selection,
            includeAnalytics: false,
          });
          expect(forecast.scorecard).toBeUndefined();
          expect(forecast.autoPilot).toBeUndefined();
          expect(forecast.predicted).toBeDefined();

          const lightThread = yield* routing.preview({
            instanceId: null,
            cwd: null,
            task: "",
            threadId: "thread-analytics-skip",
            includeAnalytics: false,
          });
          expect(lightThread.scorecard).toBeUndefined();
          expect(lightThread.autoPilot).toBeUndefined();
          expect(lightThread.threadDecisions?.length).toBeGreaterThan(0);

          const full = yield* routing.preview({
            instanceId: null,
            cwd: null,
            task: "",
            threadId: "thread-analytics-skip",
          });
          expect(full.scorecard).toBeDefined();
          expect(full.autoPilot).toBeDefined();
        }).pipe(
          Effect.provide(routingLayerWith({ settings: { routingMode: "automatic" } })),
          Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([account])),
        );
      }),
  );
});

describe("skill candidate ranking and Claude skillOverrides enforcement", () => {
  it("ranks explicit references first, then task relevance, then alphabetical before slicing to JEV_MAX_SKILLS", () => {
    const filler = Array.from({ length: JEV_MAX_SKILLS + 20 }, (_, i) => ({
      name: `managed:a-filler-${String(i).padStart(3, "0")}`,
      description: "Unrelated filler skill for testing truncation behavior.",
      matchedTerms: [] as readonly string[],
    }));
    const relevantLate = {
      name: "managed:zebra-stripe-billing",
      description: "Audit Stripe billing webhooks and subscription invoices.",
      matchedTerms: [] as readonly string[],
    };
    const explicitLate = {
      name: "managed:zz-manual-audit",
      description: "Completely unrelated description.",
      matchedTerms: [] as readonly string[],
    };
    const explicit = (name: string) => name === "managed:zz-manual-audit";

    const ranked = RoutingService.rankJevSkillCandidates(
      [...filler, relevantLate, explicitLate],
      "Please inspect our Stripe billing webhooks with $zz-manual-audit",
      explicit,
      JEV_MAX_SKILLS,
    );

    expect(ranked).toHaveLength(JEV_MAX_SKILLS);
    expect(ranked[0]?.name).toBe("managed:zz-manual-audit");
    expect(ranked[1]?.name).toBe("managed:zebra-stripe-billing");
  });

  effectIt.effect(
    "excludes user-invocable-only and off managed skills from Jev candidates and auto-attachment while still allowing explicit $name and /name",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const configDir = yield* fs.makeTempDirectoryScoped({
          prefix: "workbench-routing-overrides-",
        });
        const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "workbench-routing-cwd-" });

        yield* fs.writeFileString(
          path.join(configDir, "settings.json"),
          '{"skillOverrides":{"manual-only":"user-invocable-only"}}',
        );
        yield* fs.makeDirectory(path.join(workspace, ".claude"), { recursive: true });
        yield* fs.writeFileString(
          path.join(workspace, ".claude", "settings.local.json"),
          '{"skillOverrides":{"project-off":"off"}}',
        );

        const seenByJev: Array<ReadonlyArray<string>> = [];
        const advisor: Partial<JevAdvisor.JevAdvisor["Service"]> = {
          configured: Effect.succeed(true),
          assess: (input) => {
            seenByJev.push(input.skills.map((skill) => skill.name));
            return Effect.succeed({
              requestId: "test-req",
              receiptId: "test-receipt",
              model: "jev-1.13.0",
              costMicroUsd: 10,
              inputTokens: 10,
              capability: "standard" as const,
              effort: "medium" as const,
              skillName: "managed:manual-only",
              skillNames: ["managed:manual-only", "managed:project-off", "managed:auto-ok"],
              confidence: { capability: 0.9, effort: 0.9, skill: 0.9 },
            });
          },
        };

        const claude = provider({
          driver: ProviderDriverKind.make("claudeAgent"),
          models: ["claude-opus-5", "claude-sonnet-5", "claude-haiku-5"].map((slug) => ({
            slug,
            name: slug,
            isCustom: false,
            capabilities: { optionDescriptors: [] },
          })),
        });
        const baseMessage = {
          commandId: "cmd-override-1",
          threadId: "thread-override-auto",
          cwd: workspace,
          attachmentCount: 0,
          current: { instanceId: a, model: "claude-sonnet-5" },
          pinned: false,
          newThread: true,
        };
        const admitSkill = (id: string, description: string, hexChar: string) => ({
          id,
          name: id,
          description,
          source: "local:fixture",
          sourceRevision: "1",
          sourceSha256: hexChar.repeat(64),
          reviewNote: "Reviewed for test",
          permissions: [],
          projectRoots: [],
          dependencies: [],
          stages: [{ stage: "implement" as const, instructions: `Follow ${id} workflow.` }],
        });

        yield* Effect.gen(function* () {
          const catalog = yield* ManagedSkillCatalog.ManagedSkillCatalog;
          const routing = yield* RoutingService.RoutingService;

          for (const skill of [
            admitSkill("manual-only", "Invoice reconciliation checklist", "a"),
            admitSkill("project-off", "Invoice off checklist", "b"),
            admitSkill("auto-ok", "Invoice automatic helper", "c"),
          ]) {
            const admitted = yield* catalog.admit(skill);
            yield* catalog.setEnabled({ ...admitted, enabled: true });
          }

          // 1. Implicit task: manual-only and project-off must NOT be sent to Jev or auto-attached.
          const autoSelected = yield* routing.select({
            ...baseMessage,
            threadId: "thread-override-auto",
            text: "Reconcile the monthly invoices",
          });
          expect(seenByJev[0]).toContain("managed:auto-ok");
          expect(seenByJev[0]).not.toContain("managed:manual-only");
          expect(seenByJev[0]).not.toContain("managed:project-off");
          expect(autoSelected.skill).toContain("Follow auto-ok workflow.");
          expect(autoSelected.skill).not.toContain("Follow manual-only workflow.");
          expect(autoSelected.skill).not.toContain("Follow project-off workflow.");

          // 2. Explicit $manual-only: MUST still be allowed and attached.
          const explicitDollar = yield* routing.select({
            ...baseMessage,
            commandId: "cmd-override-2",
            threadId: "thread-override-dollar",
            text: "Use $manual-only on these invoices",
          });
          expect(explicitDollar.skill).toContain("Follow manual-only workflow.");
          expect(explicitDollar.skill).not.toContain("Follow project-off workflow.");

          // 3. Explicit /manual-only: MUST still be allowed and attached.
          const explicitSlash = yield* routing.select({
            ...baseMessage,
            commandId: "cmd-override-3",
            threadId: "thread-override-slash",
            text: "/manual-only reconcile March invoices",
          });
          expect(explicitSlash.skill).toContain("Follow manual-only workflow.");
          expect(explicitSlash.skill).not.toContain("Follow project-off workflow.");
        }).pipe(
          Effect.provide(
            routingLayerWith({
              advisor,
              claudeConfigDir: configDir,
              syncs: [],
              settings: {
                routingMode: "automatic",
                skillListing: "selected",
              },
            }),
          ),
          Effect.provideService(ProviderRegistry.ProviderRegistry, mockRegistry([claude])),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("quota_stale same-driver dispatch and failover recovery", () => {
  const model = (slug: string) => ({ slug, name: slug, isCustom: false, capabilities: null });
  const staleAt = DateTime.formatIso(DateTime.makeUnsafe(now - 10 * 60_000));
  const futureReset = "2026-10-12T00:00:00.000Z";
  const rm2Id = ProviderInstanceId.make("antigravity_antigravity_rm_2");
  const rmId = ProviderInstanceId.make("antigravity_antigravity_rm");

  const makeAntigravity = (
    instanceId: ProviderInstanceId,
    profileId: string,
    checkedAt: string,
    usedPercent: number,
  ) =>
    provider({
      instanceId,
      driver: ProviderDriverKind.make("antigravity"),
      displayName: instanceId,
      auth: { status: "authenticated", profileId },
      models: [model("gemini-4-neon")],
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: "gemini",
            kind: "weekly",
            label: "Gemini",
            usedPercent,
            resetsAt: futureReset,
            windowDurationMins: 10_080,
          },
        ],
      },
    });

  effectIt.effect(
    "scheduledRunAccount moves off a held primary when a same-driver alternate starts quota_stale and bounded refresh succeeds",
    () =>
      Effect.gen(function* () {
        const heldPrimary = makeAntigravity(rm2Id, "profile-rm-2", timestamp, 100);
        let alternate = makeAntigravity(rmId, "profile-rm", staleAt, 20);
        const refreshed: Array<string> = [];

        const registry = ProviderRegistry.ProviderRegistry.of({
          ...mockRegistry([heldPrimary, alternate]),
          getProviders: Effect.sync(() => [heldPrimary, alternate]),
          refreshInstance: (instanceId) =>
            Effect.sync(() => {
              refreshed.push(instanceId);
              if (instanceId === rmId) {
                alternate = makeAntigravity(rmId, "profile-rm", timestamp, 15);
              }
            }).pipe(Effect.as([heldPrimary, alternate])),
        });

        yield* Effect.gen(function* () {
          yield* TestClock.setTime(now);
          const routing = yield* RoutingService.RoutingService;
          const moved = yield* routing.scheduledRunAccount({
            current: { instanceId: rm2Id, model: "gemini-4-neon" },
            what: "platform-engineering scheduled run",
            onlyWhenHeld: true,
          });
          expect(refreshed).toEqual([rmId]);
          expect(moved?.selection).toEqual({ instanceId: rmId, model: "gemini-4-neon" });
        }).pipe(
          Effect.provide(
            routingLayerWith({ settings: { routingMode: "manual" } }).pipe(
              Layer.provide(
                Layer.mock(ProviderQuotaStore.ProviderQuotaStore)({
                  inspect: (target) =>
                    Effect.succeed(
                      target.instanceId === rm2Id
                        ? { blocked: true, resetAt: futureReset, scope: ["gemini"] }
                        : { blocked: false, resetAt: null },
                    ),
                }),
              ),
              Layer.provide(Layer.succeed(ProviderRegistry.ProviderRegistry, registry)),
            ),
          ),
        );
      }),
  );

  effectIt.effect(
    "scheduledRunAccount prefers an unblocked quota_stale same-driver alternate over returning null when bounded refresh times out or fails",
    () =>
      Effect.gen(function* () {
        const heldPrimary = makeAntigravity(rm2Id, "profile-rm-2", timestamp, 100);
        const staleAlternate = makeAntigravity(rmId, "profile-rm", staleAt, 25);

        // Case 1: bounded refresh hangs and times out (onlyWhenHeld: true).
        const timeoutRefreshed: Array<string> = [];
        const hangingRegistry = ProviderRegistry.ProviderRegistry.of({
          ...mockRegistry([heldPrimary, staleAlternate]),
          getProviders: Effect.succeed([heldPrimary, staleAlternate]),
          refreshInstance: (instanceId) =>
            Effect.sync(() => {
              timeoutRefreshed.push(instanceId);
            }).pipe(Effect.andThen(Effect.never)),
        });

        yield* Effect.gen(function* () {
          yield* TestClock.setTime(now);
          const routing = yield* RoutingService.RoutingService;
          const fiber = yield* Effect.forkChild(
            routing.scheduledRunAccount({
              current: { instanceId: rm2Id, model: "gemini-4-neon" },
              what: "this scheduled run",
              onlyWhenHeld: true,
            }),
          );
          yield* TestClock.adjust("4 seconds");
          const moved = yield* Fiber.join(fiber);
          expect(timeoutRefreshed).toEqual([rmId]);
          expect(moved?.selection).toEqual({ instanceId: rmId, model: "gemini-4-neon" });
          expect(moved?.reason).toContain("while its quota snapshot refreshes");
        }).pipe(
          Effect.provide(
            routingLayerWith({ settings: { routingMode: "manual" } }).pipe(
              Layer.provide(
                Layer.mock(ProviderQuotaStore.ProviderQuotaStore)({
                  inspect: (target) =>
                    Effect.succeed(
                      target.instanceId === rm2Id
                        ? { blocked: true, resetAt: futureReset, scope: ["gemini"] }
                        : { blocked: false, resetAt: null },
                    ),
                }),
              ),
              Layer.provide(Layer.succeed(ProviderRegistry.ProviderRegistry, hangingRegistry)),
            ),
          ),
        );

        // Case 2: bounded refresh fails in automatic routing mode (without onlyWhenHeld).
        const errorRefreshed: Array<string> = [];
        const failingRegistry = ProviderRegistry.ProviderRegistry.of({
          ...mockRegistry([heldPrimary, staleAlternate]),
          getProviders: Effect.succeed([heldPrimary, staleAlternate]),
          refreshInstance: (instanceId) =>
            Effect.sync(() => {
              errorRefreshed.push(instanceId);
            }).pipe(Effect.andThen(Effect.die("probe failed"))),
        });

        yield* Effect.gen(function* () {
          yield* TestClock.setTime(now);
          const routing = yield* RoutingService.RoutingService;
          const moved = yield* routing.scheduledRunAccount({
            current: { instanceId: rm2Id, model: "gemini-4-neon" },
            what: "this scheduled run",
          });
          expect(errorRefreshed).toEqual([rmId]);
          expect(moved?.selection).toEqual({ instanceId: rmId, model: "gemini-4-neon" });
        }).pipe(
          Effect.provide(
            routingLayerWith({ settings: { routingMode: "automatic" } }).pipe(
              Layer.provide(
                Layer.mock(ProviderQuotaStore.ProviderQuotaStore)({
                  inspect: (target) =>
                    Effect.succeed(
                      target.instanceId === rm2Id
                        ? { blocked: true, resetAt: futureReset, scope: ["gemini"] }
                        : { blocked: false, resetAt: null },
                    ),
                }),
              ),
              Layer.provide(Layer.succeed(ProviderRegistry.ProviderRegistry, failingRegistry)),
            ),
          ),
        );
      }),
  );

  effectIt.effect(
    "failoverTarget selects an unblocked same-driver alternate instead of logging routing.failover.no-target when quota is stale",
    () =>
      Effect.gen(function* () {
        const heldPrimary = makeAntigravity(rm2Id, "profile-rm-2", timestamp, 100);

        const makeLogger = (sink: Array<string>) =>
          Logger.make(({ logLevel, message }) => {
            if (logLevel === "Info" || logLevel === "Debug") {
              const text = Array.isArray(message) ? message.map(String).join(" ") : String(message);
              if (text.includes("routing.failover.no-target")) {
                sink.push(text);
              }
            }
          });

        // Case 1: bounded refresh succeeds and brings the alternate fresh.
        let refreshableAlt = makeAntigravity(rmId, "profile-rm", staleAt, 30);
        const refreshedSuccess: Array<string> = [];
        const noTargetSuccess: Array<string> = [];
        const successRegistry = ProviderRegistry.ProviderRegistry.of({
          ...mockRegistry([heldPrimary, refreshableAlt]),
          getProviders: Effect.sync(() => [heldPrimary, refreshableAlt]),
          refreshInstance: (instanceId) =>
            Effect.sync(() => {
              refreshedSuccess.push(instanceId);
              if (instanceId === rmId) {
                refreshableAlt = makeAntigravity(rmId, "profile-rm", timestamp, 10);
              }
            }).pipe(Effect.as([heldPrimary, refreshableAlt])),
        });

        yield* Effect.gen(function* () {
          yield* TestClock.setTime(now);
          const routing = yield* RoutingService.RoutingService;
          const target = yield* routing.failoverTarget({
            commandId: "cmd-stale-failover-success",
            threadId: "thread-stale-failover-success",
            messageId: "msg-stale-failover-success",
            current: { instanceId: rm2Id, model: "gemini-4-neon" },
          });
          expect(refreshedSuccess).toEqual([rmId]);
          expect(target?.selection).toEqual({ instanceId: rmId, model: "gemini-4-neon" });
          expect(noTargetSuccess).toHaveLength(0);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              routingLayerWith({
                settings: { routingMode: "manual", autoPilotFailover: true },
              }).pipe(
                Layer.provide(
                  Layer.mock(ProviderQuotaStore.ProviderQuotaStore)({
                    inspect: (target) =>
                      Effect.succeed(
                        target.instanceId === rm2Id
                          ? { blocked: true, resetAt: futureReset, scope: ["gemini"] }
                          : { blocked: false, resetAt: null },
                      ),
                  }),
                ),
                Layer.provide(Layer.succeed(ProviderRegistry.ProviderRegistry, successRegistry)),
              ),
              Logger.layer([makeLogger(noTargetSuccess)]),
            ),
          ),
        );

        // Case 2: bounded refresh times out and alternate stays quota_stale (unblocked).
        const staleAlt = makeAntigravity(rmId, "profile-rm", staleAt, 30);
        const refreshedTimeout: Array<string> = [];
        const noTargetTimeout: Array<string> = [];
        const hangingRegistry = ProviderRegistry.ProviderRegistry.of({
          ...mockRegistry([heldPrimary, staleAlt]),
          getProviders: Effect.succeed([heldPrimary, staleAlt]),
          refreshInstance: (instanceId) =>
            Effect.sync(() => {
              refreshedTimeout.push(instanceId);
            }).pipe(Effect.andThen(Effect.never)),
        });

        yield* Effect.gen(function* () {
          yield* TestClock.setTime(now);
          const routing = yield* RoutingService.RoutingService;
          const fiber = yield* Effect.forkChild(
            routing.failoverTarget({
              commandId: "cmd-stale-failover-timeout",
              threadId: "thread-stale-failover-timeout",
              messageId: "msg-stale-failover-timeout",
              current: { instanceId: rm2Id, model: "gemini-4-neon" },
            }),
          );
          yield* TestClock.adjust("4 seconds");
          const target = yield* Fiber.join(fiber);
          expect(refreshedTimeout).toEqual([rmId]);
          expect(target?.selection).toEqual({ instanceId: rmId, model: "gemini-4-neon" });
          expect(noTargetTimeout).toHaveLength(0);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              routingLayerWith({
                settings: { routingMode: "manual", autoPilotFailover: true },
              }).pipe(
                Layer.provide(
                  Layer.mock(ProviderQuotaStore.ProviderQuotaStore)({
                    inspect: (target) =>
                      Effect.succeed(
                        target.instanceId === rm2Id
                          ? { blocked: true, resetAt: futureReset, scope: ["gemini"] }
                          : { blocked: false, resetAt: null },
                      ),
                  }),
                ),
                Layer.provide(Layer.succeed(ProviderRegistry.ProviderRegistry, hangingRegistry)),
              ),
              Logger.layer([makeLogger(noTargetTimeout)]),
            ),
          ),
        );
      }),
  );

  effectIt.effect(
    "never selects a blocked same-driver alternate, never violates onlyInstanceIds, and never changes models when mayChangeModel is false",
    () =>
      Effect.gen(function* () {
        const heldPrimary = makeAntigravity(rm2Id, "profile-rm-2", timestamp, 100);
        const blockedStaleAlt = makeAntigravity(rmId, "profile-rm", staleAt, 20);

        // 1. Initially blocked in ProviderQuotaStore (even though snapshot is stale).
        const blockedRegistry = ProviderRegistry.ProviderRegistry.of({
          ...mockRegistry([heldPrimary, blockedStaleAlt]),
          getProviders: Effect.succeed([heldPrimary, blockedStaleAlt]),
          refreshInstance: () => Effect.succeed([heldPrimary, blockedStaleAlt]),
        });

        yield* Effect.gen(function* () {
          yield* TestClock.setTime(now);
          const routing = yield* RoutingService.RoutingService;
          expect(
            yield* routing.scheduledRunAccount({
              current: { instanceId: rm2Id, model: "gemini-4-neon" },
              onlyWhenHeld: true,
            }),
          ).toBeNull();
          expect(
            yield* routing.failoverTarget({
              commandId: "cmd-blocked-stale-1",
              threadId: "thread-blocked-stale-1",
              messageId: "msg-blocked-stale-1",
              current: { instanceId: rm2Id, model: "gemini-4-neon" },
            }),
          ).toBeNull();
        }).pipe(
          Effect.provide(
            routingLayerWith({
              settings: { routingMode: "manual", autoPilotFailover: true },
            }).pipe(
              Layer.provide(
                Layer.mock(ProviderQuotaStore.ProviderQuotaStore)({
                  inspect: () =>
                    Effect.succeed({ blocked: true, resetAt: futureReset, scope: ["gemini"] }),
                }),
              ),
              Layer.provide(Layer.succeed(ProviderRegistry.ProviderRegistry, blockedRegistry)),
            ),
          ),
        );

        // 2. Initially unblocked + stale, but bounded refresh reveals it is blocked.
        let revealedAlt = makeAntigravity(rmId, "profile-rm", staleAt, 20);
        let altBlocked = false;
        const revealRegistry = ProviderRegistry.ProviderRegistry.of({
          ...mockRegistry([heldPrimary, revealedAlt]),
          getProviders: Effect.sync(() => [heldPrimary, revealedAlt]),
          refreshInstance: (instanceId) =>
            Effect.sync(() => {
              if (instanceId === rmId) {
                revealedAlt = makeAntigravity(rmId, "profile-rm", timestamp, 100);
                altBlocked = true;
              }
            }).pipe(Effect.as([heldPrimary, revealedAlt])),
        });

        yield* Effect.gen(function* () {
          yield* TestClock.setTime(now);
          const routing = yield* RoutingService.RoutingService;
          expect(
            yield* routing.scheduledRunAccount({
              current: { instanceId: rm2Id, model: "gemini-4-neon" },
              onlyWhenHeld: true,
            }),
          ).toBeNull();
          expect(
            yield* routing.failoverTarget({
              commandId: "cmd-revealed-blocked-1",
              threadId: "thread-revealed-blocked-1",
              messageId: "msg-revealed-blocked-1",
              current: { instanceId: rm2Id, model: "gemini-4-neon" },
            }),
          ).toBeNull();
        }).pipe(
          Effect.provide(
            routingLayerWith({
              settings: { routingMode: "manual", autoPilotFailover: true },
            }).pipe(
              Layer.provide(
                Layer.mock(ProviderQuotaStore.ProviderQuotaStore)({
                  inspect: (target) =>
                    Effect.succeed(
                      target.instanceId === rm2Id || (target.instanceId === rmId && altBlocked)
                        ? { blocked: true, resetAt: futureReset, scope: ["gemini"] }
                        : { blocked: false, resetAt: null },
                    ),
                }),
              ),
              Layer.provide(Layer.succeed(ProviderRegistry.ProviderRegistry, revealRegistry)),
            ),
          ),
        );

        // 3. Respects onlyInstanceIds (Claude-only lane guard) and mayChangeModel === false.
        const claude1 = provider({
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
          auth: { status: "authenticated", profileId: "profile-c1" },
          models: [model("claude-opus-5-5")],
          usageLimits: {
            checkedAt: timestamp,
            windows: [
              {
                id: "weekly",
                kind: "weekly",
                label: "Weekly",
                usedPercent: 100,
                resetsAt: futureReset,
                windowDurationMins: 10_080,
              },
            ],
          },
        });
        const claude2Stale = provider({
          instanceId: ProviderInstanceId.make("claude-2"),
          driver: ProviderDriverKind.make("claudeAgent"),
          auth: { status: "authenticated", profileId: "profile-c2" },
          models: [model("claude-opus-5-5")],
          usageLimits: {
            checkedAt: staleAt,
            windows: [
              {
                id: "weekly",
                kind: "weekly",
                label: "Weekly",
                usedPercent: 10,
                resetsAt: futureReset,
                windowDurationMins: 10_080,
              },
            ],
          },
        });
        const claude3WrongModelStale = provider({
          instanceId: ProviderInstanceId.make("claude-3"),
          driver: ProviderDriverKind.make("claudeAgent"),
          auth: { status: "authenticated", profileId: "profile-c3" },
          models: [model("claude-sonnet-5")],
          usageLimits: {
            checkedAt: staleAt,
            windows: [
              {
                id: "weekly",
                kind: "weekly",
                label: "Weekly",
                usedPercent: 10,
                resetsAt: futureReset,
                windowDurationMins: 10_080,
              },
            ],
          },
        });
        const claudeRegistry = ProviderRegistry.ProviderRegistry.of({
          ...mockRegistry([claude1, claude2Stale, claude3WrongModelStale]),
          getProviders: Effect.succeed([claude1, claude2Stale, claude3WrongModelStale]),
          refreshInstance: () => Effect.succeed([claude1, claude2Stale, claude3WrongModelStale]),
        });

        yield* Effect.gen(function* () {
          yield* TestClock.setTime(now);
          const routing = yield* RoutingService.RoutingService;
          // claude-2 is excluded by onlyInstanceIds -> must NOT be chosen.
          expect(
            yield* routing.failoverTarget({
              commandId: "cmd-lane-guard-1",
              threadId: "thread-lane-guard-1",
              messageId: "msg-lane-guard-1",
              current: { instanceId: claude1.instanceId, model: "claude-opus-5-5" },
              onlyInstanceIds: [claude1.instanceId, claude3WrongModelStale.instanceId],
            }),
          ).toBeNull();
        }).pipe(
          Effect.provide(
            routingLayerWith({
              settings: { routingMode: "manual", autoPilotFailover: true },
            }).pipe(
              Layer.provide(
                Layer.mock(ProviderQuotaStore.ProviderQuotaStore)({
                  inspect: (target) =>
                    Effect.succeed(
                      target.instanceId === claude1.instanceId
                        ? { blocked: true, resetAt: futureReset }
                        : { blocked: false, resetAt: null },
                    ),
                }),
              ),
              Layer.provide(Layer.succeed(ProviderRegistry.ProviderRegistry, claudeRegistry)),
            ),
          ),
        );
      }),
  );
});
