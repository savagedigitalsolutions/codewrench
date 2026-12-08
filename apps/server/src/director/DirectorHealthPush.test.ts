import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { ServerConfig } from "../config.ts";
import * as DevicePush from "../push/DevicePush.ts";
import * as DirectorHealthPush from "./DirectorHealthPush.ts";
import type { ScoutGoalView, ScoutProviderView } from "./ScoutSources.ts";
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

/** A server over a state folder: building it again over the same folder is a restart. */
const makeServer = (stateRoot: string) => {
  const world = {
    goals: [] as ScoutGoalView[] | "unreadable",
    providers: [] as ScoutProviderView[],
    pushed: [] as DevicePush.SummaryAlert[],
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
      }),
    ),
    Layer.provide(
      Layer.mock(DevicePush.DevicePush)({
        sendSummary: (alert) => Effect.sync(() => void world.pushed.push(alert)),
      }),
    ),
    Layer.provide(ServerConfig.layerTest(process.cwd(), stateRoot)),
  );
  const check = DirectorHealthPush.DirectorHealthPush.pipe(
    Effect.flatMap((alerts) => alerts.check),
    Effect.provide(layer),
  );
  return { world, check };
};

const tempRoot = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix: "director-health-push-test-" });
});

describe("health conditions", () => {
  it("a paused goal and a missed wake count; the owner's own pause and a slow start do not", () => {
    const conditions = DirectorHealthPush.goalConditions(
      [
        goal("limit", { status: "paused", pausedReason: "unreviewed_limit" }),
        goal("owner", { status: "paused", pausedReason: "owner" }),
        goal("late", { nextRunAt: NOW - 31 * MINUTE }),
        goal("slow", { nextRunAt: NOW - 10 * MINUTE }),
        goal("done", { status: "done", nextRunAt: NOW - 120 * MINUTE }),
        goal("off", { scheduleEnabled: false }),
        goal("failed", { scheduleEnabled: true, lastRunStatus: "failed" }),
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
        ["goal-wake-failed:failed", "Goal Wake Failed"],
      ],
    );
    assert.include(conditions[0]!.body, "too many of its check-ins wait for your review");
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
});
