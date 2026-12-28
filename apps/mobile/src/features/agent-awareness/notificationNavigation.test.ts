import type { NotificationResponse } from "expo-notifications";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { consumeLastAgentNotificationResponse } from "./notificationResponseConsumer";

import {
  extractAgentNotificationDeepLink,
  isAgentSummaryNotification,
  presentedNotificationIdsForThread,
  extractAgentNotificationRequestId,
  routeAgentNotificationResponseOnce,
} from "./notificationPayload";

function responseWithData(data: Record<string, unknown>, identifier = "notification-1") {
  return {
    notification: {
      request: {
        identifier,
        content: {
          data,
        },
      },
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("consumeLastAgentNotificationResponse", () => {
  it("keeps a notification available until its asynchronous action is durable", async () => {
    const response = responseWithData({}, "durable-action") as NotificationResponse;
    let persist!: () => void;
    const persisted = new Promise<void>((resolve) => {
      persist = resolve;
    });
    const clearLastResponse = vi.fn(async () => {});
    const consumed = consumeLastAgentNotificationResponse({
      getLastResponse: async () => response,
      clearLastResponse,
      handleResponse: () => persisted,
    });
    await Promise.resolve();
    expect(clearLastResponse).not.toHaveBeenCalled();
    persist();
    await consumed;
    expect(clearLastResponse).toHaveBeenCalledTimes(1);
  });

  it("preserves the native response when asynchronous persistence fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const clearLastResponse = vi.fn(async () => {});
    await consumeLastAgentNotificationResponse({
      getLastResponse: async () => responseWithData({}, "failed-action") as NotificationResponse,
      clearLastResponse,
      handleResponse: async () => {
        throw new Error("storage unavailable");
      },
    });
    expect(clearLastResponse).not.toHaveBeenCalled();
  });

  it("reports which initial-response operation failed", async () => {
    const cause = new Error("notification lookup unavailable");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await consumeLastAgentNotificationResponse({
      getLastResponse: () => Promise.reject(cause),
      clearLastResponse: () => Promise.resolve(),
      handleResponse: vi.fn(),
    });

    expect(consoleError).toHaveBeenCalledWith(
      expect.objectContaining({
        _tag: "NotificationNavigationError",
        operation: "read",
      }),
    );
  });

  it("routes a response before reporting a clear failure", async () => {
    const cause = new Error("notification clear unavailable");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = responseWithData({}, "notification-clear") as NotificationResponse;
    const handleResponse = vi.fn();

    await consumeLastAgentNotificationResponse({
      getLastResponse: () => Promise.resolve(response),
      clearLastResponse: () => Promise.reject(cause),
      handleResponse,
    });

    expect(handleResponse).toHaveBeenCalledWith(response);
    expect(consoleError).toHaveBeenCalledWith(
      expect.objectContaining({
        _tag: "NotificationNavigationError",
        operation: "clear",
        notificationId: "notification-clear",
      }),
    );
  });

  it("reports routing failures before clearing the response", async () => {
    const cause = new Error("notification routing unavailable");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = responseWithData({}, "notification-route") as NotificationResponse;
    const clearLastResponse = vi.fn(() => Promise.resolve());

    await consumeLastAgentNotificationResponse({
      getLastResponse: () => Promise.resolve(response),
      clearLastResponse,
      handleResponse: () => {
        throw cause;
      },
    });

    expect(clearLastResponse).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledWith(
      expect.objectContaining({
        _tag: "NotificationNavigationError",
        operation: "route",
        notificationId: "notification-route",
      }),
    );
  });
});

describe("extractAgentNotificationDeepLink", () => {
  it("uses explicit deep links from APNs payload data", () => {
    expect(
      extractAgentNotificationDeepLink(
        responseWithData({
          deepLink: "/threads/env/thread",
          environmentId: "ignored",
          threadId: "ignored",
        }),
      ),
    ).toBe("/threads/env/thread");
  });

  it("normalizes explicit thread deep links from APNs payload data", () => {
    expect(
      extractAgentNotificationDeepLink(
        responseWithData({
          deepLink: "/threads/env%201/thread%2F2",
        }),
      ),
    ).toBe("/threads/env%201/thread%2F2");
  });

  it("falls back to the thread route from environment and thread ids", () => {
    expect(
      extractAgentNotificationDeepLink(
        responseWithData({
          environmentId: "env 1",
          threadId: "thread/2",
        }),
      ),
    ).toBe("/threads/env%201/thread%2F2");
  });

  it("falls back to ids when explicit deep link is not an agent thread route", () => {
    expect(
      extractAgentNotificationDeepLink(
        responseWithData({
          deepLink: "/",
          environmentId: "env",
          threadId: "thread",
        }),
      ),
    ).toBe("/threads/env/thread");
  });

  it("ignores malformed or external links", () => {
    expect(
      extractAgentNotificationDeepLink(responseWithData({ deepLink: "https://example.com" })),
    ).toBeNull();
    expect(
      extractAgentNotificationDeepLink(responseWithData({ deepLink: "/settings" })),
    ).toBeNull();
    expect(
      extractAgentNotificationDeepLink(responseWithData({ deepLink: "//example.com" })),
    ).toBeNull();
    expect(
      extractAgentNotificationDeepLink(responseWithData({ deepLink: "/threads/env/thread?x=1" })),
    ).toBeNull();
    expect(extractAgentNotificationDeepLink({})).toBeNull();
  });
});

describe("routeAgentNotificationResponseOnce", () => {
  it.each([
    { environmentId: "env", decisionKey: "approval:one&two" },
    { deepLink: "/today?environmentId=env&focusDecisionKey=approval%3Aone%26two" },
  ])("retries a failed Director navigation and ignores a repeated delivery of %o", (data) => {
    const navigate = vi.fn().mockImplementationOnce(() => {
      throw new Error("Navigator unavailable");
    });
    const input = {
      handledResponseIds: new Set<string>(),
      response: responseWithData(data),
      navigate,
    };
    expect(() => routeAgentNotificationResponseOnce(input)).toThrow("Navigator unavailable");
    routeAgentNotificationResponseOnce(input);
    routeAgentNotificationResponseOnce(input);
    expect(navigate).toHaveBeenCalledTimes(2);
    const url = new URL(navigate.mock.calls[1]![0], "https://codewrench.local");
    expect(url.pathname).toBe("/director");
    expect(url.searchParams.get("environmentId")).toBe("env");
    expect(url.searchParams.get("focusDecisionKey")).toBe("approval:one&two");
  });

  it("keeps the explicit thread destination on a Director alert that carries both IDs", () => {
    const navigate = vi.fn();
    routeAgentNotificationResponseOnce({
      handledResponseIds: new Set(),
      response: responseWithData({
        environmentId: "home",
        threadId: "proof",
        decisionKey: "q",
        deepLink: "/threads/home/proof",
      }),
      navigate,
    });
    expect(navigate).toHaveBeenCalledExactlyOnceWith("/threads/home/proof");
  });

  it("does not navigate twice when the initial and listener responses refer to one notification", () => {
    const handledResponseIds = new Set<string>();
    const navigations: Array<string> = [];
    const response = responseWithData({
      environmentId: "env",
      threadId: "thread",
    });

    routeAgentNotificationResponseOnce({
      handledResponseIds,
      response,
      navigate: (deepLink) => navigations.push(deepLink),
    });
    routeAgentNotificationResponseOnce({
      handledResponseIds,
      response,
      navigate: (deepLink) => navigations.push(deepLink),
    });

    expect(navigations).toEqual(["/threads/env/thread"]);
  });
});

describe("presentedNotificationIdsForThread", () => {
  it("picks the delivered notifications of the opened thread only", () => {
    const presented = [
      { request: { identifier: "a", content: { data: { deepLink: "/threads/env-1/thread-1" } } } },
      {
        request: {
          identifier: "b",
          content: { data: { environmentId: "env-1", threadId: "thread-1" } },
        },
      },
      { request: { identifier: "c", content: { data: { deepLink: "/threads/env-1/thread-2" } } } },
      { request: { identifier: "d", content: { data: null } } },
    ];
    expect(presentedNotificationIdsForThread(presented, "/threads/env-1/thread-1")).toEqual([
      "a",
      "b",
    ]);
  });
});

describe("extractAgentNotificationRequestId", () => {
  it("reads the approval an alert can answer, and nothing else", () => {
    expect(extractAgentNotificationRequestId(responseWithData({ requestId: "request-1" }))).toBe(
      "request-1",
    );
    expect(extractAgentNotificationRequestId(responseWithData({ requestId: "  " }))).toBeNull();
    expect(extractAgentNotificationRequestId(responseWithData({}))).toBeNull();
  });
});

describe("summary notification destinations", () => {
  it("recognizes environment summaries without treating thread or malformed payloads as summaries", () => {
    expect(isAgentSummaryNotification(responseWithData({ environmentId: "server" }))).toBe(true);
    expect(
      isAgentSummaryNotification(responseWithData({ environmentId: "server", threadId: "thread" })),
    ).toBe(false);
    expect(
      isAgentSummaryNotification(
        responseWithData({ environmentId: "server", deepLink: "https://example.com" }),
      ),
    ).toBe(false);
    expect(isAgentSummaryNotification(responseWithData({ environmentId: "" }))).toBe(false);
    expect(isAgentSummaryNotification(responseWithData({}))).toBe(false);
  });
});
