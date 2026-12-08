import { Alert, Platform } from "react-native";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { enqueueThreadOutboxMessage } from "../../state/thread-outbox";
import { sendOrQueueThreadAction } from "../../state/thread-action-outbox";
import {
  extractAgentNotificationDeepLink,
  extractAgentNotificationRequestId,
  extractDirectorNotificationTarget,
  isAgentSummaryNotification,
} from "./notificationPayload";
import { useEffect, useLayoutEffect, useRef } from "react";
import * as Notifications from "expo-notifications";
import { useLinkTo } from "@react-navigation/native";

import { setAndroidThreadOnScreen } from "./androidNotifications";
import { foregroundNotificationBehavior } from "./foregroundNotificationBehavior";
import {
  presentedNotificationIdsForThread,
  routeAgentNotificationResponseOnce,
  threadDeepLinkOnScreen,
} from "./notificationPayload";
import { consumeLastAgentNotificationResponse } from "./notificationResponseConsumer";

export function useAgentNotificationNavigation(pathname: string): void {
  const linkTo = useLinkTo();
  const inFlight = useRef(new Map<string, Promise<void>>());
  useEffect(() => {
    const reply: Notifications.NotificationAction = {
      identifier: "reply",
      buttonTitle: "Reply",
      textInput: { submitButtonTitle: "Send", placeholder: "Message" },
      options: { opensAppToForeground: true },
    };
    const open: Notifications.NotificationAction = {
      identifier: "open-request",
      buttonTitle: "Open Request",
      options: { opensAppToForeground: true },
    };
    void Promise.all([
      Notifications.setNotificationCategoryAsync("codewrench-session", [
        reply,
        {
          identifier: "snooze",
          buttonTitle: "Snooze 1 Hour",
          options: { opensAppToForeground: true },
        },
        open,
      ]),
      // Pending approvals and questions cannot be snoozed on the server.
      Notifications.setNotificationCategoryAsync("codewrench-request", [open, reply]),
      // An approval whose request the alert names is answered in place; the app opens on the
      // thread so the result shows.
      Notifications.setNotificationCategoryAsync("codewrench-approval", [
        { identifier: "approve", buttonTitle: "Approve", options: { opensAppToForeground: true } },
        {
          identifier: "deny",
          buttonTitle: "Deny",
          options: { opensAppToForeground: true, isDestructive: true },
        },
        open,
      ]),
    ]).catch((error: unknown) =>
      console.warn("Could not register session notification actions", error),
    );
  }, []);
  const handledResponseIds = useRef(new Set<string>());
  // Read through a ref so the native handler registered once below sees the
  // current route without re-registering on every navigation.
  const deepLinkOnScreen = useRef<string | null>(null);
  useLayoutEffect(() => {
    const thread = threadDeepLinkOnScreen(pathname);
    deepLinkOnScreen.current = thread;
    // Android alerts are built natively from FCM data, so update the native
    // route at commit time alongside the iOS handler's route reference.
    setAndroidThreadOnScreen(thread);
    // Opening a thread clears what it already delivered (iOS; Android alerts are native).
    if (thread !== null && Platform.OS === "ios") {
      void Notifications.getPresentedNotificationsAsync()
        .then((presented) =>
          Promise.all(
            presentedNotificationIdsForThread(presented, thread).map((identifier) =>
              Notifications.dismissNotificationAsync(identifier),
            ),
          ),
        )
        .catch(() => undefined);
    }
  }, [pathname]);

  useEffect(() => {
    Notifications.setNotificationHandler({
      handleNotification: (notification) =>
        Promise.resolve(foregroundNotificationBehavior(notification, deepLinkOnScreen.current)),
    });
    return () => {
      Notifications.setNotificationHandler(null);
    };
  }, []);

  useEffect(() => {
    const handleResponse = async (response: Notifications.NotificationResponse): Promise<void> => {
      const identifier = response.notification.request.identifier;
      if (handledResponseIds.current.has(identifier)) return;
      const pending = inFlight.current.get(identifier);
      if (pending) return pending;
      const deepLink = extractAgentNotificationDeepLink(response);
      if (!deepLink) {
        const directorTarget = extractDirectorNotificationTarget(response);
        if (directorTarget) {
          linkTo(
            `/director?environmentId=${encodeURIComponent(directorTarget.environmentId)}&focusDecisionKey=${encodeURIComponent(directorTarget.focusDecisionKey)}&focusNonce=${Date.now()}`,
          );
          handledResponseIds.current.add(identifier);
          return;
        }
        if (isAgentSummaryNotification(response)) {
          linkTo("/notifications");
          handledResponseIds.current.add(identifier);
        }
        return;
      }
      const parts = deepLink.split("/");
      const environmentId = EnvironmentId.make(decodeURIComponent(parts[2]!));
      const threadId = ThreadId.make(decodeURIComponent(parts[3]!));
      const operation = (async () => {
        if (response.actionIdentifier === "reply" && response.userText?.trim()) {
          // Stable identifiers make cold-start replay safe after an uncertain receipt.
          await enqueueThreadOutboxMessage({
            environmentId,
            threadId,
            commandId: CommandId.make(`notification-reply:${identifier}`),
            messageId: MessageId.make(`notification-reply:${identifier}`),
            text: response.userText.trim(),
            attachments: [],
            createdAt: new Date().toISOString(),
          });
        } else if (
          response.actionIdentifier === "approve" ||
          response.actionIdentifier === "deny"
        ) {
          const requestId = extractAgentNotificationRequestId(response);
          if (requestId !== null) {
            // Sent now, or kept until the app reconnects (it often is still reconnecting here).
            const result = await sendOrQueueThreadAction(
              {
                kind: "approval",
                environmentId,
                threadId,
                requestId: RuntimeRequestId.make(requestId),
                decision: response.actionIdentifier === "approve" ? "accept" : "decline",
                label:
                  response.actionIdentifier === "approve"
                    ? "Approve from a notification"
                    : "Deny from a notification",
              },
              // Stable, so a cold-start replay of the same tap cannot answer twice.
              {
                commandId: CommandId.make(
                  `notification-${response.actionIdentifier}:${identifier}`,
                ),
              },
            );
            if (result.status === "failed") {
              routeAgentNotificationResponseOnce({
                handledResponseIds: handledResponseIds.current,
                response,
                navigate: linkTo,
              });
              throw new Error(
                "The request may have been answered already. The thread shows where it stands.",
              );
            }
          }
        } else if (response.actionIdentifier === "snooze") {
          // The app is often still reconnecting here; the snooze then waits and sends.
          const result = await sendOrQueueThreadAction(
            {
              kind: "snooze",
              environmentId,
              threadId,
              snoozedUntil: new Date(Date.now() + 3600000).toISOString(),
              label: "Snooze from a notification",
            },
            { commandId: CommandId.make(`notification-snooze:${identifier}`) },
          );
          if (result.status === "failed") throw Cause.squash(result.cause);
        }
        routeAgentNotificationResponseOnce({
          handledResponseIds: handledResponseIds.current,
          response,
          navigate: linkTo,
        });
      })();
      inFlight.current.set(identifier, operation);
      try {
        await operation;
      } finally {
        inFlight.current.delete(identifier);
      }
    };

    const subscription = Notifications.addNotificationResponseReceivedListener((response) => {
      void handleResponse(response).catch((error: unknown) =>
        Alert.alert(
          "Could Not Complete Notification Action",
          error instanceof Error ? error.message : "Open the session to try again.",
        ),
      );
    });
    void consumeLastAgentNotificationResponse({
      getLastResponse: () => Notifications.getLastNotificationResponseAsync(),
      clearLastResponse: () => Notifications.clearLastNotificationResponseAsync(),
      handleResponse,
    });

    return () => {
      subscription.remove();
    };
  }, [linkTo]);
}
