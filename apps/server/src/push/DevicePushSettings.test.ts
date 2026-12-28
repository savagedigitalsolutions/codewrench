import * as NodeCrypto from "node:crypto";

import { assert, it } from "@effect/vitest";
import { DevicePushRegistration, EnvironmentId, ServerSettingsError } from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";

import * as AgentTasks from "../agents/AgentTasks.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DevicePush from "./DevicePush.ts";

const sent = vi.hoisted(() => [] as Array<{ readonly payload: unknown }>);
/** What Apple says to each phone's token. Anything else is taken. */
const refused = vi.hoisted(() => new Map<string, "rejected" | "unreachable">());
vi.mock("./apns.ts", async (original) => ({
  ...(await original<typeof import("./apns.ts")>()),
  sendApnsPush: async (push: { readonly payload: unknown; readonly deviceToken: string }) => {
    sent.push(push);
    const answer = refused.get(push.deviceToken);
    if (answer === "unreachable") throw new Error("No connection.");
    return answer ? { ok: false, status: 500, reason: "InternalServerError" } : { ok: true };
  },
}));

const key = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({
  type: "pkcs8",
  format: "pem",
}) as string;

const phone: DevicePushRegistration = {
  deviceId: "phone",
  label: "Phone",
  platform: "ios",
  bundleId: "app",
  apsEnvironment: "production",
  pushToken: "token",
  preferences: {
    liveActivitiesEnabled: false,
    notificationsEnabled: true,
    notifyOnApproval: true,
    notifyOnInput: true,
    notifyOnCompletion: true,
    notifyOnFailure: true,
  },
};

const layerWith = (config: Record<string, string>) =>
  DevicePush.layer.pipe(
    Layer.provide([
      SqlitePersistenceMemory,
      FileSystem.layerNoop({ readFileString: () => Effect.succeed(key) }),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("environment")),
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({}),
      Layer.mock(ProjectService.ProjectService)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/projects" }),
      Layer.mock(AgentTasks.AgentTasks)({ needsYouCount: Effect.succeed(1) }),
      Layer.mock(ServerSettings.ServerSettingsService)({
        getSettings: Effect.fail(
          new ServerSettingsError({ settingsPath: "settings.json", operation: "read-file" }),
        ),
      }),
      ConfigProvider.layer(ConfigProvider.fromUnknown(config)),
    ]),
  );
const layer = layerWith({
  CODEWRENCH_APNS_TEAM_ID: "TEAM123456",
  CODEWRENCH_APNS_KEY_ID: "KEY1234567",
  CODEWRENCH_APNS_KEY_FILE: "/key.p8",
});

it.effect("settings that cannot be read do not stop an alert", () =>
  Effect.gen(function* () {
    const push = yield* DevicePush.DevicePush;
    yield* push.register(phone);
    const delivery = yield* push.sendSummary({
      title: "Director",
      body: "One item needs you.",
      collapseId: "headline",
      topicId: "topic",
    });
    assert.equal(delivery, "sent");
    assert.lengthOf(sent, 1);
    // The switch counts as off, so a tap does what it always did.
    assert.notNestedProperty(sent[0]!.payload, "body.topicId");
  }).pipe(Effect.provide(layer)),
);

it.effect("says an alert was sent only when Apple took it for a phone", () =>
  Effect.gen(function* () {
    const push = yield* DevicePush.DevicePush;
    yield* push.register(phone);
    yield* push.register({ ...phone, deviceId: "tablet", pushToken: "tablet-token" });
    const send = push.sendSummary({ title: "Reminder", body: "Call Ada.", collapseId: "one" });
    refused.set("token", "rejected").set("tablet-token", "unreachable");
    assert.equal(yield* send, "failed");
    refused.delete("tablet-token");
    assert.equal(yield* send, "sent");
    refused.clear();
  }).pipe(Effect.provide(layer)),
);

it.effect("can send a summary only with a phone that wants alerts", () =>
  Effect.gen(function* () {
    const push = yield* DevicePush.DevicePush;
    assert.isFalse(yield* push.canSendSummary);
    yield* push.register({
      ...phone,
      preferences: { ...phone.preferences, notificationsEnabled: false },
    });
    assert.isFalse(yield* push.canSendSummary);
    yield* push.register(phone);
    assert.isTrue(yield* push.canSendSummary);
    yield* push.unregister({ deviceId: phone.deviceId });
    assert.isFalse(yield* push.canSendSummary);
  }).pipe(Effect.provide(layer)),
);

it.effect("cannot send a summary without an Apple key", () =>
  Effect.gen(function* () {
    const push = yield* DevicePush.DevicePush;
    yield* push.register(phone).pipe(Effect.flip);
    assert.isFalse(yield* push.canSendSummary);
  }).pipe(Effect.provide(layerWith({}))),
);
