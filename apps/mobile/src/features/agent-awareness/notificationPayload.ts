/** `Notifications.DEFAULT_ACTION_IDENTIFIER`, kept here so these helpers load without the app. */
const DEFAULT_ACTION = "expo.modules.notifications.actions.DEFAULT";

function dataFromNotificationResponse(response: unknown): Record<string, unknown> | null {
  if (typeof response !== "object" || response === null) {
    return null;
  }
  const notification = (response as { readonly notification?: unknown }).notification;
  if (typeof notification !== "object" || notification === null) {
    return null;
  }
  const request = (notification as { readonly request?: unknown }).request;
  if (typeof request !== "object" || request === null) {
    return null;
  }
  const content = (request as { readonly content?: unknown }).content;
  if (typeof content !== "object" || content === null) {
    return null;
  }
  const data = (content as { readonly data?: unknown }).data;
  return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : null;
}

function identifierFromNotificationResponse(response: unknown): string | null {
  if (typeof response !== "object" || response === null) {
    return null;
  }
  const notification = (response as { readonly notification?: unknown }).notification;
  if (typeof notification !== "object" || notification === null) {
    return null;
  }
  const request = (notification as { readonly request?: unknown }).request;
  if (typeof request !== "object" || request === null) {
    return null;
  }
  const identifier = (request as { readonly identifier?: unknown }).identifier;
  return typeof identifier === "string" ? identifier : null;
}

function encodeThreadDeepLink(input: {
  readonly environmentId: string;
  readonly threadId: string;
}): string | null {
  if (input.environmentId.length === 0 || input.threadId.length === 0) {
    return null;
  }
  return `/threads/${encodeURIComponent(input.environmentId)}/${encodeURIComponent(input.threadId)}`;
}

function normalizeThreadDeepLink(value: string): string | null {
  if (
    value.trim() !== value ||
    value.startsWith("//") ||
    value.includes("?") ||
    value.includes("#")
  ) {
    return null;
  }

  const parts = value.split("/");
  if (parts.length !== 4 || parts[0] !== "" || parts[1] !== "threads") {
    return null;
  }

  try {
    return encodeThreadDeepLink({
      environmentId: decodeURIComponent(parts[2] ?? ""),
      threadId: decodeURIComponent(parts[3] ?? ""),
    });
  } catch {
    return null;
  }
}

/**
 * The deep link a notification would have to carry to target the thread the
 * given route is showing, including its nested screens such as the file
 * inspector. Null when the route is not inside a thread.
 */
export function threadDeepLinkOnScreen(pathname: string): string | null {
  const match = /^\/threads\/([^/]+)\/([^/]+)(?:\/|$)/.exec(pathname);
  if (!match?.[1] || !match[2]) {
    return null;
  }
  return `/threads/${match[1]}/${match[2]}`;
}

/** The pending request an approval alert can answer in place, when the payload names one. */
export function extractAgentNotificationRequestId(response: unknown): string | null {
  const requestId = dataFromNotificationResponse(response)?.requestId;
  return typeof requestId === "string" && requestId.trim().length > 0 ? requestId : null;
}

export function extractAgentNotificationDeepLink(response: unknown): string | null {
  return deepLinkFromNotificationData(dataFromNotificationResponse(response));
}

/**
 * Identifiers of delivered notifications that belong to the thread at `deepLink`, so opening
 * the thread can clear them. Takes `getPresentedNotificationsAsync` entries.
 */
export function presentedNotificationIdsForThread(
  presented: ReadonlyArray<{
    readonly request: {
      readonly identifier: string;
      readonly content: { readonly data?: unknown };
    };
  }>,
  deepLink: string,
): string[] {
  return presented
    .filter((notification) => {
      const data = notification.request.content.data;
      return (
        typeof data === "object" &&
        data !== null &&
        deepLinkFromNotificationData(data as Record<string, unknown>) === deepLink
      );
    })
    .map((notification) => notification.request.identifier);
}

