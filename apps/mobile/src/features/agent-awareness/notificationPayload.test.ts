import { describe, expect, it } from "vite-plus/test";
import { extractDirectorNotificationTarget } from "./notificationPayload";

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
