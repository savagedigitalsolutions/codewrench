import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { ServerConfig } from "../config.ts";
import * as DevicePush from "../push/DevicePush.ts";
import * as DirectorHealthPush from "./DirectorHealthPush.ts";
import type { ScoutGoalView, ScoutProviderView, ScoutScheduleView } from "./ScoutSources.ts";
import * as ScoutWorld from "./ScoutWorld.ts";

const NOW = Date.parse("2026-11-17T09:00:00.000Z");
const MINUTE = 60_000;

const goal = (id: string, overrides: Partial<ScoutGoalView> = {}): ScoutGoalView => ({
  id,
  agentId: "agent-1",
  agentName: "Director",
  title: `Goal ${id}`,
  outcome: "x",
  status: "active",
  pausedReason: null,
  lastRunAt: null,
  nextRunAt: null,
  lastCheckIn: null,
  ...overrides,
});

const provider = (instanceId: string, overrides: Partial<ScoutProviderView> = {}) => ({
  instanceId,
  enabled: true,
  status: "ready",
  authStatus: "authenticated",
  message: null,
  ...overrides,
});

const schedule = (id: string, overrides: Partial<ScoutScheduleView> = {}): ScoutScheduleView => ({
  id,
  title: `Schedule ${id}`,
  enabled: false,
  lastRunStatus: "blocked",
  lastRunAt: NOW - 60 * MINUTE,
  lastRunError: "3 runs in a row failed, so this schedule switched itself off.",
  projectId: null,
  threadId: null,
  ...overrides,
});

/** A server over a state folder: building it again over the same folder is a restart. */
const makeServer = (stateRoot: string) => {
  const world = {
    goals: [] as ScoutGoalView[] | "unreadable",
    providers: [] as ScoutProviderView[],
    schedules: [] as ScoutScheduleView[] | "unreadable",
    pushed: [] as DevicePush.SummaryAlert[],
    delivery: "sent" as "sent" | Effect.Effect<DevicePush.SummaryDelivery>,
  };
  const layer = DirectorHealthPush.layer.pipe(
    Layer.provide(
      Layer.mock(ScoutWorld.ScoutWorld)({
        goals: Effect.suspend(() =>
          world.goals === "unreadable"
            ? Effect.fail(new ScoutWorld.ScoutReadError({ reason: "down" }))
            : Effect.succeed(world.goals),
        ),
        providers: Effect.sync(() => world.providers),
        schedules: Effect.suspend(() =>
          world.schedules === "unreadable"
            ? Effect.fail(new ScoutWorld.ScoutReadError({ reason: "down" }))
            : Effect.succeed(world.schedules),
        ),
      }),
    ),
    Layer.provide(
      Layer.mock(DevicePush.DevicePush)({
        sendSummary: (alert) =>
          Effect.suspend(() => {
            if (world.delivery !== "sent") return world.delivery;
            world.pushed.push(alert);
            return Effect.succeed("sent" as const);
          }),
      }),
    ),
    Layer.provide(ServerConfig.layerTest(process.cwd(), stateRoot)),
  );
  const using = <A>(
    use: (alerts: DirectorHealthPush.DirectorHealthPush["Service"]) => Effect.Effect<A>,
  ) => DirectorHealthPush.DirectorHealthPush.pipe(Effect.flatMap(use), Effect.provide(layer));
  return { world, using, check: using((alerts) => alerts.check) };
};

const tempRoot = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix: "director-health-push-test-" });
});

