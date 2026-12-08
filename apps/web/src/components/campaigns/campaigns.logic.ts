import {
  CAMPAIGN_PLATFORM_LABELS,
  ThreadId,
  type CampaignApprovalMode,
  type CampaignClient,
  type CampaignPlatform,
  type CampaignPost,
  type CampaignPostStatus,
  type CampaignPostUpsertInput,
} from "@t3tools/contracts";
import { modeLabel } from "@t3tools/shared/campaignPresentation";
import { statusAfterEdit, validateCampaignPost } from "@t3tools/shared/campaignRules";

/**
 * What the campaigns screens decide, with no React and no I/O: which buttons a post gets and how
 * a failure is worded. How posts read on screen (columns, times, card summaries) is shared with
 * the phone in `@t3tools/shared/campaignPresentation` and re-exported here. The rules about who
 * may move a post live in `@t3tools/shared/campaignRules`; these helpers only ask them.
 */

export * from "@t3tools/shared/campaignPresentation";

/** An ISO time as the value a `datetime-local` input wants, in the person's own zone. */
export function isoToLocalInput(iso: string | undefined): string {
  if (iso === undefined) return "";
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/** The reverse: a `datetime-local` value as an ISO time, or null when it is empty or not a time. */
export function localInputToIso(value: string): string | null {
  if (value.trim() === "") return null;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
}

// Actions

export type PostAction =
  | "submit"
  | "approve"
  | "requestChanges"
  | "reject"
  | "publishNow"
  | "retry"
  | "delete";

export interface PostActionState {
  readonly action: PostAction;
  readonly label: string;
  readonly enabled: boolean;
  /** Why it is off, when it is. */
  readonly reason?: string;
  /** Asks first, because it cannot be undone or sends something out. */
  readonly confirm: boolean;
  readonly destructive: boolean;
}

const ADMIN_ONLY = "Only an administrator can do this.";

const ACTION_LABEL: Readonly<Record<PostAction, string>> = {
  submit: "Submit For Approval",
  approve: "Approve",
  requestChanges: "Request Changes",
  reject: "Reject",
  publishNow: "Publish Now",
  retry: "Retry",
  delete: "Delete",
};

/** Which actions each status offers, in the order they are shown. */
const ACTIONS_BY_STATUS: Readonly<Record<CampaignPostStatus, ReadonlyArray<PostAction>>> = {
  draft: ["submit", "approve", "delete"],
  "needs-approval": ["approve", "requestChanges", "reject", "publishNow", "delete"],
  approved: ["publishNow", "requestChanges", "reject", "delete"],
  scheduled: ["publishNow", "requestChanges", "reject", "delete"],
  publishing: [],
  posted: ["delete"],
  failed: ["retry", "requestChanges", "reject", "delete"],
  rejected: ["delete"],
};

/**
 * The buttons a post gets. Everything except Submit needs an administrator, and the list is cut to
 * what the server will accept for the status, so a button never leads to a refusal that the rules
 * could have told the person about first. A person's Submit under a mode that publishes on its own
 * would approve the post, so it is left to administrators there.
 */
export function availablePostActions(
  post: Pick<CampaignPost, "status">,
  context: {
    readonly isAdministrator: boolean;
    readonly mode: CampaignApprovalMode;
    /** Problems found by `validateCampaignPost`; they block approving and publishing. */
    readonly problems?: ReadonlyArray<string>;
  },
): PostActionState[] {
  const problems = context.problems ?? [];
  return ACTIONS_BY_STATUS[post.status].map((action) => {
    let reason: string | undefined;
    if (action === "submit") {
      if (context.mode !== "ask-first" && !context.isAdministrator) {
        reason = "This campaign publishes on its own, so only an administrator can submit.";
      } else if (problems.length > 0) reason = "Fix the problems listed first.";
    } else if (!context.isAdministrator) {
      reason = ADMIN_ONLY;
    } else if ((action === "approve" || action === "publishNow") && problems.length > 0) {
      reason = "Fix the problems listed first.";
    }
    return {
      action,
      label: ACTION_LABEL[action],
      enabled: reason === undefined,
      ...(reason === undefined ? {} : { reason }),
      confirm: action === "publishNow" || action === "reject" || action === "delete",
      destructive: action === "reject" || action === "delete",
    };
  });
}

/** Whether the content fields can be edited. An edit returns the post to Draft. */
export const canEditPost = (status: CampaignPostStatus): boolean =>
  (status === "draft" || status === "needs-approval") && statusAfterEdit(status, "person") !== null;

/** The sentence a confirmation shows for an action that asks first. */
export function confirmationText(
  action: PostAction,
  mode: CampaignApprovalMode,
  connector: "export" | "marketing-engine",
): { readonly title: string; readonly body: string; readonly confirmLabel: string } | null {
  switch (action) {
    case "publishNow":
      return {
        title: "Publish This Post Now?",
        body:
          connector === "export"
            ? "The post is approved and saved as a folder you can post by hand."
            : `The post is approved and sent to every platform it lists as soon as publishing allows. This cannot be undone. The campaign is on ${modeLabel(mode)}.`,
        confirmLabel: "Publish Now",
      };
    case "reject":
      return {
        title: "Reject This Post?",
        body: "It moves to Rejected and will not go out. You can open it later and edit it to start again.",
        confirmLabel: "Reject",
      };
    case "delete":
      return {
        title: "Delete This Post?",
        body: "The post, its captions and its publish log are removed. This cannot be undone.",
        confirmLabel: "Delete",
      };
    default:
      return null;
  }
}

// Problems

export function postProblems(
  post: Pick<
    CampaignPost,
    | "platforms"
    | "captions"
    | "mediaPaths"
    | "mediaUrls"
    | "title"
    | "destinationUrl"
    | "scheduledAt"
  >,
  client: Pick<CampaignClient, "doNotSay"> | undefined,
): string[] {
  return validateCampaignPost(post, { doNotSay: client?.doNotSay ?? [] }).map(capitalise);
}

/** The rules name platforms in lower case ("instagram needs..."); say them the way people do. */
function capitalise(problem: string): string {
  let text = problem;
  for (const [id, label] of Object.entries(CAMPAIGN_PLATFORM_LABELS)) {
    text = text.replace(new RegExp(`\\b${id}\\b`, "g"), label);
  }
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// Failures

const AUTHORIZATION_MESSAGE =
  "Only an administrator can do this. Sign in as an administrator, or ask the person who runs this CodeWrench.";
const FALLBACK_MESSAGE = "Could not reach campaigns. Check your connection and try again.";

/**
 * A failure from `campaigns.mutate` or `campaigns.subscribe` in words for the person. The server
 * already writes its refusals for people, so those are shown as sent; anything else gets a
 * general sentence rather than a technical one.
 */
export function campaignFailureMessage(error: unknown): string {
  if (typeof error !== "object" || error === null) return FALLBACK_MESSAGE;
  const { _tag, reason, message } = error as {
    _tag?: unknown;
    reason?: unknown;
    message?: unknown;
  };
  const text = typeof message === "string" ? message.trim() : "";
  if (_tag === "EnvironmentAuthorizationError") return AUTHORIZATION_MESSAGE;
  if (_tag === "CampaignError") {
    switch (reason) {
      case "not_found":
        return text || "That no longer exists. It may have been deleted on another device.";
      case "invalid":
      case "not_allowed":
      case "conflict":
        return text || "The server did not accept that. Check it and try again.";
      case "storage":
        return "The server could not save this. Try again.";
      case "unavailable":
        return text || "Publishing is not available right now. Try again later.";
      default:
        return FALLBACK_MESSAGE;
    }
  }
  if (_tag === "EnvironmentRpcUnavailableError") {
    return "This environment is not connected right now. Reconnect and try again.";
  }
  return FALLBACK_MESSAGE;
}

// Forms

/** One phrase per line, blanks dropped, repeats (ignoring case) dropped. */
export function parseDoNotSay(text: string): string[] {
  const seen = new Set<string>();
  const phrases: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const phrase = line.trim();
    const key = phrase.toLowerCase();
    if (phrase === "" || seen.has(key)) continue;
    seen.add(key);
    phrases.push(phrase);
  }
  return phrases;
}

export const formatDoNotSay = (phrases: ReadonlyArray<string>): string => phrases.join("\n");

/** A monthly spend cap typed in dollars. Empty means no cap. */
export function parseSpendCap(
  text: string,
): { readonly ok: true; readonly value: number | null } | { readonly ok: false } {
  const trimmed = text.trim().replace(/^\$/, "");
  if (trimmed === "") return { ok: true, value: null };
  const value = Number(trimmed);
  return Number.isFinite(value) && value >= 0 ? { ok: true, value } : { ok: false };
}

export type MediaEntry =
  | { readonly kind: "path"; readonly value: string }
  | { readonly kind: "url"; readonly value: string }
  | { readonly kind: "invalid"; readonly message: string };

/** A media entry typed or pasted: an https link, or a path inside the thread's folder. */
export function parseMediaEntry(text: string): MediaEntry {
  const value = text.trim();
  if (value === "") return { kind: "invalid", message: "Type a file path or paste a link." };
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      if (url.protocol === "https:" || url.protocol === "http:") return { kind: "url", value };
    } catch {
      // Falls through to the message below.
    }
    return { kind: "invalid", message: "Links must start with https://." };
  }
  if (
    value.startsWith("/") ||
    value.startsWith("\\") ||
    /^[A-Za-z]:/.test(value) ||
    value.split(/[\\/]/).includes("..")
  ) {
    return {
      kind: "invalid",
      message: "Use a path inside the project folder, like campaigns/launch/reel.mp4.",
    };
  }
  return { kind: "path", value };
}

