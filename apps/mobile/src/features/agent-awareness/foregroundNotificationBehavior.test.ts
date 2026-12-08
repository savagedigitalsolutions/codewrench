import type { Notification } from "expo-notifications";
import { describe, expect, it } from "vite-plus/test";

import { registerForegroundNotifications } from "../notifications/foregroundDelivery";
import { foregroundNotificationBehavior } from "./foregroundNotificationBehavior";
import { threadDeepLinkOnScreen } from "./notificationPayload";

function notificationWithData(data: Record<string, unknown>): Notification {
  return {
    date: 0,
    request: { identifier: "notification-1", content: { data }, trigger: null },
  } as unknown as Notification;
}

describe("threadDeepLinkOnScreen", () => {
  it("maps a thread route and its nested screens to the thread deep link", () => {
    expect(threadDeepLinkOnScreen("/threads/env-1/thread-1")).toBe("/threads/env-1/thread-1");
    expect(threadDeepLinkOnScreen("/threads/env-1/thread-1/files/src")).toBe(
      "/threads/env-1/thread-1",
    );
  });

  it("returns null outside a thread", () => {
    expect(threadDeepLinkOnScreen("/")).toBeNull();
    expect(threadDeepLinkOnScreen("/settings")).toBeNull();
    expect(threadDeepLinkOnScreen("/threads/env-1")).toBeNull();
  });
});

describe("foregroundNotificationBehavior", () => {
  it("uses JS banners for live environments and restores OS delivery on disconnect", () => {
    const notification = notificationWithData({
      environmentId: "live-env",
      threadId: "thread",
      phase: "completed",
    });
    const unregister = registerForegroundNotifications("live-env");
    try {
      expect(foregroundNotificationBehavior(notification, null).shouldShowBanner).toBe(false);
      expect(
        foregroundNotificationBehavior(
          notificationWithData({ environmentId: "other-env", threadId: "thread" }),
          null,
        ).shouldShowBanner,
      ).toBe(true);
    } finally {
      unregister();
    }
    expect(foregroundNotificationBehavior(notification, null).shouldShowBanner).toBe(true);
  });
  it.each([undefined, "running", "director_ask", "brief", "unknown"])(
    "keeps foreground OS delivery for an unmatched phase %s on a live environment",
    (phase) => {
      const unregister = registerForegroundNotifications("live-env");
      try {
        expect(
          foregroundNotificationBehavior(
            notificationWithData({
              environmentId: "live-env",
              threadId: "thread",
              phase,
            }),
            null,
          ).shouldShowBanner,
        ).toBe(true);
      } finally {
        unregister();
      }
    },
  );
  it.each(["completed", "failed", "waiting_for_approval", "waiting_for_input"])(
    "replaces only matching thread phase %s with JS delivery",
    (phase) => {
      const unregister = registerForegroundNotifications("live-env");
      try {
        expect(
          foregroundNotificationBehavior(
            notificationWithData({
              environmentId: "live-env",
              threadId: "thread",
              phase,
            }),
            null,
          ).shouldShowBanner,
        ).toBe(false);
      } finally {
        unregister();
      }
    },
  );
  it.each([
    { environmentId: "env-1", threadId: "director-worker:project:review" },
    { deepLink: "/threads/env-1/director-worker%3Aproject%3Areview" },
  ])("suppresses Director worker notifications: %o", (data) => {
    const behavior = foregroundNotificationBehavior(notificationWithData(data), null);
    expect(behavior.shouldShowBanner).toBe(false);
    expect(behavior.shouldShowList).toBe(false);
    expect(behavior.shouldPlaySound).toBe(false);
  });

  it("suppresses a notification for the thread already on screen", () => {
    const behavior = foregroundNotificationBehavior(
      notificationWithData({ environmentId: "env-1", threadId: "thread-1" }),
      "/threads/env-1/thread-1",
    );
    expect(behavior.shouldShowBanner).toBe(false);
    expect(behavior.shouldShowList).toBe(false);
    expect(behavior.shouldPlaySound).toBe(false);
  });

  it("shows a notification for another thread", () => {
    const behavior = foregroundNotificationBehavior(
      notificationWithData({ deepLink: "/threads/env-1/thread-2" }),
      "/threads/env-1/thread-1",
    );
    expect(behavior.shouldShowBanner).toBe(true);
    expect(behavior.shouldShowList).toBe(true);
  });

  it("shows a notification when no thread is open or the payload has no target", () => {
    expect(
      foregroundNotificationBehavior(
        notificationWithData({ environmentId: "env-1", threadId: "thread-1" }),
        null,
      ).shouldShowBanner,
    ).toBe(true);
    expect(
      foregroundNotificationBehavior(notificationWithData({}), "/threads/env-1/thread-1")
        .shouldShowBanner,
    ).toBe(true);
  });
});
