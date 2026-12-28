import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import {
  DEFAULT_SERVER_SETTINGS,
  DirectorItemId,
  IsoDateTime,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ScheduledTaskError,
  ScheduledTaskId,
  type DirectorBoard,
  type DirectorItem,
  type OrgModelGuide,
  type ScheduledTask,
  type ServerProvider,
  type WorkspaceAgent,
} from "@t3tools/contracts";

import { AgentWorkspace } from "../agents/AgentWorkspace.ts";
import { ServerConfig } from "../config.ts";
import { ProcessRunner } from "../processRunner.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { ScheduledTaskService } from "../scheduledTasks/ScheduledTaskService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as DirectorOpsAlert from "./DirectorOpsAlert.ts";
import * as DirectorStore from "./DirectorStore.ts";
import * as ModelGuide from "./ModelGuide.ts";
import * as OpsAlert from "./OpsAlert.ts";

const START = Date.parse("2026-12-21T14:00:00.000Z");
const isoAt = (ms: number): IsoDateTime =>
  IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(ms))); // 9:00 AM EST
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const makeTask = (id: string, overrides: Partial<ScheduledTask> = {}): ScheduledTask => ({
  id: ScheduledTaskId.make(id),
  title: `Task ${id}`,
  prompt: "check",
  projectId: ProjectId.make("project-1"),
  workspaceStrategy: { type: "root" },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "agent",
  creationSource: "mcp",
  threadId: null,
  runThreadId: null,
  modelSelection: {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-6.3-astra",
  },
  schedule: { type: "interval", everyMs: 60 * 60_000 },
  enabled: true,
  createdAt: IsoDateTime.make("2026-12-20T00:00:00.000Z"),
  updatedAt: IsoDateTime.make("2026-12-20T00:00:00.000Z"),
  lastRunAt: IsoDateTime.make("2026-12-21T13:55:00.000Z"),
  lastRunStatus: "succeeded",
  lastRunError: null,
  nextRunAt: IsoDateTime.make("2026-12-21T15:00:00.000Z"),
  runCount: 1,
  ...overrides,
});

const makeBoardItem = (id: string, overrides: Partial<DirectorItem> = {}): DirectorItem =>
  ({
    id: DirectorItemId.make(id),
    initiativeId: null,
    title: `Board item ${id}`,
    laneAgentId: "org:engineering",
    requestedByAgentId: null,
    state: "queued",
    priority: "normal",
    createdAt: IsoDateTime.make("2026-12-21T12:00:00.000Z"),
    updatedAt: IsoDateTime.make("2026-12-21T12:00:00.000Z"),
    nextAttemptAt: null,
    holdReason: null,
    attempts: 0,
    maxAttempts: 3,
    runId: null,
    dependsOn: [],
    evidence: [],
    question: null,
    hardStop: false,
    ...overrides,
  }) as unknown as DirectorItem;

const makeProvider = (
  instanceId: string,
  driver: string,
  overrides: Partial<ServerProvider> = {},
): ServerProvider =>
  ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    displayName: instanceId,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: IsoDateTime.make("2026-12-21T14:00:00.000Z"),
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  }) as ServerProvider;

const makeServer = (stateRoot: string) => {
  const world = {
    tasks: [] as ScheduledTask[] | "unreadable",
    boardItems: [] as DirectorItem[],
    providers: [] as ServerProvider[],
    agents: [] as WorkspaceAgent[],
    guide: null as OrgModelGuide | null,
    autoPilotAccounts: {} as Record<string, { use: boolean }>,
    deliverOutcome: "sent" as OpsAlert.OpsAlertDelivery,
    sent: [] as OpsAlert.OpsAlertMessage[],
    attempts: [] as OpsAlert.OpsAlertMessage[],
  };

  const layer = DirectorOpsAlert.layer.pipe(
    Layer.provide(
      Layer.mock(OpsAlert.OpsAlert)({
        send: (alert) =>
          Effect.sync(() => {
            world.attempts.push(alert);
            if (world.deliverOutcome !== "sent") return world.deliverOutcome;
            world.sent.push(alert);
            return "sent" as const;
          }),
      }),
    ),
    Layer.provide(
      Layer.mock(ScheduledTaskService)({
        list: () =>
          Effect.suspend(() =>
            world.tasks === "unreadable"
              ? Effect.fail(new ScheduledTaskError({ message: "db down" }))
              : Effect.succeed({ tasks: world.tasks }),
          ),
      }),
    ),
    Layer.provide(
      Layer.mock(DirectorStore.DirectorStore)({
        board: Effect.sync(
          () =>
            ({
              initiatives: [],
              items: world.boardItems,
              lanes: [],
            }) as unknown as DirectorBoard,
        ),
      }),
    ),
    Layer.provide(
      Layer.mock(ProviderRegistry)({
        getProviders: Effect.sync(() => world.providers),
      }),
    ),
    Layer.provide(
      Layer.mock(ServerSettingsService)({
        getSettings: Effect.sync(() => ({
          ...DEFAULT_SERVER_SETTINGS,
          autoPilotAccounts: world.autoPilotAccounts,
        })),
      }),
    ),
    Layer.provide(
      Layer.mock(AgentWorkspace)({
        list: Effect.sync(() => world.agents),
      }),
    ),
    Layer.provide(
      Layer.succeed(ModelGuide.ModelGuide, {
        current: Effect.sync(() => world.guide),
        set: (guide) =>
          Effect.sync(() => {
            world.guide = guide;
          }),
      }),
    ),
    Layer.provide(ServerConfig.layerTest(stateRoot, stateRoot)),
    Layer.provide(NodeServices.layer),
  );

  return {
    world,
    layer,
    check: Effect.flatMap(DirectorOpsAlert.DirectorOpsAlert, (s) => s.check).pipe(
      Effect.provide(layer),
    ),
  };
};