const IMAGE_EXTENSION = /\.(png|jpe?g|gif|webp|avif|bmp)(\?.*)?$/i;
const VIDEO_EXTENSION = /\.(mp4|mov|m4v|webm|mkv|avi)(\?.*)?$/i;

export const isImageName = (name: string): boolean => IMAGE_EXTENSION.test(name);
export const isVideoName = (name: string): boolean => VIDEO_EXTENSION.test(name);

export interface PostForm {
  readonly platforms: ReadonlyArray<CampaignPlatform>;
  readonly defaultCaption: string;
  readonly platformCaptions: Readonly<Record<string, string>>;
  readonly scheduledAt: string;
  readonly title: string;
  readonly destinationUrl: string;
  readonly mediaPaths: ReadonlyArray<string>;
  readonly mediaUrls: ReadonlyArray<string>;
}

export const postToForm = (post: CampaignPost): PostForm => ({
  platforms: post.platforms,
  defaultCaption: post.captions.default,
  platformCaptions: post.captions.byPlatform,
  scheduledAt: isoToLocalInput(post.scheduledAt),
  title: post.title ?? "",
  destinationUrl: post.destinationUrl ?? "",
  mediaPaths: post.mediaPaths,
  mediaUrls: post.mediaUrls,
});

export const emptyPostForm: PostForm = {
  platforms: [],
  defaultCaption: "",
  platformCaptions: {},
  scheduledAt: "",
  title: "",
  destinationUrl: "",
  mediaPaths: [],
  mediaUrls: [],
};

