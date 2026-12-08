/** Environments whose live shell is supplying the in-app foreground notification channel. */
const liveEnvironments = new Set<string>();

export function registerForegroundNotifications(environmentId: string): () => void {
  liveEnvironments.add(environmentId);
  return () => {
    liveEnvironments.delete(environmentId);
  };
}

/** Leave OS delivery available when the websocket is not live. */
export function handlesForegroundThread(deepLink: string | null, phase: unknown): boolean {
  // Summaries and other pushes can target a thread without having a live-shell banner.
  if (
    phase !== "completed" &&
    phase !== "failed" &&
    phase !== "waiting_for_approval" &&
    phase !== "waiting_for_input"
  )
    return false;
  if (deepLink === null) return false;
  const environment = deepLink.split("/")[2];
  if (!environment) return false;
  try {
    return liveEnvironments.has(decodeURIComponent(environment));
  } catch {
    return false;
  }
}
