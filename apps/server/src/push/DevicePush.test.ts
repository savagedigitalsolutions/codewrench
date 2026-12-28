import * as NodeCrypto from "node:crypto";

import { DevicePushRegistration, EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { isDeadApnsToken, makeApnsProviderToken } from "./apns.ts";

import {
  apnsPayloadForState,
  apnsPayloadForSummary,
  notificationAllowed,
  shouldNotifyPhaseChange,
  summaryAllowed,
  summaryTargets,
} from "./DevicePush.ts";

const allOn = {
  liveActivitiesEnabled: false,
  notificationsEnabled: true,
  notifyOnApproval: true,
  notifyOnInput: true,
  notifyOnCompletion: true,
  notifyOnFailure: true,
};

describe("summaryTargets", () => {
  const environmentId = EnvironmentId.make("environment");
  const threadId = ThreadId.make("thread");
  const phone = (preferences: Partial<DevicePushRegistration["preferences"]> = {}) => ({
    deviceId: "phone",
    label: "Phone",
    platform: "ios" as const,
    bundleId: "app",
    apsEnvironment: "production" as const,
    pushToken: "token",
    preferences: {
      ...allOn,
      quietHours: { start: "22:00", end: "07:00", timeZone: "America/New_York" },
      ...preferences,
    },
  });
  const night = Date.parse("2027-03-09T08:00:00Z");
  const day = Date.parse("2027-03-09T15:00:00Z");
  const delivery = (
    phones: ReadonlyArray<DevicePushRegistration>,
    phase: "completed" | "failed" | "waiting_for_approval",
    nowMs: number,
  ) => summaryTargets(phones, { phase, threadId }, environmentId, nowMs).delivery;

  it("holds finished work for quiet hours only", () => {
    expect(delivery([phone()], "completed", night)).toBe("held");
    expect(delivery([phone()], "completed", day)).toBe("sent");
    // Failures and questions come through, as the switch says.
    expect(delivery([phone()], "failed", night)).toBe("sent");
    expect(delivery([phone()], "waiting_for_approval", night)).toBe("sent");
    // One phone that is awake is the one alert.
    const awake = phone({ quietHours: undefined });
    expect(delivery([phone(), awake], "completed", night)).toBe("sent");
  });

  it("does not wait for a phone that has turned this alert off", () => {
    expect(delivery([], "completed", night)).toBe("unwanted");
    expect(delivery([phone({ notifyOnCompletion: false })], "completed", night)).toBe("unwanted");
    expect(delivery([phone({ notifyOnFailure: false })], "failed", day)).toBe("unwanted");
    const muted = phone({ mutedThreads: [{ environmentId, threadId }] });
    expect(delivery([muted], "completed", night)).toBe("unwanted");
  });
});

describe("shouldNotifyPhaseChange", () => {
  it("stays quiet for a thread seen for the first time", () => {
    expect(shouldNotifyPhaseChange(undefined, "completed")).toBe(false);
    expect(shouldNotifyPhaseChange(undefined, "waiting_for_approval")).toBe(false);
  });

  it("notifies when a running thread finishes, fails or needs the user", () => {
    expect(shouldNotifyPhaseChange("running", "completed")).toBe(true);
    expect(shouldNotifyPhaseChange("running", "failed")).toBe(true);
    expect(shouldNotifyPhaseChange("running", "waiting_for_approval")).toBe(true);
    expect(shouldNotifyPhaseChange("waiting_for_approval", "waiting_for_input")).toBe(true);
  });

  it("does not repeat a notification for an unchanged or already finished thread", () => {
    expect(shouldNotifyPhaseChange("completed", "completed")).toBe(false);
    expect(shouldNotifyPhaseChange("failed", "completed")).toBe(false);
    expect(shouldNotifyPhaseChange("waiting_for_input", "running")).toBe(false);
  });
});

describe("notificationAllowed", () => {
  it("follows the device's per-event switches", () => {
    expect(notificationAllowed(allOn, "completed")).toBe(true);
    expect(notificationAllowed({ ...allOn, notifyOnCompletion: false }, "completed")).toBe(false);
    expect(notificationAllowed({ ...allOn, notificationsEnabled: false }, "failed")).toBe(false);
    expect(notificationAllowed(allOn, "running")).toBe(false);
  });
});

describe("summaryAllowed", () => {
  it("sends Director questions unless the phone switched them off", () => {
    expect(summaryAllowed(allOn, "director_ask")).toBe(true);
    expect(summaryAllowed({ ...allOn, notifyOnDirectorAsk: true }, "director_ask")).toBe(true);
    expect(summaryAllowed({ ...allOn, notifyOnDirectorAsk: false }, "director_ask")).toBe(false);
    expect(summaryAllowed({ ...allOn, notificationsEnabled: false }, "director_ask")).toBe(false);
  });

  it("leaves other summaries to the main switch", () => {
    expect(summaryAllowed({ ...allOn, notifyOnDirectorAsk: false })).toBe(true);
    expect(summaryAllowed({ ...allOn, notificationsEnabled: false })).toBe(false);
  });
});

describe("notificationAllowed quiet hours", () => {
  it("silences finished threads in the phone's quiet hours, never questions", () => {
    const quiet = {
      ...allOn,
      quietHours: { start: "22:00", end: "07:00", timeZone: "America/New_York" },
    };
    const lateEvening = Date.parse("2026-11-10T03:30:00.000Z"); // 22:30 in New York
    expect(notificationAllowed(quiet, "completed", 600, lateEvening)).toBe(false);
    expect(notificationAllowed(quiet, "waiting_for_approval", 600, lateEvening)).toBe(true);
    // Without a clock nothing is silenced.
    expect(notificationAllowed(quiet, "completed", 600)).toBe(true);
  });
});

describe("notificationAllowed run length", () => {
  it.each([
    ["a 5 second reply", allOn, 5, false],
    ["just under the default minute", allOn, 59.9, false],
    ["exactly the default minute", allOn, 60, true],
    ["a 3 minute run", allOn, 180, true],
    ["an unknown length", allOn, null, true],
    ["a short reply when every completion is wanted", { ...allOn, minRunSeconds: 0 }, 5, true],
    ["under a 3 minute setting", { ...allOn, minRunSeconds: 180 }, 179, false],
    ["exactly a 3 minute setting", { ...allOn, minRunSeconds: 180 }, 180, true],
  ] as const)("completed after %s", (_name, preferences, seconds, allowed) => {
    expect(notificationAllowed(preferences, "completed", seconds)).toBe(allowed);
  });

  it.each(["waiting_for_input", "waiting_for_approval", "failed"] as const)(
    "never holds back %s for being quick",
    (phase) => {
      expect(notificationAllowed({ ...allOn, minRunSeconds: 600 }, phase, 1)).toBe(true);
    },
  );

  it("still honours the per-event switch before the run length", () => {
    expect(notificationAllowed({ ...allOn, notifyOnCompletion: false }, "completed", 900)).toBe(
      false,
    );
  });
});

describe("DevicePushRegistration preferences", () => {
  const registration = {
    deviceId: "device-1",
    label: "Phone",
    platform: "ios",
    bundleId: "net.example.app",
    apsEnvironment: "production",
    pushToken: "token",
  };
  const decode = Schema.decodeUnknownSync(DevicePushRegistration);

  it("accepts the preferences an installed phone build sends, without a minimum run", () => {
    const decoded = decode({ ...registration, preferences: allOn });
    expect(decoded.preferences.minRunSeconds).toBeUndefined();
    expect(notificationAllowed(decoded.preferences, "completed", 5)).toBe(false);
  });

  it("carries the minimum run when a newer build sends it", () => {
    const decoded = decode({ ...registration, preferences: { ...allOn, minRunSeconds: 0 } });
    expect(decoded.preferences.minRunSeconds).toBe(0);
    expect(notificationAllowed(decoded.preferences, "completed", 5)).toBe(true);
  });

  it("rejects a negative minimum run", () => {
    expect(() =>
      decode({ ...registration, preferences: { ...allOn, minRunSeconds: -1 } }),
    ).toThrow();
  });
});

describe("apnsPayloadForSummary", () => {
  const environmentId = EnvironmentId.make("env-1");

  it("groups summary alerts together and opens Main when there is one", () => {
    const payload = apnsPayloadForSummary(
      environmentId,
      {
        title: "Your agents",
        body: "3 things in progress and 1 that needs you",
        collapseId: "agent-headline",
        threadId: ThreadId.make("main-thread"),
      },
      4,
    );
    expect(payload.aps).toMatchObject({
      badge: 4,
      alert: { title: "Your agents", body: "3 things in progress and 1 that needs you" },
      "thread-id": "env-1/agents",
    });
    expect(payload.body).toEqual({
      environmentId,
      threadId: "main-thread",
      deepLink: "/threads/env-1/main-thread",
    });
  });

  it("opens the app without a thread when there is no Main", () => {
    const payload = apnsPayloadForSummary(environmentId, {
      title: "Your agents",
      body: "Nothing in progress and 1 that needs you",
      collapseId: "agent-headline",
      threadId: null,
    });
    expect(payload.body).toEqual({ environmentId });
    expect("badge" in payload.aps).toBe(false);
  });

  it("includes decisionKey in the body when alerting on a specific Director item", () => {
    const payload = apnsPayloadForSummary(
      environmentId,
      {
        title: "Director asks",
        body: "Approve merging PR #12?",
        collapseId: "director-ask:item_12",
        threadId: null,
        decisionKey: "item_12",
      },
      2,
    );
    expect(payload.body).toEqual({ environmentId, decisionKey: "item_12" });
  });
});

describe("apnsPayloadForState", () => {
  const state = {
    environmentId: EnvironmentId.make("env-1"),
    threadId: ThreadId.make("thread-1"),
    projectTitle: "workbench",
    threadTitle: "Fix the build",
    phase: "completed" as const,
    headline: "Finished",
    detail: "The build passes again after the lockfile change.",
    modelTitle: "Claude",
    updatedAt: "2026-10-04T15:00:00.000Z",
    deepLink: "/threads/env-1/thread-1",
  };

  it("names the conversation, what happened, and what the agent said", () => {
    const payload = apnsPayloadForState(state);
    expect(payload.aps.alert).toEqual({
      title: "Fix the build",
      subtitle: "Finished · workbench",
      body: "The build passes again after the lockfile change.",
    });
  });

  it("sets the icon number only when the server could count", () => {
    expect(apnsPayloadForState(state, 3).aps.badge).toBe(3);
    expect(apnsPayloadForState(state, 0).aps.badge).toBe(0);
    expect("badge" in apnsPayloadForState(state).aps).toBe(false);
  });

  it("puts the keys a tap needs under body, where the app reads them", () => {
    expect(apnsPayloadForState(state).body).toEqual({
      environmentId: "env-1",
      threadId: "thread-1",
      deepLink: "/threads/env-1/thread-1",
      phase: "completed",
    });
  });

  it.each(["waiting_for_approval", "waiting_for_input"] as const)(
    "offers request actions without snooze for %s",
    (phase) => {
      const payload = apnsPayloadForState({ ...state, phase });
      expect(payload.aps.category).toBe("codewrench-request");
      expect(payload.body.phase).toBe(phase);
    },
  );

  it("offers Approve and Deny when the alert names the approval it is about", () => {
    const payload = apnsPayloadForState({
      ...state,
      phase: "waiting_for_approval",
      requestId: "request-1",
    });
    expect(payload.aps.category).toBe("codewrench-approval");
    expect(payload.body).toMatchObject({ requestId: "request-1" });
    // A question cannot be answered from the alert, so it keeps Open and Reply.
    expect(
      apnsPayloadForState({ ...state, phase: "waiting_for_input", requestId: "request-2" }).aps
        .category,
    ).toBe("codewrench-request");
  });

  it.each(["completed", "failed"] as const)("offers session actions for %s", (phase) => {
    expect(apnsPayloadForState({ ...state, phase }).aps.category).toBe("codewrench-session");
  });

  it("leaves the project out when it only repeats the thread title", () => {
    expect(
      apnsPayloadForState({ ...state, projectTitle: "fix the build" }).aps.alert.subtitle,
    ).toBe("Finished");
  });

  it("never ends the subtitle on a separator or produces an empty body", () => {
    const alert = apnsPayloadForState({
      ...state,
      headline: "Needs approval",
      phase: "waiting_for_approval",
      detail: undefined,
    }).aps.alert;
    expect(alert.subtitle).toBe("Needs approval · workbench");
    expect(alert.body).toBe("Needs approval");
  });
});

describe("apns", () => {
  it("signs a provider token Apple's ES256 check accepts", () => {
    const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", {
      namedCurve: "P-256",
    });
    const token = makeApnsProviderToken(
      {
        teamId: "TEAM123456",
        keyId: "KEY1234567",
        privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      },
      1_800_000_000,
    );
    const [header, claims, signature] = token.split(".");
    expect(JSON.parse(Buffer.from(header!, "base64url").toString())).toEqual({
      alg: "ES256",
      kid: "KEY1234567",
    });
    expect(JSON.parse(Buffer.from(claims!, "base64url").toString())).toEqual({
      iss: "TEAM123456",
      iat: 1_800_000_000,
    });
    expect(
      NodeCrypto.verify(
        "sha256",
        Buffer.from(`${header}.${claims}`),
        { key: publicKey, dsaEncoding: "ieee-p1363" },
        Buffer.from(signature!, "base64url"),
      ),
    ).toBe(true);
  });

  it("treats only permanent token rejections as a dead device", () => {
    expect(isDeadApnsToken({ ok: false, status: 410, reason: "Unregistered" })).toBe(true);
    expect(isDeadApnsToken({ ok: false, status: 400, reason: "BadDeviceToken" })).toBe(true);
    expect(isDeadApnsToken({ ok: false, status: 429, reason: "TooManyRequests" })).toBe(false);
    expect(isDeadApnsToken({ ok: true })).toBe(false);
  });
});
