import { describe, expect, it } from "vite-plus/test";

import { waitingPullRequestMerge } from "./waitingPullRequest.logic";

const base = { loading: false, error: null, state: "open", action: null } as const;

describe("waitingPullRequestMerge", () => {
  it("offers the merge only for an open pull request the thread panel would merge", () => {
    expect(waitingPullRequestMerge({ ...base, action: "merge" }).ready).toBe(true);
    for (const action of ["resolve", "ready", "fix", null] as const)
      expect(waitingPullRequestMerge({ ...base, action }).ready).toBe(false);
  });

  it("waits for the host's answer before offering anything", () => {
    expect(waitingPullRequestMerge({ ...base, loading: true, action: "merge" })).toEqual({
      ready: false,
      text: "Checking that it can be merged…",
    });
  });

  it("says why it cannot merge", () => {
    expect(waitingPullRequestMerge({ ...base, action: "resolve" }).text).toContain("conflicts");
    expect(waitingPullRequestMerge({ ...base, action: "fix" }).text).toContain("failing");
    expect(waitingPullRequestMerge({ ...base, action: "ready" }).text).toContain("draft");
    expect(waitingPullRequestMerge({ ...base, state: "merged" }).text).toBe(
      "It is already merged.",
    );
    expect(waitingPullRequestMerge({ ...base, state: "closed" }).ready).toBe(false);
    expect(waitingPullRequestMerge({ ...base, error: "gh failed", action: "merge" }).ready).toBe(
      false,
    );
    expect(waitingPullRequestMerge({ ...base, state: null }).ready).toBe(false);
  });
});
