import type { ThreadPanelPullRequestAction } from "../../pullRequest/pullRequestDetail.logic";

/**
 * What the Merge button of a waiting pull request says once the host has answered. `action` is
 * what the thread panel would offer for the same pull request, so the two never disagree: Merge
 * is offered only for an open, clean pull request whose checks passed.
 */
export function waitingPullRequestMerge(input: {
  readonly loading: boolean;
  readonly error: string | null;
  readonly state: "open" | "closed" | "merged" | null;
  readonly action: ThreadPanelPullRequestAction | null;
}): { readonly ready: boolean; readonly text: string } {
  if (input.loading) return { ready: false, text: "Checking that it can be merged…" };
  if (input.error !== null || input.state === null)
    return { ready: false, text: "Could not read this pull request. Open it to merge." };
  if (input.state === "merged") return { ready: false, text: "It is already merged." };
  if (input.state === "closed") return { ready: false, text: "It was closed without merging." };
  switch (input.action) {
    case "merge":
      return { ready: true, text: "It is clean and its checks passed." };
    case "resolve":
      return { ready: false, text: "It has conflicts. Open it to see them." };
    case "ready":
      return { ready: false, text: "It is still a draft." };
    case "fix":
      return { ready: false, text: "Its checks are failing. Open it to see which." };
    case null:
      return {
        ready: false,
        text: "It cannot be merged yet. Checks may still be running, or this account may not merge it.",
      };
  }
}
