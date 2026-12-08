import { isDirectorWorkerThread } from "@t3tools/contracts";
import type { Notification, NotificationBehavior } from "expo-notifications";

import { handlesForegroundThread } from "../notifications/foregroundDelivery";

import { extractAgentNotificationDeepLink } from "./notificationPayload";

const SHOW: NotificationBehavior = {
  shouldShowBanner: true,
  shouldShowList: true,
  shouldPlaySound: true,
  shouldSetBadge: false,
};

const SUPPRESS: NotificationBehavior = {
  shouldShowBanner: false,
  shouldShowList: false,
  shouldPlaySound: false,
  shouldSetBadge: false,
};

/**
 * Decides how a notification that arrives while the app is open is presented.
 * A notification for the thread already on screen is redundant with the live
 * feed, so it stays silent. Live environments use the JS foreground banner;
 * disconnected environments keep OS delivery available. `deepLinkOnScreen` is the normalized `/threads/:env/:thread`
 * path of the current route, or null when no thread is open.
 */
export function foregroundNotificationBehavior(
  notification: Notification,
  deepLinkOnScreen: string | null,
): NotificationBehavior {
  const target = extractAgentNotificationDeepLink({ notification });
  if (
    target !== null &&
    (handlesForegroundThread(target, notification.request.content.data?.phase) ||
      target === deepLinkOnScreen ||
      isDirectorWorkerThread(decodeURIComponent(target.split("/")[3]!)))
  ) {
    return SUPPRESS;
  }
  return SHOW;
}
