import { describe, expect, it, vi } from "vite-plus/test";
import {
  extractDirectorNotificationTarget,
  routeAgentNotificationResponseOnce,
} from "./notificationPayload";

describe("extractDirectorNotificationTarget", () => {
  it("extracts environmentId and focusDecisionKey from a Director push payload", () => {
    const response = {
      notification: {
        request: {
          content: {
            data: {
              environmentId: "env-1",
              decisionKey: "item_abc",
            },
          },
        },
      },
    } as never;
    expect(extractDirectorNotificationTarget(response)).toEqual({
      environmentId: "env-1",
      focusDecisionKey: "item_abc",
    });
  });

  it("extracts focusDecisionKey from a /director deepLink when decisionKey is absent", () => {
    const response = {
      notification: {
        request: {
          content: {
            data: {
              deepLink: "/director?environmentId=env-2&focusDecisionKey=approval%3Aspend%3Asp-1",
            },
          },
        },
      },
    } as never;
    expect(extractDirectorNotificationTarget(response)).toEqual({
      environmentId: "env-2",
      focusDecisionKey: "approval:spend:sp-1",
    });
  });

  it("returns null when a threadId is present so thread navigation takes precedence", () => {
    const response = {
      notification: {
        request: {
          content: {
            data: {
              environmentId: "env-1",
              threadId: "thread-9",
              decisionKey: "item_abc",
            },
          },
        },
      },
    } as never;
    expect(extractDirectorNotificationTarget(response)).toBeNull();
  });
});

it.each(["/today", "/director/today", "/director?view=today"])(
  "keeps the server and encoded key from %s",
  (path) => {
    const deepLink =
      path + (path.includes("?") ? "&" : "?") + "environmentId=home&decisionKey=pr%3Aone%26two";
    expect(
      extractDirectorNotificationTarget({
        notification: { request: { content: { data: { deepLink } } } },
      }),
    ).toEqual({ environmentId: "home", focusDecisionKey: "pr:one&two" });
  },
);

it.each([
  "/today?decisionKey=q",
  "/today?environmentId=other&decisionKey=q",
  "/todayish?environmentId=home&decisionKey=q",
  "https://example.org/today?environmentId=home&decisionKey=q",
])("rejects ambiguous or unrelated links (%s)", (deepLink) => {
  expect(
    extractDirectorNotificationTarget({
      notification: { request: { content: { data: { environmentId: "home", deepLink } } } },
    }),
  ).toBeNull();
});

describe("tapping an alert that has a topic", () => {
  const tapped = (data: object, action = "expo.modules.notifications.actions.DEFAULT") => {
    const navigate = vi.fn();
    const callDirector = vi.fn();
    const input = {
      handledResponseIds: new Set<string>(),
      response: {
        actionIdentifier: action,
        notification: { request: { identifier: "one", content: { data } } },
      },
      navigate,
      callDirector,
    };
    routeAgentNotificationResponseOnce(input);
    routeAgentNotificationResponseOnce(input);
    return { navigate, callDirector };
  };
  const result = { environmentId: "home", threadId: "t", topicId: "work:1" };

  it("opens its screen as always and calls once", () => {
    const { navigate, callDirector } = tapped(result);
    expect(navigate).toHaveBeenCalledExactlyOnceWith("/threads/home/t");
    expect(callDirector).toHaveBeenCalledExactlyOnceWith({
      environmentId: "home",
      topicId: "work:1",
    });
  });

  it.each([
    ["a button on it", result, "reply"],
    ["an alert without a topic", { environmentId: "home", threadId: "t" }, undefined],
    ["a topic no server takes", { ...result, topicId: "two words" }, undefined],
  ])("does not call for %s", (_name, data, action) => {
    const { navigate, callDirector } = tapped(data, action);
    expect(navigate).toHaveBeenCalledOnce();
    expect(callDirector).not.toHaveBeenCalled();
  });
});
