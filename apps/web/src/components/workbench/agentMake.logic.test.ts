import type { CampaignGenerationJob, CampaignPost } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildMakeEntries,
  filterMakeEntries,
  scopeMakeEntries,
  titleFromText,
} from "./agentMake.logic";
import type { MadeItem, TaskThread } from "./agentTasks.logic";

const ENV = "env-1";

const thread = (id: string, extra: { parent?: string; archived?: boolean; env?: string } = {}) =>
  ({
    environmentId: extra.env ?? ENV,
    id,
    title: `Title ${id}`,
    archivedAt: extra.archived ? "2026-10-24T00:00:00.000Z" : null,
    lineage: {
      parentThreadId: extra.parent ?? null,
      relationshipToParent: extra.parent ? "subagent" : null,
      rootThreadId: extra.parent ?? id,
    },
    pullRequests: [],
  }) as unknown as TaskThread;

const threads = [
  thread("agent:seo"),
  thread("helper", { parent: "agent:seo" }),
  thread("agent:ops"),
  thread("ordinary"),
  thread("old", { archived: true }),
  thread("elsewhere", { env: "env-2" }),
];
const owners = new Map([
  ["agent:seo", "seo"],
  ["agent:ops", "ops"],
  ["old", "seo"],
]);

const pr = (number: number, updatedAt: string, state = "open", agentId: string | null = "seo") =>
  ({
    key: `github.com/acme/site#${number}`,
    title: `Fix ${number}`,
    label: `PR #${number}`,
    url: `https://github.com/acme/site/pull/${number}`,
    repository: "acme/site",
    state,
    updatedAt,
    agentId,
    threadTitle: "Title agent:seo",
    open: { environmentId: ENV, threadId: "agent:seo" },
  }) satisfies MadeItem;

const job = (
  id: string,
  updatedAt: string,
  extra: Partial<CampaignGenerationJob> & { thread?: string } = {},
): CampaignGenerationJob => {
  const { thread: threadId = "helper", ...rest } = extra;
  return {
    id,
    clientId: "client",
    kind: "image",
    connector: "openrouter",
    model: "m",
    prompt: "A wedding cake on a marble table, soft light",
    options: {},
    status: "done",
    estimatedUsd: 0.04,
    estimateNote: "",
    resultPaths: ["media/cake-01.png"],
    requestedBy: { kind: "agent", threadId },
    sourceThreadId: threadId,
    createdAt: updatedAt,
    updatedAt,
    ...rest,
  } as CampaignGenerationJob;
};

const post = (
  id: string,
  updatedAt: string,
  extra: Partial<CampaignPost> & { thread?: string } = {},
): CampaignPost => {
  const { thread: threadId = "agent:ops", ...rest } = extra;
  return {
    id,
    campaignId: "launch",
    status: "needs-approval",
    platforms: ["instagram"],
    captions: { default: "Fall dates are open. Book your session today.", byPlatform: {} },
    mediaPaths: [],
    mediaUrls: [],
    sourceThreadId: threadId,
    uploadedMedia: {},
    createdBy: { kind: "agent", threadId },
    approval: null,
    publishResults: {},
    createdAt: updatedAt,
    updatedAt,
    ...rest,
  } as CampaignPost;
};

const build = (input: {
  pullRequests?: MadeItem[];
  jobs?: CampaignGenerationJob[];
  posts?: CampaignPost[];
}) =>
  buildMakeEntries({
    environmentId: ENV,
    threads,
    owners,
    directorAgentId: null,
    pullRequests: input.pullRequests ?? [],
    jobs: input.jobs ?? [],
    posts: input.posts ?? [],
    campaignNames: new Map([["launch", "Fall launch"]]),
  });