function deepLinkFromNotificationData(data: Record<string, unknown> | null): string | null {
  const deepLink = data?.deepLink;
  if (typeof deepLink === "string") {
    const normalizedDeepLink = normalizeThreadDeepLink(deepLink);
    if (normalizedDeepLink) {
      return normalizedDeepLink;
    }
  }

  const environmentId = data?.environmentId;
  const threadId = data?.threadId;
  if (typeof environmentId === "string" && typeof threadId === "string") {
    return encodeThreadDeepLink({ environmentId, threadId });
  }
  return null;
}

/** Director ask pushes carry a specific decision key so a tap opens that item on Today. */
export function extractDirectorNotificationTarget(
  response: unknown,
): { readonly environmentId: string; readonly focusDecisionKey: string } | null {
  const data = dataFromNotificationResponse(response);
  if (!data) return null;
  if (typeof data.threadId === "string" && data.threadId.trim().length > 0) {
    return null;
  }
  const environmentId = typeof data.environmentId === "string" ? data.environmentId.trim() : "";
  const decisionKey = typeof data.decisionKey === "string" ? data.decisionKey.trim() : "";
  if (environmentId.length > 0 && decisionKey.length > 0) {
    return { environmentId, focusDecisionKey: decisionKey };
  }
  if (
    typeof data.deepLink === "string" &&
    /^\/(?:director(?:\/today)?|today)\?/.test(data.deepLink)
  ) {
    try {
      const url = new URL(data.deepLink, "https://codewrench.local");
      const envFromLink = url.searchParams.get("environmentId")?.trim() ?? "";
      const keyFromLink =
        (url.searchParams.get("focusDecisionKey") ?? url.searchParams.get("decisionKey"))?.trim() ??
        "";
      if (environmentId && environmentId !== envFromLink) return null;
      if (envFromLink.length > 0 && keyFromLink.length > 0) {
        return { environmentId: envFromLink, focusDecisionKey: keyFromLink };
      }
    } catch {
      return null;
    }
  }
  return null;
}

/** Summary pushes (Director digests and health alerts) have an environment but no thread. */
export function isAgentSummaryNotification(response: unknown): boolean {
  const data = dataFromNotificationResponse(response);
  return (
    typeof data?.environmentId === "string" &&
    data.environmentId.trim().length > 0 &&
    data.threadId == null &&
    data.deepLink == null
  );
}

export interface DirectorCallTap {
  readonly environmentId: string;
  readonly topicId: string;
}

/** What to call the Director about, when the alert itself was tapped and not one of its buttons. */
export function extractDirectorCallTap(response: unknown): DirectorCallTap | null {
  const data = dataFromNotificationResponse(response);
  const environmentId = typeof data?.environmentId === "string" ? data.environmentId.trim() : "";
  const topicId = typeof data?.topicId === "string" ? data.topicId.trim() : "";
  // The server takes only this shape; anything else would fail the call instead of starting one.
  if (!environmentId || !/^[\w:.-]{1,100}$/.test(topicId)) return null;
  const action = (response as { readonly actionIdentifier?: unknown }).actionIdentifier;
  return action === DEFAULT_ACTION ? { environmentId, topicId } : null;
}

export function routeAgentNotificationResponseOnce(input: {
  readonly handledResponseIds: Set<string>;
  readonly response: unknown;
  readonly navigate: (deepLink: string) => void;
  /** The screen opens as always; the call goes over it. */
  readonly callDirector?: (tap: DirectorCallTap) => void;
}): void {
  const responseId = identifierFromNotificationResponse(input.response);
  if (responseId && input.handledResponseIds.has(responseId)) {
    return;
  }
  let deepLink = extractAgentNotificationDeepLink(input.response);
  if (!deepLink) {
    const target = extractDirectorNotificationTarget(input.response);
    if (target) {
      deepLink = `/director?environmentId=${encodeURIComponent(target.environmentId)}&focusDecisionKey=${encodeURIComponent(target.focusDecisionKey)}&focusNonce=${Date.now()}`;
    } else if (isAgentSummaryNotification(input.response)) {
      deepLink = "/notifications";
    }
  }
  if (!deepLink) return;
  input.navigate(deepLink);
  const tap = extractDirectorCallTap(input.response);
  if (tap) input.callDirector?.(tap);
  if (responseId) input.handledResponseIds.add(responseId);
}