describe("health conditions", () => {
  it("a paused goal, a missed wake and a blocked wake count; the owner's own pause, a slow start and one failed wake do not", () => {
    const conditions = DirectorHealthPush.goalConditions(
      [
        goal("limit", { status: "paused", pausedReason: "unreviewed_limit" }),
        goal("owner", { status: "paused", pausedReason: "owner" }),
        goal("late", { nextRunAt: NOW - 31 * MINUTE }),
        goal("slow", { nextRunAt: NOW - 10 * MINUTE }),
        goal("done", { status: "done", nextRunAt: NOW - 120 * MINUTE }),
        goal("off", { scheduleEnabled: false }),
        goal("failed", { scheduleEnabled: true, lastRunStatus: "failed" }),
        goal("blocked", { scheduleEnabled: true, lastRunStatus: "blocked" }),
        goal("fine", { scheduleEnabled: true, lastRunStatus: "succeeded" }),
        goal("unscheduled", { scheduleEnabled: null, lastRunStatus: null }),
      ],
      NOW,
    );
    assert.deepEqual(
      conditions.map((condition) => [condition.key, condition.title]),
      [
        ["goal-paused:limit", "Goal Paused"],
        ["goal-missed-wake:late", "Goal Missed Its Wake"],
        ["goal-schedule-off:off", "Goal Schedule Is Off"],
        ["goal-wake-failed:blocked", "Goal Wake Failed"],
      ],
    );
    assert.include(conditions[0]!.body, "too many of its check-ins wait for your review");
  });

  it("warns when an active goal is one unanswered check-in short of pausing itself", () => {
    const conditions = DirectorHealthPush.goalConditions(
      [
        goal("far", { pendingReviews: 3 }),
        goal("near", { pendingReviews: 4 }),
        goal("near-off", { pendingReviews: 4, scheduleEnabled: false }),
        goal("paused", { pendingReviews: 4, status: "paused", pausedReason: "owner" }),
        goal("at-limit", { pendingReviews: 5, status: "paused", pausedReason: "unreviewed_limit" }),
      ],
      NOW,
    );
    assert.sameMembers(
      conditions.map((condition) => condition.key),
      [
        "goal-near-limit:near",
        "goal-near-limit:near-off",
        "goal-schedule-off:near-off",
        "goal-paused:at-limit",
      ],
    );
    assert.include(conditions[0]!.body, "4 check-ins waiting for your answer. One more pauses it.");
  });

  it("only a schedule that switched itself off counts, and goal wakes are left to the goal alerts", () => {
    const conditions = DirectorHealthPush.scheduleConditions([
      schedule("scheduled-task:off"),
      schedule("scheduled-task:failed-once", { enabled: true, lastRunStatus: "failed" }),
      schedule("scheduled-task:switched-off-by-hand", { lastRunStatus: "succeeded" }),
      schedule("scheduled-task:waiting", { enabled: true }),
      schedule("agent-goal:org:acme-sales"),
      schedule("scheduled-task:no-reason", { lastRunError: null }),
    ]);
    assert.deepEqual(
      conditions.map((condition) => [condition.key, condition.title, condition.source]),
      [
        ["schedule-off:scheduled-task:off", "Schedule Switched Itself Off", "schedules"],
        ["schedule-off:scheduled-task:no-reason", "Schedule Switched Itself Off", "schedules"],
      ],
    );
    assert.include(conditions[0]!.body, '"Schedule scheduled-task:off" is off.');
    assert.include(conditions[0]!.body, "3 runs in a row failed");
    assert.include(conditions[0]!.body, "Settings > Scheduled Tasks");
    assert.include(conditions[1]!.body, "Its last run did not finish.");
  });

  it("a provider signed out or failing counts, unless it is turned off", () => {
    const conditions = DirectorHealthPush.providerConditions([
      provider("claude", { authStatus: "unauthenticated" }),
      provider("codex", { status: "error", message: "rate limited" }),
      provider("cursor", { enabled: false, authStatus: "unauthenticated" }),
      provider("local"),
    ]);
    assert.deepEqual(
      conditions.map((condition) => [condition.key, condition.title]),
      [
        ["provider:claude:signed-out", "Model Provider Signed Out"],
        ["provider:codex:error", "Model Provider Failing"],
      ],
    );
  });
});

