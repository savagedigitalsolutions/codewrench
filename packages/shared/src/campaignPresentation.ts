import {
  type CampaignApprovalMode,
  type CampaignClient,
  type CampaignPlatform,
  type CampaignPost,
  type CampaignPostApproval,
  type CampaignPostStatus,
  type CampaignSummary,
} from "@t3tools/contracts";

import { copySorted } from "./Array.ts";
import { approvedByLabel, captionFor, effectiveMode } from "./campaignRules.ts";

/**
 * How campaigns read on screen, shared by the desktop and phone apps: status and mode names,
 * board columns, times in plain words and the one-line card summary. No React and no I/O.
 * (Hermes on the phone has no Array.prototype.toSorted, so sorting uses copySorted.)
 */

const BOARD_COLUMNS = [
  "draft",
  "needs-approval",
  "approved",
  "scheduled",
  "posted",
  "failed",
] as const;
export type BoardColumn = (typeof BOARD_COLUMNS)[number];

export const POST_STATUS_LABEL: Readonly<Record<CampaignPostStatus, string>> = {
  draft: "Draft",
  "needs-approval": "Needs Approval",
  approved: "Approved",
  scheduled: "Scheduled",
  publishing: "Publishing",
  posted: "Posted",
  failed: "Failed",
  rejected: "Rejected",
};

export const MODE_OPTIONS: ReadonlyArray<{
  readonly mode: CampaignApprovalMode;
  readonly label: string;
  readonly description: string;
}> = [
  {
    mode: "ask-first",
    label: "Ask Me First",
    description: "Every post waits here until an administrator approves it.",
  },
  {
    mode: "report-when-done",
    label: "Report When Done",
    description: "Posts go out on schedule and the agent tells you what it posted.",
  },
  {
    mode: "auto-publish",
    label: "Auto Publish",
    description: "Posts go out on schedule with no report beyond the log.",
  },
];

export const modeLabel = (mode: CampaignApprovalMode): string =>
  MODE_OPTIONS.find((option) => option.mode === mode)?.label ?? mode;

export const modeDescription = (mode: CampaignApprovalMode): string =>
  MODE_OPTIONS.find((option) => option.mode === mode)?.description ?? "";

/** Where a mode applies: a whole client, or one campaign that overrides its client. */
export type ModeScope = { readonly kind: "client" | "campaign"; readonly name: string };

/**
 * The confirmation for moving a client or campaign to a mode that lets posts go out without a
 * person approving each one. Ask Me First needs none: it only makes things stricter.
 */
export function modeChangeConfirmation(
  mode: CampaignApprovalMode,
  scope: ModeScope,
): { readonly title: string; readonly body: string; readonly confirmLabel: string } | null {
  if (mode === "ask-first") return null;
  const where = scope.kind === "client" ? `all of ${scope.name}'s campaigns` : `${scope.name}`;
  const report =
    mode === "report-when-done"
      ? "The agent will tell you what it posted afterwards."
      : "You will not be told beyond the publish log.";
  return {
    title: `Switch To ${modeLabel(mode)}?`,
    body: `From now on, posts an agent finishes for ${where} are approved by this setting and go out at their scheduled time, or right away when they have no time. Nobody will be asked first. ${report} Only an administrator can change this back.`,
    confirmLabel: `Switch To ${modeLabel(mode)}`,
  };
}

/** Which mode is in force for a campaign and whether it comes from the campaign itself. */
export function modeInForce(
  client: Pick<CampaignClient, "approvalMode"> | undefined,
  campaign: Pick<CampaignSummary, "approvalMode">,
): { readonly mode: CampaignApprovalMode; readonly overridden: boolean } {
  const mode = effectiveMode(client ?? { approvalMode: "ask-first" }, campaign);
  return { mode, overridden: campaign.approvalMode !== undefined };
}

// Columns

const timeValue = (iso: string | undefined): number | null => {
  if (iso === undefined) return null;
  const value = Date.parse(iso);
  return Number.isNaN(value) ? null : value;
};

/** Soonest first, posts without a time last, then the newest edit. */
const bySchedule = (a: CampaignPost, b: CampaignPost): number => {
  const left = timeValue(a.scheduledAt);
  const right = timeValue(b.scheduledAt);
  if (left !== null && right !== null && left !== right) return left - right;
  if (left !== null && right === null) return -1;
  if (left === null && right !== null) return 1;
  return byNewest(a, b);
};

const byNewest = (a: CampaignPost, b: CampaignPost): number =>
  (timeValue(b.updatedAt) ?? 0) - (timeValue(a.updatedAt) ?? 0);

export interface BoardGroups {
  readonly columns: ReadonlyArray<{
    readonly status: BoardColumn;
    readonly label: string;
    readonly posts: ReadonlyArray<CampaignPost>;
  }>;
  readonly rejected: ReadonlyArray<CampaignPost>;
}

/**
 * Posts into the board's columns. A post being sent right now sits with Scheduled, since it is
 * about to be Posted or Failed. Rejected posts are kept apart for the collapsed group.
 */