describe("DirectorOpsAlert", () => {
  it.effect(
    "sends one normal-severity alert with counts only (no titles) for a 2h+ capacity park across many polls and clears after two empty polls",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        yield* TestClock.setTime(START);

        const server = makeServer(root);
        server.world.tasks = [
          makeTask("task-parked", {
            title: "Auditor Wake",
            lastRunStatus: "waiting",
            execution: {
              reason: "Waiting for a verified department subscription with available capacity.",
              failureClass: "validation_error",
              nextEligibleAt: IsoDateTime.make("2026-12-21T19:00:00.000Z"),
              quotaProviderId: null,
            } as ScheduledTask["execution"],
          }),
        ];

        // Initial poll starts the 2h timer — no alert yet.
        yield* server.check;
        assert.equal(server.world.sent.length, 0);

        // Multiple polls under 2h (including at 1h 55m) — still no alert.
        yield* TestClock.adjust(60 * MINUTE);
        yield* server.check;
        yield* TestClock.adjust(55 * MINUTE);
        yield* server.check;
        assert.equal(server.world.sent.length, 0);

        // Crossing 2 hours -> exactly ONE normal-severity alert with counts only (never titles).
        yield* TestClock.adjust(5 * MINUTE);
        yield* server.check;
        assert.equal(server.world.sent.length, 1);
        assert.equal(server.world.sent[0]?.severity, "normal");
        assert.include(server.world.sent[0]?.title ?? "", "2 hours");
        assert.include(server.world.sent[0]?.body ?? "", "1 schedule");
        assert.notInclude(server.world.sent[0]?.body ?? "", "Auditor Wake");
        assert.notInclude(server.world.sent[0]?.title ?? "", "Auditor Wake");
        assert.include(server.world.sent[0]?.body ?? "", "EST");

        // Many more polls while still parked -> NEVER re-alerts.
        for (let i = 0; i < 6; i++) {
          yield* TestClock.adjust(15 * MINUTE);
          yield* server.check;
        }
        assert.equal(server.world.sent.length, 1);

        // Even after a server restart over the same state directory -> still does NOT re-alert.
        const restarted = makeServer(root);
        restarted.world.tasks = server.world.tasks;
        yield* restarted.check;
        assert.equal(restarted.world.sent.length, 0);

        // Unreadable task store must NOT spuriously clear the active park alert.
        restarted.world.tasks = "unreadable";
        yield* restarted.check;
        assert.equal(restarted.world.sent.length, 0);

        // Once capacity clears -> requires TWO consecutive empty polls before sending ONE clear alert.
        restarted.world.tasks = [makeTask("task-parked", { lastRunStatus: "running" })];
        yield* restarted.check;
        assert.equal(restarted.world.sent.length, 0);

        yield* TestClock.adjust(5 * MINUTE);
        yield* restarted.check;
        assert.equal(restarted.world.sent.length, 1);
        assert.equal(restarted.world.sent[0]?.severity, "normal");
        assert.include(restarted.world.sent[0]?.title ?? "", "Cleared");

        yield* TestClock.adjust(10 * MINUTE);
        yield* restarted.check;
        yield* TestClock.adjust(10 * MINUTE);
        yield* restarted.check;
        assert.equal(restarted.world.sent.length, 1);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "alerts again when a new item key passes 2h while an older alerted item remains parked, survives restart, and never repeats for the same key",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        yield* TestClock.setTime(START);

        const itemA = makeBoardItem("item-a", {
          holdReason: "provider_limit",
          nextAttemptAt: isoAt(START + 12 * HOUR),
        });
        const itemB = makeBoardItem("item-b", {
          holdReason: "provider_limit",
          nextAttemptAt: isoAt(START + 12 * HOUR),
        });
        const itemC = makeBoardItem("item-c", {
          holdReason: "provider_limit",
          nextAttemptAt: isoAt(START + 12 * HOUR),
        });

        const server = makeServer(root);
        // Item A parks at t=0.
        server.world.boardItems = [itemA];
        yield* server.check;

        // Item B parks at t=1h30m.
        yield* TestClock.adjust(90 * MINUTE);
        server.world.boardItems = [itemA, itemB];
        yield* server.check;
        assert.equal(server.world.sent.length, 0);

        // At t=2h00m: Item A passes 2h (Item B only at 30m) -> alerts ONCE for Item A.
        yield* TestClock.adjust(30 * MINUTE);
        yield* server.check;
        assert.equal(server.world.sent.length, 1);
        assert.include(server.world.sent[0]?.body ?? "", "2 board items");

        // At t=3h25m (Item B at 1h55m) -> still no repeat for Item A.
        yield* TestClock.adjust(85 * MINUTE);
        yield* server.check;
        assert.equal(server.world.sent.length, 1);

        // At t=3h30m (Item B hits 2h while Item A is STILL parked) -> alerts again for NEW key Item B!
        yield* TestClock.adjust(5 * MINUTE);
        yield* server.check;
        assert.equal(server.world.sent.length, 2);

        // Further polls with A and B -> NEVER repeats for either key.
        yield* TestClock.adjust(15 * MINUTE);
        yield* server.check;
        assert.equal(server.world.sent.length, 2);

        // Restart preserves alerted keys: A and B do NOT repeat, while a new Item C crossing 2h DOES alert.
        const restarted = makeServer(root);
        restarted.world.boardItems = [itemA, itemB, itemC];
        yield* restarted.check;
        assert.equal(restarted.world.sent.length, 0);

        yield* TestClock.adjust(2 * HOUR);
        yield* restarted.check;
        assert.equal(restarted.world.sent.length, 1);
        assert.include(restarted.world.sent[0]?.body ?? "", "3 board items");

        // Restart again -> none of A, B, C repeats.
        const restartedAgain = makeServer(root);
        restartedAgain.world.boardItems = [itemA, itemB, itemC];
        yield* restartedAgain.check;
        assert.equal(restartedAgain.world.sent.length, 0);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps a parked item's first-seen time across a single missing poll and clears it after two consecutive missing polls",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        yield* TestClock.setTime(START);

        const itemA = makeBoardItem("item-a", {
          holdReason: "provider_limit",
          nextAttemptAt: isoAt(START + 6 * HOUR),
        });
        const itemB = makeBoardItem("item-b", {
          holdReason: "provider_limit",
          nextAttemptAt: isoAt(START + 6 * HOUR),
        });

        const server = makeServer(root);
        // Item A and B park at t=0.
        server.world.boardItems = [itemA, itemB];
        yield* server.check;

        // At t=1h50m, Item A disappears for ONE poll while Item B stays parked.
        yield* TestClock.adjust(110 * MINUTE);
        server.world.boardItems = [itemB];
        yield* server.check;
        assert.equal(server.world.sent.length, 0);

        // At t=2h00m, Item A reappears -> kept its t=0 first-seen time, so it crosses 2h now!
        yield* TestClock.adjust(10 * MINUTE);
        server.world.boardItems = [itemA];
        yield* server.check;
        assert.equal(server.world.sent.length, 1);

        // Now Item B disappears for TWO consecutive polls (poll 1 at t=2h00m above + poll 2 at t=2h05m).
        yield* TestClock.adjust(5 * MINUTE);
        server.world.boardItems = [itemA];
        yield* server.check;
        assert.equal(server.world.sent.length, 1);

        // Item B reappears at t=2h10m -> its old t=0 timestamp was cleared, so it does NOT alert immediately.
        yield* TestClock.adjust(5 * MINUTE);
        server.world.boardItems = [itemA, itemB];
        yield* server.check;
        assert.equal(server.world.sent.length, 1);

        // At t=4h05m (1h55m for fresh Item B) -> still no alert.
        yield* TestClock.adjust(115 * MINUTE);
        yield* server.check;
        assert.equal(server.world.sent.length, 1);

        // At t=4h10m (2h00m for fresh Item B) -> alerts for Item B.
        yield* TestClock.adjust(5 * MINUTE);
        yield* server.check;
        assert.equal(server.world.sent.length, 2);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "does not alert or clear when a capacity park resolves before 2 hours, and tracks board waits without leaking titles",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        yield* TestClock.setTime(START);

        const server = makeServer(root);
        server.world.boardItems = [
          makeBoardItem("item-1", {
            title: "Ship fix",
            holdReason: "provider_limit",
            nextAttemptAt: isoAt(START + 4 * HOUR),
          }),
        ];

        yield* server.check;
        yield* TestClock.adjust(90 * MINUTE);
        yield* server.check;
        assert.equal(server.world.sent.length, 0);

        // Clears at 1h 30m -> zero alerts and zero clears.
        server.world.boardItems = [];
        yield* server.check;
        yield* server.check;
        assert.equal(server.world.sent.length, 0);

        // Re-parked later -> timer starts fresh; crosses 2h -> 1 alert with counts only.
        server.world.boardItems = [
          makeBoardItem("item-2", {
            title: "Deploy check",
            holdReason: "provider_limit",
            nextAttemptAt: isoAt(START + 8 * HOUR),
          }),
        ];
        yield* server.check;
        yield* TestClock.adjust(119 * MINUTE);
        yield* server.check;
        assert.equal(server.world.sent.length, 0);

        yield* TestClock.adjust(1 * MINUTE);
        yield* server.check;
        assert.equal(server.world.sent.length, 1);
        assert.include(server.world.sent[0]?.body ?? "", "1 board item");
        assert.notInclude(server.world.sent[0]?.body ?? "", "Deploy check");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "omits titles/client names from alert bodies and skips private Finance & Admin lanes and tasks",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        yield* TestClock.setTime(START);

        const server = makeServer(root);
        server.world.boardItems = [
          makeBoardItem("priv-1", {
            title: "Acme Client Payroll",
            laneAgentId: "org:finance-admin",
            holdReason: "provider_limit",
            nextAttemptAt: isoAt(START + 6 * HOUR),
          }),
          makeBoardItem("priv-2", {
            title: "Confidential Tax Filing",
            laneAgentId: "org:engineering",
            requestedByAgentId: "org:finance-admin",
            holdReason: "provider_limit",
            nextAttemptAt: isoAt(START + 6 * HOUR),
          }),
        ];
        server.world.tasks = [
          makeTask("agent-goal:org:finance-admin", {
            title: "Finance Payroll Sync",
            lastRunStatus: "waiting",
            execution: {
              reason: "Waiting for a verified department subscription with available capacity.",
              failureClass: "validation_error",
              nextEligibleAt: null,
              quotaProviderId: null,
            } as ScheduledTask["execution"],
          }),
          makeTask("task-finance-local", {
            title: "Local Books Check",
            lastRunStatus: "waiting",
            execution: {
              reason: "Finance requires an available, verified local model.",
              failureClass: "validation_error",
              nextEligibleAt: null,
              quotaProviderId: null,
            } as ScheduledTask["execution"],
          }),
        ];

        yield* server.check;
        yield* TestClock.adjust(3 * HOUR);
        yield* server.check;
        assert.equal(server.world.sent.length, 0);

        // Now add one non-private schedule + one non-private board item with sensitive names in titles.
        server.world.tasks = [
          ...server.world.tasks,
          makeTask("task-public", {
            title: "Client Acme Secret Sync",
            lastRunStatus: "waiting",
            execution: {
              reason: "Waiting for a verified department subscription with available capacity.",
              failureClass: "validation_error",
              nextEligibleAt: null,
              quotaProviderId: null,
            } as ScheduledTask["execution"],
          }),
        ];
        server.world.boardItems = [
          ...server.world.boardItems,
          makeBoardItem("pub-1", {
            title: "Deploy Secret Client Widget",
            laneAgentId: "org:engineering",
            holdReason: "provider_limit",
            nextAttemptAt: isoAt(START + 8 * HOUR),
          }),
        ];

        yield* server.check;
        yield* TestClock.adjust(2 * HOUR);
        yield* server.check;
        assert.equal(server.world.sent.length, 1);
        const body = server.world.sent[0]?.body ?? "";
        assert.include(body, "1 schedule");
        assert.include(body, "1 board item");
        assert.notInclude(body, "Acme");
        assert.notInclude(body, "Secret");
        assert.notInclude(body, "Payroll");
        assert.notInclude(body, "Widget");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "tracks capacity park first-seen per item id, keeps items at retry boundary parked, and clears only after two empty polls",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        yield* TestClock.setTime(START);

        const server = makeServer(root);
        // Item A parks at t=0.
        server.world.boardItems = [
          makeBoardItem("item-a", {
            holdReason: "provider_limit",
            nextAttemptAt: isoAt(START + 4 * HOUR),
          }),
        ];
        yield* server.check;

        // At t=1h50m, item A resolves and item B parks instead.
        yield* TestClock.adjust(110 * MINUTE);
        server.world.boardItems = [
          makeBoardItem("item-b", {
            holdReason: "provider_limit",
            nextAttemptAt: isoAt(START + 110 * MINUTE), // exactly at retry boundary (next === now)!
          }),
        ];
        yield* server.check;

        // At t=2h05m (only 15m for item B): MUST NOT alert even though something was parked continuously since t=0.
        yield* TestClock.adjust(15 * MINUTE);
        yield* server.check;
        assert.equal(server.world.sent.length, 0);

        // At t=3h50m (2h00m for item B, even though nextAttemptAt <= now): MUST alert!
        yield* TestClock.adjust(105 * MINUTE);
        yield* server.check;
        assert.equal(server.world.sent.length, 1);

        // One empty poll -> MUST NOT clear yet.
        server.world.boardItems = [];
        yield* TestClock.adjust(5 * MINUTE);
        yield* server.check;
        assert.equal(server.world.sent.length, 1);

        // Item reappears -> still active, resets empty poll streak, NO duplicate alert.
        server.world.boardItems = [
          makeBoardItem("item-b", {
            holdReason: "provider_limit",
            nextAttemptAt: isoAt(START + 4 * HOUR),
          }),
        ];
        yield* TestClock.adjust(5 * MINUTE);
        yield* server.check;
        assert.equal(server.world.sent.length, 1);

        // Two consecutive empty polls -> clears ONCE.
        server.world.boardItems = [];
        yield* TestClock.adjust(5 * MINUTE);
        yield* server.check;
        assert.equal(server.world.sent.length, 1);

        yield* TestClock.adjust(5 * MINUTE);
        yield* server.check;
        assert.equal(server.world.sent.length, 2);
        assert.include(server.world.sent[1]?.title ?? "", "Cleared");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "alerts on usage-reading capacity waits and ignores non-provider_limit long board backoffs",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        yield* TestClock.setTime(START);

        const server = makeServer(root);
        // Non-provider_limit board item with long backoff -> MUST NOT count as capacity parked.
        server.world.boardItems = [
          makeBoardItem("non-limit-backoff", {
            holdReason: null,
            nextAttemptAt: isoAt(START + 6 * HOUR),
          }),
        ];
        yield* server.check;
        yield* TestClock.adjust(3 * HOUR);
        yield* server.check;
        assert.equal(server.world.sent.length, 0);

        // Usage-reading capacity wait on a scheduled task -> MUST alert after 2 hours.
        server.world.tasks = [
          makeTask("task-usage-reading", {
            lastRunStatus: "waiting",
            execution: {
              reason: "Waiting for a usage reading from Claude 2.",
              failureClass: "validation_error",
              nextEligibleAt: null,
              quotaProviderId: null,
            } as ScheduledTask["execution"],
          }),
        ];
        yield* server.check;
        yield* TestClock.adjust(2 * HOUR);
        yield* server.check;
        assert.equal(server.world.sent.length, 1);
        assert.include(server.world.sent[0]?.body ?? "", "1 schedule");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "applies state clear anyway when sending a capacity or sign-in clear is given up on",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        yield* TestClock.setTime(START);

        const server = makeServer(root);
        server.world.autoPilotAccounts = { antigravity_alpha: { use: true } };
        server.world.boardItems = [
          makeBoardItem("item-1", {
            holdReason: "provider_limit",
            nextAttemptAt: isoAt(START + 6 * HOUR),
          }),
        ];
        server.world.providers = [
          makeProvider("antigravity_alpha", "antigravity", {
            displayName: "Neon Alpha",
            auth: { status: "unauthenticated" },
          }),
        ];

        // Poll 1 & Poll 2 (after 2h): both capacity park and sign-in alert send.
        yield* server.check;
        yield* TestClock.adjust(2 * HOUR);
        yield* server.check;
        assert.equal(server.world.sent.length, 2);

        // Both recover; first attempt at clear returns "retry" -> state stays alerted.
        server.world.boardItems = [];
        server.world.providers = [
          makeProvider("antigravity_alpha", "antigravity", {
            displayName: "Neon Alpha",
            auth: { status: "authenticated" },
          }),
        ];
        server.world.deliverOutcome = "retry";
        yield* TestClock.adjust(5 * MINUTE);
        yield* server.check;
        yield* TestClock.adjust(5 * MINUTE);
        yield* server.check;
        assert.equal(server.world.sent.length, 2);

        // Next clear attempt gives up ("given_up") -> state MUST clear anyway.
        server.world.deliverOutcome = "given_up";
        yield* TestClock.adjust(30 * MINUTE);
        yield* server.check;
        assert.equal(server.world.sent.length, 2);

        // Delivery recovers: future incidents MUST alert cleanly because old state was cleared!
        server.world.deliverOutcome = "sent";
        server.world.boardItems = [
          makeBoardItem("item-1", {
            holdReason: "provider_limit",
            nextAttemptAt: isoAt(START + 12 * HOUR),
          }),
        ];
        server.world.providers = [
          makeProvider("antigravity_alpha", "antigravity", {
            displayName: "Neon Alpha",
            auth: { status: "unauthenticated" },
          }),
        ];
        yield* TestClock.adjust(5 * MINUTE);
        yield* server.check;
        yield* TestClock.adjust(2 * HOUR);
        yield* server.check;
        assert.equal(server.world.sent.length, 4);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "sign-in requires explicit use or agent/schedule/guide reference, requires two consecutive polls for alert and clear, and never includes account email",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        yield* TestClock.setTime(START);

        const server = makeServer(root);
        // Unreferenced account with NO autoPilotAccounts entry -> MUST NOT alert.
        server.world.providers = [
          makeProvider("orphan_acct", "codex", {
            displayName: "Orphan Account",
            auth: { status: "unauthenticated", email: "orphan@example.com" },
          }),
          // Referenced only by ModelGuide -> MUST be monitored.
          makeProvider("guide_acct", "antigravity", {
            displayName: "Guide Account",
            auth: { status: "unauthenticated", email: "guide@example.com" },
          }),
          // Referenced only by an enabled schedule -> MUST be monitored.
          makeProvider("sched_acct", "codex", {
            displayName: "Schedule Account",
            auth: { status: "unauthenticated", email: "sched@example.com" },
          }),
          // Referenced only by an active agent -> MUST be monitored.
          makeProvider("agent_acct", "claudeAgent", {
            displayName: "Agent Account",
            auth: { status: "unauthenticated", email: "agent@example.com" },
          }),
          // Referenced only by a disabled schedule and archived agent -> MUST NOT alert.
          makeProvider("inactive_acct", "codex", {
            displayName: "Inactive Account",
            auth: { status: "unauthenticated", email: "inactive@example.com" },
          }),
        ];
        server.world.tasks = [
          makeTask("sched-ref", {
            enabled: true,
            modelSelection: {
              instanceId: ProviderInstanceId.make("sched_acct"),
              model: "gpt-6.3-astra",
            },
          }),
          makeTask("sched-disabled", {
            enabled: false,
            modelSelection: {
              instanceId: ProviderInstanceId.make("inactive_acct"),
              model: "gpt-6.3-astra",
            },
          }),
        ];
        server.world.agents = [
          {
            profile: {
              id: "org:engineering",
              modelSelection: {
                instanceId: ProviderInstanceId.make("agent_acct"),
                model: "claude-opus-5-5",
              },
            },
          } as unknown as WorkspaceAgent,
          {
            archivedAt: IsoDateTime.make("2026-12-20T00:00:00.000Z"),
            profile: {
              id: "org:archived",
              modelSelection: {
                instanceId: ProviderInstanceId.make("inactive_acct"),
                model: "gpt-6.3-astra",
              },
            },
          } as unknown as WorkspaceAgent,
        ];
        server.world.guide = {
          version: 1,
          accounts: {
            orphan_acct: { name: "Orphan Account" },
            guide_acct: { name: "Guide Account" },
          },
          models: {},
          auditorStandIn: { instanceId: "guide_acct", model: "gemini-4-neon" },
          jobs: {
            planning: { instanceId: "sched_acct", model: "gpt-6.3-astra", why: "p" },
            build: { instanceId: "sched_acct", model: "gpt-6.3-astra", why: "b" },
            review: { instanceId: "sched_acct", model: "gpt-6.3-astra", why: "r" },
            copy: { instanceId: "sched_acct", model: "gpt-6.3-astra", why: "c" },
            research: { instanceId: "sched_acct", model: "gpt-6.3-astra", why: "rs" },
            sweep: { instanceId: "sched_acct", model: "gpt-6.3-astra", why: "s" },
          },
        };

        // Poll 1: first unauthenticated poll -> NO alert yet (requires 2 consecutive polls).
        yield* server.check;
        assert.equal(server.world.sent.length, 0);

        // Poll 2: confirmed -> alerts ONLY for guide_acct, sched_acct, agent_acct (never orphan_acct or inactive_acct).
        yield* TestClock.adjust(5 * MINUTE);
        yield* server.check;
        assert.equal(server.world.sent.length, 3);
        const titles = server.world.sent.map((m) => m.title).sort();
        assert.deepEqual(titles, [
          "Account sign-in failed: Agent Account",
          "Account sign-in failed: Guide Account",
          "Account sign-in failed: Schedule Account",
        ]);
        for (const msg of server.world.sent) {
          assert.notInclude(msg.title, "@example.com");
          assert.notInclude(msg.body, "@example.com");
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "sign-in clears only after two consecutive healthy in-use polls; single-poll blips never alert or clear; restart neither clears nor repeats",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        yield* TestClock.setTime(START);

        const server = makeServer(root);
        server.world.autoPilotAccounts = { antigravity_alpha: { use: true } };

        // 1-poll unauthenticated blip followed by healthy -> ZERO alerts.
        server.world.providers = [
          makeProvider("antigravity_alpha", "antigravity", {
            displayName: "Neon Alpha",
            auth: { status: "unauthenticated", email: "alpha@example.com" },
          }),
        ];
        yield* server.check;
        assert.equal(server.world.sent.length, 0);

        server.world.providers = [
          makeProvider("antigravity_alpha", "antigravity", {
            displayName: "Neon Alpha",
            auth: { status: "authenticated", email: "alpha@example.com" },
          }),
        ];
        yield* TestClock.adjust(5 * MINUTE);
        yield* server.check;
        assert.equal(server.world.sent.length, 0);

        // Two consecutive unauthenticated polls -> ONE alert (no email).
        server.world.providers = [
          makeProvider("antigravity_alpha", "antigravity", {
            displayName: "Neon Alpha",
            auth: { status: "unauthenticated", email: "alpha@example.com" },
          }),
        ];
        yield* TestClock.adjust(5 * MINUTE);
        yield* server.check;
        assert.equal(server.world.sent.length, 0);

        yield* TestClock.adjust(5 * MINUTE);
        yield* server.check;
        assert.equal(server.world.sent.length, 1);
        assert.include(server.world.sent[0]?.title ?? "", "sign-in failed");
        assert.notInclude(server.world.sent[0]?.title ?? "", "alpha@example.com");
        assert.notInclude(server.world.sent[0]?.body ?? "", "alpha@example.com");

        // 1 healthy poll followed by unknown -> resets healthy streak (NO clear).
        server.world.providers = [
          makeProvider("antigravity_alpha", "antigravity", {
            displayName: "Neon Alpha",
            auth: { status: "authenticated", email: "alpha@example.com" },
          }),
        ];
        yield* server.check;
        assert.equal(server.world.sent.length, 1);

        server.world.providers = [
          makeProvider("antigravity_alpha", "antigravity", {
            displayName: "Neon Alpha",
            auth: { status: "unknown" },
          }),
        ];
        yield* server.check;
        assert.equal(server.world.sent.length, 1);

        // Account disabled -> keep entry quietly (NO clear, NO repeat).
        server.world.providers = [
          makeProvider("antigravity_alpha", "antigravity", {
            displayName: "Neon Alpha",
            enabled: false,
            auth: { status: "authenticated" },
          }),
        ];
        yield* server.check;
        assert.equal(server.world.sent.length, 1);

        // Account removed from providers list -> keep entry quietly (NO clear, NO repeat).
        server.world.providers = [];
        yield* server.check;
        assert.equal(server.world.sent.length, 1);

        // Account turned off in autoPilotAccounts -> keep entry quietly.
        server.world.providers = [
          makeProvider("antigravity_alpha", "antigravity", {
            displayName: "Neon Alpha",
            auth: { status: "authenticated" },
          }),
        ];
        server.world.autoPilotAccounts = { antigravity_alpha: { use: false } };
        yield* server.check;
        assert.equal(server.world.sent.length, 1);

        // Restart while unknown -> neither clears nor repeats.
        const restarted = makeServer(root);
        restarted.world.autoPilotAccounts = { antigravity_alpha: { use: true } };
        restarted.world.providers = [
          makeProvider("antigravity_alpha", "antigravity", {
            displayName: "Neon Alpha",
            auth: { status: "unknown" },
          }),
        ];
        yield* restarted.check;
        assert.equal(restarted.world.sent.length, 0);

        // Restart while still unauthenticated -> neither clears nor repeats.
        restarted.world.providers = [
          makeProvider("antigravity_alpha", "antigravity", {
            displayName: "Neon Alpha",
            auth: { status: "unauthenticated" },
          }),
        ];
        yield* restarted.check;
        assert.equal(restarted.world.sent.length, 0);

        // Present, enabled, in use, authenticated outside expiry window -> requires TWO consecutive polls to clear ONCE.
        restarted.world.providers = [
          makeProvider("antigravity_alpha", "antigravity", {
            displayName: "Neon Alpha",
            auth: { status: "authenticated", email: "alpha@example.com" },
          }),
        ];
        yield* restarted.check;
        assert.equal(restarted.world.sent.length, 0);

        yield* TestClock.adjust(5 * MINUTE);
        yield* restarted.check;
        assert.equal(restarted.world.sent.length, 1);
        assert.include(restarted.world.sent[0]?.title ?? "", "Cleared");
        assert.notInclude(restarted.world.sent[0]?.title ?? "", "alpha@example.com");
        assert.notInclude(restarted.world.sent[0]?.body ?? "", "alpha@example.com");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "alerts once on expiring refresh sign-in, ignores session access tokens, alerts on confirmed failed sign-in, omits email, and starts every body with fixed text",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        yield* TestClock.setTime(START);

        const server = makeServer(root);
        server.world.providers = [
          // Codex managed account: readable refresh sign-in expiry (10 days away -> healthy).
          makeProvider("codex", "codex", {
            displayName: "Codex Primary",
            auth: { status: "authenticated", email: "ops@example.com" },
            authExpiry: {
              kind: "refresh",
              expiresAt: isoAt(START + 10 * DAY),
              daysRemaining: 10,
            },
          }),
          // Antigravity: only exposes short-lived auto-refreshing session token (30m) -> MUST NOT false-alert.
          makeProvider("antigravity_alpha", "antigravity", {
            displayName: "Neon Alpha",
            auth: { status: "authenticated" },
            authExpiry: {
              kind: "session",
              expiresAt: isoAt(START + 30 * MINUTE),
              daysRemaining: 0.02,
            },
          }),
          // Unused disabled account: unauthenticated, turned off in autoPilotAccounts -> MUST NOT alert.
          makeProvider("claude_unused", "claudeAgent", {
            displayName: "Unused Claude",
            auth: { status: "unauthenticated" },
          }),
        ];
        server.world.autoPilotAccounts = {
          codex: { use: true },
          antigravity_alpha: { use: true },
          claude_unused: { use: false },
        };

        yield* server.check;
        assert.equal(server.world.sent.length, 0);

        // Codex enters 5-day expiry window -> ONE alert after 2 consecutive polls, no email, fixed prefix.
        server.world.providers = [
          makeProvider("codex", "codex", {
            displayName: "Codex Primary",
            auth: { status: "authenticated", email: "ops@example.com" },
            authExpiry: {
              kind: "refresh",
              expiresAt: isoAt(START + 3 * DAY),
              daysRemaining: 3,
            },
          }),
          server.world.providers[1]!,
          server.world.providers[2]!,
        ];
        yield* server.check;
        assert.equal(server.world.sent.length, 0);
        yield* TestClock.adjust(10 * MINUTE);
        yield* server.check;
        assert.equal(server.world.sent.length, 1);
        assert.equal(server.world.sent[0]?.severity, "normal");
        assert.include(server.world.sent[0]?.title ?? "", "expiring soon");
        assert.include(server.world.sent[0]?.body ?? "", "EST");
        assert.notInclude(server.world.sent[0]?.title ?? "", "ops@example.com");
        assert.notInclude(server.world.sent[0]?.body ?? "", "ops@example.com");
        assert.isFalse((server.world.sent[0]?.body ?? "").startsWith("Codex Primary"));

        // Neon Alpha (no readable sign-in expiry) fails sign-in -> ONE alert after 2 consecutive polls.
        server.world.providers = [
          server.world.providers[0]!,
          makeProvider("antigravity_alpha", "antigravity", {
            displayName: "Neon Alpha",
            auth: { status: "unauthenticated", email: "neon@example.com" },
          }),
          server.world.providers[2]!,
        ];
        yield* server.check;
        assert.equal(server.world.sent.length, 1);
        yield* TestClock.adjust(10 * MINUTE);
        yield* server.check;
        assert.equal(server.world.sent.length, 2);
        assert.equal(server.world.sent[1]?.severity, "normal");
        assert.include(server.world.sent[1]?.title ?? "", "sign-in failed");
        assert.include(server.world.sent[1]?.title ?? "", "Neon Alpha");
        assert.notInclude(server.world.sent[1]?.title ?? "", "neon@example.com");
        assert.notInclude(server.world.sent[1]?.body ?? "", "neon@example.com");
        assert.isFalse((server.world.sent[1]?.body ?? "").startsWith("Neon Alpha"));

        // Both recover -> ONE clear alert each after 2 consecutive healthy polls, no email, fixed prefix.
        server.world.providers = [
          makeProvider("codex", "codex", {
            displayName: "Codex Primary",
            auth: { status: "authenticated", email: "ops@example.com" },
            authExpiry: {
              kind: "refresh",
              expiresAt: isoAt(START + 25 * DAY),
              daysRemaining: 25,
            },
          }),
          makeProvider("antigravity_alpha", "antigravity", {
            displayName: "Neon Alpha",
            auth: { status: "authenticated", email: "neon@example.com" },
          }),
          server.world.providers[2]!,
        ];
        yield* server.check;
        assert.equal(server.world.sent.length, 2);
        yield* TestClock.adjust(10 * MINUTE);
        yield* server.check;
        assert.equal(server.world.sent.length, 4);
        assert.include(server.world.sent[2]?.title ?? "", "Cleared");
        assert.include(server.world.sent[3]?.title ?? "", "Cleared");
        assert.notInclude(server.world.sent[2]?.title ?? "", "ops@example.com");
        assert.notInclude(server.world.sent[2]?.body ?? "", "ops@example.com");
        assert.notInclude(server.world.sent[3]?.title ?? "", "neon@example.com");
        assert.notInclude(server.world.sent[3]?.body ?? "", "neon@example.com");
        assert.isFalse((server.world.sent[2]?.body ?? "").startsWith("Codex Primary"));
        assert.isFalse((server.world.sent[3]?.body ?? "").startsWith("Neon Alpha"));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("retries a failed state file write on the next poll", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* TestClock.setTime(START);

      const statePath = path.join(root, "userdata", "director-ops-alerts.json");
      // Block the first state write by placing a directory at the target file path.
      yield* fs.makeDirectory(statePath, { recursive: true });

      const server = makeServer(root);
      server.world.autoPilotAccounts = { antigravity_alpha: { use: true } };
      server.world.providers = [
        makeProvider("antigravity_alpha", "antigravity", {
          displayName: "Neon Alpha",
          auth: { status: "unauthenticated" },
        }),
      ];

      // Build ONE live DirectorOpsAlert service instance (matching production runtime).
      const liveContext = yield* Layer.build(server.layer);
      const liveService = Context.get(liveContext, DirectorOpsAlert.DirectorOpsAlert);

      // Poll 1 records pending streak; Poll 2 sends alert, updates in-memory state, fails writing to disk.
      yield* liveService.check;
      yield* TestClock.adjust(5 * MINUTE);
      yield* liveService.check;
      assert.equal(server.world.sent.length, 1);

      // Remove the blocking directory so Poll 3 retries the pending write even though no state changed.
      yield* fs.remove(statePath, { recursive: true });
      yield* TestClock.adjust(5 * MINUTE);
      yield* liveService.check;
      assert.equal(server.world.sent.length, 1);

      // State file MUST now exist on disk so a restart sees the persisted alert and does not repeat.
      const exists = yield* fs.exists(statePath);
      assert.isTrue(exists);
      const restarted = makeServer(root);
      restarted.world.autoPilotAccounts = { antigravity_alpha: { use: true } };
      restarted.world.providers = server.world.providers;
      yield* restarted.check;
      assert.equal(restarted.world.sent.length, 0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "OpsAlert.layer uses ~40s timeout and applies the same backoff + single retry + given_up to timeouts, non-zero exits, and failed starts",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START);
        const calls: Array<{ command: string; args: ReadonlyArray<string>; timeout: unknown }> = [];
        let mode: "ok" | "fail" | "timeout" | "spawn_error" = "ok";
        const prev = process.env.CODEWRENCH_OPS_ALERT_CMD;
        process.env.CODEWRENCH_OPS_ALERT_CMD = "/usr/local/bin/checkpoint-alert";
        try {
          const opsLayer = OpsAlert.layer.pipe(
            Layer.provide(
              Layer.mock(ProcessRunner)({
                run: (input) =>
                  Effect.suspend(() => {
                    calls.push({
                      command: input.command,
                      args: input.args,
                      timeout: input.timeout,
                    });
                    if (mode === "spawn_error") {
                      return Effect.fail(new Error("ENOENT") as never);
                    }
                    return Effect.succeed({
                      stdout: "",
                      stderr: mode === "fail" ? "bridge error" : "",
                      code: (mode === "ok" ? 0 : 1) as never,
                      timedOut: mode === "timeout",
                      stdoutTruncated: false,
                      stderrTruncated: false,
                      stdoutInvalidUtf8: false,
                      stderrInvalidUtf8: false,
                    });
                  }),
              }),
            ),
            Layer.provide(NodeServices.layer),
          );

          yield* Effect.gen(function* () {
            const ops = yield* OpsAlert.OpsAlert;

            // 1. Successful delivery with ~40s timeout and positional normal-severity args.
            const ok = yield* ops.send({
              title: "Work parked for capacity over 2 hours",
              body: "Capacity park alert: 1 schedule parked.",
              severity: "normal",
            });
            assert.equal(ok, "sent");
            assert.equal(calls.length, 1);
            assert.deepEqual(calls[0]?.args, [
              "Work parked for capacity over 2 hours",
              "Capacity park alert: 1 schedule parked.",
              "normal",
            ]);
            assert.equal(calls[0]?.timeout, "40 seconds");

            // 2. Verify identical backoff + 1 retry + given_up across timeout, non-zero exit, and failed start.
            for (const failureMode of ["timeout", "fail", "spawn_error"] as const) {
              mode = failureMode;
              const beforeCalls = calls.length;
              const alert = {
                key: `backoff-${failureMode}`,
                title: `Failure backoff (${failureMode})`,
                body: "Capacity park alert: 1 schedule parked.",
                severity: "normal" as const,
              };

              // Attempt 1 fails -> returns "retry", backs off 30m.
              assert.equal(yield* ops.send(alert), "retry");
              assert.equal(calls.length, beforeCalls + 1);

              // Polls during 30m backoff (5m, 15m, 25m) -> MUST NOT re-invoke command.
              yield* TestClock.adjust(5 * MINUTE);
              assert.equal(yield* ops.send(alert), "retry");
              yield* TestClock.adjust(10 * MINUTE);
              assert.equal(yield* ops.send(alert), "retry");
              yield* TestClock.adjust(10 * MINUTE);
              assert.equal(yield* ops.send(alert), "retry");
              assert.equal(calls.length, beforeCalls + 1);

              // After 30m backoff -> allows ONE retry; second failure returns "given_up".
              yield* TestClock.adjust(5 * MINUTE);
              assert.equal(yield* ops.send(alert), "given_up");
              assert.equal(calls.length, beforeCalls + 2);

              // Polls in the next hours -> remains "given_up" without invoking command.
              yield* TestClock.adjust(60 * MINUTE);
              assert.equal(yield* ops.send(alert), "given_up");
              yield* TestClock.adjust(60 * MINUTE);
              assert.equal(yield* ops.send(alert), "given_up");
              assert.equal(calls.length, beforeCalls + 2);

              // 6h after giving up -> tried again, so an outage never silences the key for good.
              yield* TestClock.adjust(4 * 60 * MINUTE);
              mode = "ok";
              assert.equal(yield* ops.send(alert), "sent");
              assert.equal(calls.length, beforeCalls + 3);
            }
          }).pipe(Effect.provide(opsLayer));
        } finally {
          if (prev === undefined) delete process.env.CODEWRENCH_OPS_ALERT_CMD;
          else process.env.CODEWRENCH_OPS_ALERT_CMD = prev;
        }
      }),
  );
});