describe("buildMakeEntries", () => {
  it("mixes pull requests, media and posts, newest first, with their owner and thread", () => {
    const entries = build({
      pullRequests: [pr(7, "2026-10-24T09:00:00.000Z", "merged")],
      jobs: [job("j1", "2026-10-24T10:00:00.000Z")],
      posts: [post("p1", "2026-10-24T08:00:00.000Z")],
    });
    expect(
      entries.map((e) => [e.kind, e.title, e.detail, e.agentId, e.threadTitle, e.open.kind]),
    ).toEqual([
      [
        "media",
        "A wedding cake on a marble table, soft light",
        "Image · cake-01.png",
        "seo",
        "Title helper",
        "media",
      ],
      ["pull-request", "Fix 7", "PR #7 · Merged · acme/site", "seo", "Title agent:seo", "external"],
      [
        "post",
        "Fall dates are open. Book your session today.",
        "Post · Fall launch · Needs Approval",
        "ops",
        "Title agent:ops",
        "post",
      ],
    ]);
    expect(entries[0]?.open).toEqual({
      kind: "media",
      threadId: "helper",
      path: "media/cake-01.png",
    });
    expect(entries[2]?.open).toEqual({ kind: "post", campaignId: "launch", postId: "p1" });
  });

  it("keeps only finished agent media and agent posts from threads Tasks would show", () => {
    const at = "2026-10-24T10:00:00.000Z";
    const entries = build({
      jobs: [
        job("running", at, { status: "running", resultPaths: [] }),
        job("failed", at, { status: "failed" }),
        job("person", at, { requestedBy: { kind: "person" } }),
        job("archived", at, { thread: "old" }),
        job("other-env", at, { thread: "elsewhere" }),
        job("unknown-thread", at, { thread: "gone" }),
        job("kept", at, { kind: "video", resultPaths: ["out/reel.mp4"] }),
      ],
      posts: [
        post("by-person", at, { createdBy: { kind: "person" } }),
        post("archived", at, { thread: "old" }),
        post("kept-post", at, { title: "  Holiday   reel  " }),
      ],
    });
    expect(entries.map((e) => [e.key, e.title, e.detail])).toEqual([
      ["media:kept", "A wedding cake on a marble table, soft light", "Video · reel.mp4"],
      ["post:kept-post", "Holiday reel", "Post · Fall launch · Needs Approval"],
    ]);
  });

  it("names an ordinary thread's output with no agent, and falls back for empty text", () => {
    const entries = build({
      jobs: [job("j", "2026-10-24T10:00:00.000Z", { thread: "ordinary", prompt: "   " })],
      posts: [
        post("p", "2026-10-24T09:00:00.000Z", {
          thread: "ordinary",
          campaignId: "deleted",
          captions: { default: "", byPlatform: {} },
        }),
      ],
    });
    expect(entries.map((e) => [e.title, e.detail, e.agentId])).toEqual([
      ["cake-01.png", "Image · cake-01.png", null],
      ["Untitled post", "Post · Needs Approval", null],
    ]);
  });
});

describe("scopeMakeEntries and filterMakeEntries", () => {
  const entries = build({
    pullRequests: [
      pr(1, "2026-10-24T07:00:00.000Z"),
      pr(2, "2026-10-24T06:00:00.000Z", "closed", null),
    ],
    jobs: [job("j1", "2026-10-24T10:00:00.000Z"), job("j2", "2026-10-24T05:00:00.000Z")],
    posts: [post("p1", "2026-10-24T08:00:00.000Z")],
  });

  it("shows one channel's outputs, or every output for All channels", () => {
    expect(scopeMakeEntries(entries, null)).toHaveLength(5);
    expect(scopeMakeEntries(entries, "seo").map((e) => e.key)).toEqual([
      "media:j1",
      "pr:github.com/acme/site#1",
      "media:j2",
    ]);
    expect(scopeMakeEntries(entries, "ops").map((e) => e.key)).toEqual(["post:p1"]);
    expect(scopeMakeEntries(entries, "nobody")).toEqual([]);
  });

  it("filters by type and counts every type for the filter labels", () => {
    const media = filterMakeEntries(entries, "media");
    expect(media.shown.map((e) => e.key)).toEqual(["media:j1", "media:j2"]);
    expect(media.counts).toEqual({ all: 5, "pull-request": 2, media: 2, post: 1 });
    expect(filterMakeEntries(entries, "all").shown).toBe(entries);
    expect(filterMakeEntries(entries, "post").shown.map((e) => e.key)).toEqual(["post:p1"]);
    expect(filterMakeEntries([], "pull-request")).toEqual({
      shown: [],
      counts: { all: 0, "pull-request": 0, media: 0, post: 0 },
    });
  });
});

describe("titleFromText", () => {
  it("flattens to one line and cuts long text at a word", () => {
    expect(titleFromText("  a\n\nb  ")).toBe("a b");
    expect(titleFromText(" \n ")).toBeNull();
    const long = `${"word ".repeat(30)}end`;
    const title = titleFromText(long)!;
    expect(title.endsWith("word…")).toBe(true);
    expect(title.length).toBeLessThanOrEqual(81);
  });
});
