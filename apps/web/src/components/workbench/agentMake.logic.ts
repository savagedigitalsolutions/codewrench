import type { CampaignGenerationJob, CampaignPost } from "@t3tools/contracts";

import { POST_STATUS_LABEL } from "../campaigns/campaigns.logic";
import { UNTITLED_TASK, ownerOf, type MadeItem, type TaskThread } from "./agentTasks.logic";

export type MakeKind = "pull-request" | "media" | "post";
export type MakeFilter = "all" | MakeKind;

export const MAKE_FILTERS: ReadonlyArray<{ readonly id: MakeFilter; readonly label: string }> = [
  { id: "all", label: "All" },
  { id: "pull-request", label: "Pull requests" },
  { id: "media", label: "Media" },
  { id: "post", label: "Posts" },
];

/** How many outputs Make shows before "Show more", and how many more each press adds. */
export const MAKE_PAGE = 30;

/** Where a card goes: the pull request on its host, a file in the media viewer, or a post. */
export type MakeOpen =
  | { readonly kind: "external"; readonly url: string }
  | { readonly kind: "media"; readonly threadId: string; readonly path: string }
  | { readonly kind: "post"; readonly campaignId: string; readonly postId: string };

export interface MakeEntry {
  readonly key: string;
  readonly kind: MakeKind;
  readonly title: string;
  /** What it is and its state, after the title: "PR #12 · Merged · owner/repo". */
  readonly detail: string;
  /** A pull request's state ("open", "merged", "closed", "draft" or "linked"); null otherwise. */
  readonly prState: string | null;
  readonly updatedAt: string;
  /** Null for an ordinary thread, which shows only under All channels. */
  readonly agentId: string | null;
  readonly threadTitle: string;
  readonly thread: { readonly environmentId: string; readonly threadId: string };
  readonly open: MakeOpen;
}

const PR_STATE_LABEL: Readonly<Record<string, string>> = {
  open: "Open",
  merged: "Merged",
  closed: "Closed",
  draft: "Draft",
  linked: "Linked",
};

const TITLE_MAX = 80;

/** One line of free text, cut at a word near `TITLE_MAX`. */
export function titleFromText(text: string): string | null {
  const line = text.replace(/\s+/g, " ").trim();
  if (line === "") return null;
  if (line.length <= TITLE_MAX) return line;
  const cut = line.slice(0, TITLE_MAX);
  const space = cut.lastIndexOf(" ");
  return `${(space > TITLE_MAX / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

const fileName = (path: string): string => path.split(/[\\/]/).at(-1) ?? path;

/**
 * Everything agents made, newest change first: pull requests linked to conversations, finished
 * pictures and videos an agent generated, and campaign posts an agent wrote. Media and posts count
 * only when their conversation is one Tasks would show (this environment, not archived), so a
 * channel's Make and its Tasks agree on whose work it is.
 */
export function buildMakeEntries(input: {
  readonly environmentId: string;
  readonly threads: ReadonlyArray<TaskThread>;
  readonly owners: ReadonlyMap<string, string>;
  readonly directorAgentId: string | null;
  readonly pullRequests: ReadonlyArray<MadeItem>;
  readonly posts: ReadonlyArray<CampaignPost>;
  readonly jobs: ReadonlyArray<CampaignGenerationJob>;
  readonly campaignNames: ReadonlyMap<string, string>;
}): MakeEntry[] {
  const threads = new Map(
    input.threads
      .filter((t) => t.environmentId === input.environmentId && t.archivedAt === null)
      .map((t) => [t.id as string, t]),
  );
  const fromThread = (threadId: string) => {
    const thread = threads.get(threadId);
    if (!thread) return null;
    return {
      agentId: ownerOf(thread, input.owners, input.directorAgentId) ?? null,
      threadTitle: thread.title.trim() || UNTITLED_TASK,
      thread: { environmentId: input.environmentId, threadId },
    };
  };

  const entries: MakeEntry[] = input.pullRequests.map((pr) => ({
    key: `pr:${pr.key}`,
    kind: "pull-request",
    title: pr.title,
    detail: [pr.label, PR_STATE_LABEL[pr.state] ?? pr.state, pr.repository].join(" · "),
    prState: pr.state,
    updatedAt: pr.updatedAt,
    agentId: pr.agentId,
    threadTitle: pr.threadTitle,
    thread: pr.open,
    open: { kind: "external", url: pr.url },
  }));

  for (const job of input.jobs) {
    const path = job.resultPaths[0];
    if (job.requestedBy.kind !== "agent" || job.status !== "done" || path === undefined) continue;
    const source = fromThread(job.sourceThreadId ?? job.requestedBy.threadId);
    if (!source) continue;
    entries.push({
      key: `media:${job.id}`,
      kind: "media",
      title: titleFromText(job.prompt) ?? fileName(path),
      detail: [job.kind === "video" ? "Video" : "Image", fileName(path)].join(" · "),
      prState: null,
      updatedAt: job.updatedAt,
      ...source,
      open: { kind: "media", threadId: source.thread.threadId, path },
    });
  }

  for (const post of input.posts) {
    if (post.createdBy.kind !== "agent") continue;
    const source = fromThread(post.sourceThreadId ?? post.createdBy.threadId);
    if (!source) continue;
    const campaign = input.campaignNames.get(post.campaignId);
    entries.push({
      key: `post:${post.id}`,
      kind: "post",
      title:
        titleFromText(post.title ?? "") ?? titleFromText(post.captions.default) ?? "Untitled post",
      detail: ["Post", ...(campaign ? [campaign] : []), POST_STATUS_LABEL[post.status]].join(" · "),
      prState: null,
      updatedAt: post.updatedAt,
      ...source,
      open: { kind: "post", campaignId: post.campaignId, postId: post.id },
    });
  }

  return entries.toSorted(
    (a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.key.localeCompare(b.key),
  );
}

/** One channel's outputs, or everything when `agentId` is null ("All channels"). */
export function scopeMakeEntries(
  entries: ReadonlyArray<MakeEntry>,
  agentId: string | null,
): ReadonlyArray<MakeEntry> {
  return agentId === null ? entries : entries.filter((entry) => entry.agentId === agentId);
}

/** The entries one filter shows, and how many each filter would show, for its label. */
export function filterMakeEntries(
  entries: ReadonlyArray<MakeEntry>,
  filter: MakeFilter,
): {
  readonly shown: ReadonlyArray<MakeEntry>;
  readonly counts: Readonly<Record<MakeFilter, number>>;
} {
  const counts: Record<MakeFilter, number> = {
    all: entries.length,
    "pull-request": 0,
    media: 0,
    post: 0,
  };
  for (const entry of entries) counts[entry.kind] += 1;
  return {
    shown: filter === "all" ? entries : entries.filter((entry) => entry.kind === filter),
    counts,
  };
}