export function groupPostsByColumn(posts: ReadonlyArray<CampaignPost>): BoardGroups {
  const columnOf = (status: CampaignPostStatus): BoardColumn | null =>
    status === "rejected" ? null : status === "publishing" ? "scheduled" : status;
  const buckets = new Map<BoardColumn, CampaignPost[]>(BOARD_COLUMNS.map((c) => [c, []]));
  const rejected: CampaignPost[] = [];
  for (const post of posts) {
    const column = columnOf(post.status);
    if (column === null) rejected.push(post);
    else buckets.get(column)?.push(post);
  }
  return {
    columns: BOARD_COLUMNS.map((status) => {
      const list = buckets.get(status) ?? [];
      const ordered =
        status === "approved" || status === "scheduled"
          ? copySorted(list, bySchedule)
          : copySorted(list, byNewest);
      return { status, label: POST_STATUS_LABEL[status], posts: ordered };
    }),
    rejected: copySorted(rejected, byNewest),
  };
}

// Time

const dayNumber = (date: Date, timeZone: string | undefined): number => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
  }).formatToParts(date);
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return Date.UTC(part("year"), part("month") - 1, part("day")) / 86_400_000;
};

/**
 * A time in plain words: "Tomorrow 9:00 AM", "Friday 2:30 PM" within the next week, otherwise
 * the date. `timeZone` and `locale` are for tests; the screens use the person's own.
 */
export function formatPostTime(
  iso: string | undefined,
  now: Date,
  options: { readonly timeZone?: string; readonly locale?: string } = {},
): string | null {
  if (iso === undefined) return null;
  // @effect-diagnostics-next-line globalDate:off -- a stored ISO time read for display in the viewer's zone.
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  const { timeZone, locale } = options;
  const clock = new Intl.DateTimeFormat(locale, {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
  }).format(at);
  const diff = dayNumber(at, timeZone) - dayNumber(now, timeZone);
  if (diff === 0) return `Today ${clock}`;
  if (diff === 1) return `Tomorrow ${clock}`;
  if (diff === -1) return `Yesterday ${clock}`;
  if (diff > 1 && diff < 7) {
    return `${new Intl.DateTimeFormat(locale, { timeZone, weekday: "long" }).format(at)} ${clock}`;
  }
  const sameYear =
    new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric" }).format(at) ===
    new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric" }).format(now);
  const date = new Intl.DateTimeFormat(locale, {
    timeZone,
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  }).format(at);
  return `${date}, ${clock}`;
}

// Cards

const PLATFORM_SHORT_LABEL: Readonly<Record<CampaignPlatform, string>> = {
  instagram: "Instagram",
  facebook: "Facebook",
  linkedin: "LinkedIn",
  tiktok: "TikTok",
  youtube: "YouTube",
  gbp: "Google",
  pinterest: "Pinterest",
};

const CAPTION_EXCERPT_MAX = 120;

/** The caption people read on a card: the default, else the first platform's own, trimmed. */
export function captionExcerpt(post: Pick<CampaignPost, "captions" | "platforms">): string {
  const first = post.platforms[0];
  const source =
    post.captions.default.trim() !== ""
      ? post.captions.default
      : first !== undefined
        ? captionFor(post, first)
        : "";
  const flat = source.replace(/\s+/g, " ").trim();
  return flat.length > CAPTION_EXCERPT_MAX ? `${flat.slice(0, CAPTION_EXCERPT_MAX - 1)}…` : flat;
}

/** Who approved a post, in words. Null when nobody has. */
export function approvalLine(approval: CampaignPostApproval): string | null {
  const who = approvedByLabel(approval);
  if (who === "none") return null;
  if (who === "person") return "Approved by a person";
  const mode = approval !== null && approval.by === "mode" ? approval.mode : null;
  return mode === null ? null : `Approved by the ${modeLabel(mode)} setting`;
}

export const creatorLine = (post: Pick<CampaignPost, "createdBy">): string =>
  post.createdBy.kind === "agent" ? "Drafted by an agent" : "Written by a person";

export interface CardSummary {
  readonly caption: string;
  readonly platforms: ReadonlyArray<string>;
  readonly mediaCount: number;
  readonly time: string | null;
  readonly creator: string;
  /** Only for posts that were approved at some point and are still on their way or done. */
  readonly approval: string | null;
}

const SHOWS_APPROVAL: ReadonlySet<CampaignPostStatus> = new Set([
  "approved",
  "scheduled",
  "publishing",
  "posted",
]);

export function cardSummary(post: CampaignPost, now: Date): CardSummary {
  return {
    caption: captionExcerpt(post),
    platforms: post.platforms.map((platform) => PLATFORM_SHORT_LABEL[platform]),
    mediaCount: post.mediaPaths.length + post.mediaUrls.length,
    time: formatPostTime(post.scheduledAt, now),
    creator: creatorLine(post),
    approval: SHOWS_APPROVAL.has(post.status) ? approvalLine(post.approval) : null,
  };
}

/** The one line under a card's caption, e.g. "Instagram, Facebook · 2 files · Tomorrow 9:00 AM". */
export function cardSummaryLine(summary: CardSummary): string {
  const parts = [
    summary.platforms.length > 0 ? summary.platforms.join(", ") : "No platform yet",
    summary.mediaCount === 0
      ? null
      : `${summary.mediaCount} ${summary.mediaCount === 1 ? "file" : "files"}`,
    summary.time,
  ];
  return parts.filter((part): part is string => part !== null).join(" · ");
}

export const needsApprovalCount = (campaign: Pick<CampaignSummary, "postCounts">): number =>
  campaign.postCounts["needs-approval"] ?? 0;