it.layer(NodeServices.layer)("DirectorHealthPush", (it) => {
  describe("check", () => {
    it.effect("warns once for each approach to the review limit", () =>
      Effect.gen(function* () {
        const server = makeServer(yield* tempRoot);
        const near = [goal("a", { pendingReviews: 4 })];
        server.world.goals = near;
        yield* server.check;
        yield* server.check;
        assert.deepEqual(
          server.world.pushed.map((alert) => [alert.title, alert.event]),
          [["Goal Is About to Pause", "director_ask"]],
        );
        server.world.goals = [goal("a", { pendingReviews: 0 })];
        yield* server.check;
        yield* TestClock.adjust(DirectorHealthPush.CLEAR_AFTER_MS);
        yield* server.check;
        server.world.goals = near;
        yield* server.check;
        assert.equal(server.world.pushed.length, 2);
      }),
    );

    it.effect("a paused goal alerts once, not every check, and again after it cleared", () =>
      Effect.gen(function* () {
        const root = yield* tempRoot;
        const server = makeServer(root);
        server.world.goals = [goal("a", { status: "paused", pausedReason: "unreviewed_limit" })];
        server.world.providers = [provider("claude", { authStatus: "unauthenticated" })];
        yield* server.check;
        yield* server.check;
        assert.deepEqual(
          server.world.pushed.map((alert) => alert.title),
          ["Goal Paused", "Model Provider Signed Out"],
        );
        assert.isTrue(server.world.pushed.every((alert) => alert.event === "director_ask"));

        // A restart remembers what it alerted for.
        const after = makeServer(root);
        after.world.goals = server.world.goals;
        after.world.providers = server.world.providers;
        yield* after.check;
        assert.deepEqual(after.world.pushed, []);

        // Cleared for a moment, then paused again: the same trouble, no second alert.
        const paused = after.world.goals;
        after.world.goals = [goal("a")];
        yield* after.check;
        after.world.goals = paused;
        yield* after.check;
        assert.deepEqual(after.world.pushed, []);

        // Clear for over an hour, then paused again: a new alert.
        after.world.goals = [goal("a")];
        yield* after.check;
        yield* TestClock.adjust(DirectorHealthPush.CLEAR_AFTER_MS + MINUTE);
        yield* after.check;
        after.world.goals = paused;
        yield* after.check;
        assert.deepEqual(
          after.world.pushed.map((alert) => alert.title),
          ["Goal Paused"],
        );
      }),
    );

    it.effect(
      "a schedule that switches itself off alerts once; ones already off at the first look do not",
      () =>
        Effect.gen(function* () {
          const root = yield* tempRoot;
          const server = makeServer(root);
          // The schedules cannot be read at first: nothing is learned yet.
          server.world.schedules = "unreadable";
          yield* server.check;
          // The first look that reads them learns the ones already off, silently.
          server.world.schedules = [schedule("scheduled-task:old")];
          yield* server.check;
          assert.deepEqual(server.world.pushed, []);

          // One switches itself off later: one alert.
          server.world.schedules = [schedule("scheduled-task:old"), schedule("scheduled-task:new")];
          yield* server.check;
          yield* server.check;
          assert.deepEqual(
            server.world.pushed.map((alert) => [alert.title, alert.collapseId]),
            [["Schedule Switched Itself Off", "director-health-schedule-off:scheduled-task:new"]],
          );

          // A restart remembers both, and a failed read keeps them.
          const after = makeServer(root);
          after.world.schedules = "unreadable";
          yield* after.check;
          after.world.schedules = server.world.schedules;
          yield* after.check;
          assert.deepEqual(after.world.pushed, []);

          // Switched back on for over an hour, then off again: a new alert.
          after.world.schedules = [
            schedule("scheduled-task:old"),
            schedule("scheduled-task:new", { enabled: true, lastRunStatus: "never" }),
          ];
          yield* after.check;
          yield* TestClock.adjust(DirectorHealthPush.CLEAR_AFTER_MS + MINUTE);
          yield* after.check;
          after.world.schedules = [schedule("scheduled-task:old"), schedule("scheduled-task:new")];
          yield* after.check;
          assert.deepEqual(
            after.world.pushed.map((alert) => alert.title),
            ["Schedule Switched Itself Off"],
          );
        }),
    );

    it.effect("a goals read that fails neither clears nor repeats its alerts", () =>
      Effect.gen(function* () {
        const server = makeServer(yield* tempRoot);
        server.world.goals = [goal("a", { status: "paused", pausedReason: null })];
        yield* server.check;
        server.world.goals = "unreadable";
        yield* server.check;
        server.world.goals = [goal("a", { status: "paused", pausedReason: null })];
        yield* server.check;
        assert.deepEqual(
          server.world.pushed.map((alert) => alert.title),
          ["Goal Paused"],
        );
      }),
    );
  });

  describe("voice", () => {
    const hearing = {
      key: "voice-check",
      source: "voice",
      title: "Calls Are Not Working",
      body: "Listening stopped.",
    } as const;
    const allClear = { title: "Calls Work Again", body: "Everything works." };

    it.effect("trouble alerts once until it is settled, which is told once", () =>
      Effect.gen(function* () {
        const root = yield* tempRoot;
        const server = makeServer(root);
        // Nothing was wrong, so there is nothing to give the all-clear for.
        yield* server.using((alerts) => alerts.settle(hearing.key, allClear));
        yield* server.using((alerts) => alerts.raise(hearing));
        // Neither another look nor a day of other checks ends it, and a restart remembers it.
        yield* server.check;
        yield* TestClock.adjust("1 day");
        yield* server.check;
        const after = makeServer(root);
        yield* after.using((alerts) =>
          alerts
            .raise(hearing)
            .pipe(
              Effect.andThen(alerts.settle(hearing.key, allClear)),
              Effect.andThen(alerts.settle(hearing.key, allClear)),
            ),
        );
        assert.deepEqual(
          [...server.world.pushed, ...after.world.pushed].map((alert) => [
            alert.title,
            alert.collapseId,
          ]),
          [
            ["Calls Are Not Working", "director-health-voice-check"],
            ["Calls Work Again", "director-health-voice-check"],
          ],
        );
        // The next time is a new alert.
        yield* after.using((alerts) => alerts.raise(hearing));
        assert.equal(after.world.pushed.length, 2);
      }),
    );

    it.effect.each([
      ["held", Effect.succeed("held" as const)],
      ["failed", Effect.die("the push service is gone")],
    ] as const)("an alert that was %s has no all-clear, and is told next time", ([, delivery]) =>
      Effect.gen(function* () {
        const server = makeServer(yield* tempRoot);
        yield* server.using((alerts) =>
          Effect.gen(function* () {
            server.world.delivery = delivery;
            yield* Effect.exit(alerts.raise(hearing));
            server.world.delivery = "sent";
            yield* alerts.settle(hearing.key, allClear);
            assert.isEmpty(server.world.pushed);
            yield* alerts.raise(hearing);
          }),
        );
        assert.deepEqual(
          server.world.pushed.map(({ title }) => title),
          ["Calls Are Not Working"],
        );
      }),
    );

    it.effect("a call is not told on top of an outage, and an outage can end quietly", () =>
      Effect.gen(function* () {
        const server = makeServer(yield* tempRoot);
        const call = {
          ...hearing,
          key: "voice-call:one",
          over: true,
          unless: hearing.key,
        } as const;
        yield* server.using((alerts) =>
          alerts
            .raise(hearing)
            .pipe(Effect.andThen(alerts.raise(call)), Effect.andThen(alerts.settle(hearing.key))),
        );
        assert.equal(server.world.pushed.length, 1);
        yield* server.using((alerts) => alerts.raise(call));
        assert.equal(server.world.pushed.length, 2);
      }),
    );

    it.effect("a finished call alerts once, and is forgotten without an all-clear", () =>
      Effect.gen(function* () {
        const root = yield* tempRoot;
        const server = makeServer(root);
        const call = { ...hearing, key: "voice-call:one", over: true } as const;
        yield* server.using((alerts) => Effect.andThen(alerts.raise(call), alerts.raise(call)));
        yield* server.check;
        yield* TestClock.adjust(DirectorHealthPush.CLEAR_AFTER_MS + MINUTE);
        yield* server.check;
        assert.equal(server.world.pushed.length, 1);
        const fileSystem = yield* FileSystem.FileSystem;
        const files = yield* fileSystem.readDirectory(root, { recursive: true });
        const state = files.find((file) => file.endsWith("director-health-push.json"))!;
        assert.notInclude(yield* fileSystem.readFileString(`${root}/${state}`), "voice-call");
      }),
    );
  });

  it("skips signed-out or failing providers marked not in use", () => {
    const conditions = DirectorHealthPush.providerConditions([
      {
        instanceId: "anthropic-api",
        enabled: true,
        status: "warning",
        authStatus: "unauthenticated",
        message: null,
        inUse: false,
      },
      {
        instanceId: "codex",
        enabled: true,
        status: "error",
        authStatus: "unauthenticated",
        message: "signed out",
        inUse: false,
      },
      {
        instanceId: "antigravity_3",
        enabled: true,
        status: "warning",
        authStatus: "unauthenticated",
        message: null,
        inUse: true,
      },
    ]);
    assert.deepEqual(
      conditions.map((c) => c.key),
      ["provider:antigravity_3:signed-out"],
    );
  });
});