/** A form read as the post it would make, for the same checks the server runs. */
export function formToPostContent(
  form: PostForm,
): Pick<
  CampaignPost,
  "platforms" | "captions" | "mediaPaths" | "mediaUrls" | "title" | "destinationUrl" | "scheduledAt"
> {
  const byPlatform = Object.fromEntries(
    Object.entries(form.platformCaptions).filter(
      ([platform, caption]) =>
        form.platforms.includes(platform as CampaignPlatform) && caption.trim() !== "",
    ),
  );
  const scheduledAt = localInputToIso(form.scheduledAt);
  return {
    platforms: form.platforms,
    captions: { default: form.defaultCaption, byPlatform },
    mediaPaths: form.mediaPaths,
    mediaUrls: form.mediaUrls,
    ...(form.title.trim() === "" ? {} : { title: form.title.trim() }),
    ...(form.destinationUrl.trim() === "" ? {} : { destinationUrl: form.destinationUrl.trim() }),
    // A time that is typed but not a time is kept so the rules can say so.
    ...(scheduledAt !== null
      ? { scheduledAt }
      : form.scheduledAt.trim() === ""
        ? {}
        : { scheduledAt: "invalid" }),
  };
}

/** The save call for a form: the same fields every time, with empty ones sent as "clear". */
export function formToSaveInput(
  form: PostForm,
  target: {
    readonly campaignId: string;
    readonly postId?: string;
    /** Only for a new post: the thread whose folder holds its files. */
    readonly sourceThreadId?: string;
  },
): CampaignPostUpsertInput {
  const content = formToPostContent(form);
  return {
    ...(target.postId === undefined ? {} : { id: target.postId }),
    campaignId: target.campaignId,
    platforms: content.platforms,
    captions: content.captions,
    mediaPaths: content.mediaPaths,
    mediaUrls: content.mediaUrls,
    title: content.title ?? null,
    destinationUrl: content.destinationUrl ?? null,
    scheduledAt: localInputToIso(form.scheduledAt),
    ...(target.sourceThreadId === undefined
      ? {}
      : { sourceThreadId: ThreadId.make(target.sourceThreadId) }),
  };
}

/** Whether the form differs from the saved post, so Save is only offered for a real change. */
export function formIsChanged(form: PostForm, post: CampaignPost): boolean {
  const saved = formToPostContent(postToForm(post));
  const current = formToPostContent(form);
  return JSON.stringify(saved) !== JSON.stringify(current);
}

/** What to ask an agent when a campaign has no posts. Copied, not sent. */
export function draftRequestText(clientName: string, campaignName: string): string {
  return `Please draft three posts for the "${campaignName}" campaign for ${clientName}. Use your campaign tools to save each one as a draft with captions, platforms and a proposed time, then submit them for approval.`;
}
