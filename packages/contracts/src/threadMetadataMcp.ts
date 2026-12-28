import * as Schema from "effect/Schema";

import {
  CommandId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ThreadLinkedPullRequest } from "./threadPullRequest.ts";
import { ThreadTitleRegeneration } from "./threadTitle.ts";

function hasOnlyPairedSurrogates(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const nextCodeUnit = value.charCodeAt(index + 1);
      if (index + 1 >= value.length || nextCodeUnit < 0xdc00 || nextCodeUnit > 0xdfff) {
        return false;
      }
      index += 1;
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

const ThreadMetadataTitle = TrimmedNonEmptyString.check(Schema.isMaxLength(512)).annotate({
  description: "New concise display title. Required only when action is rename.",
});

const ThreadMetadataClientRequestId = TrimmedNonEmptyString.check(Schema.isMaxLength(256))
  .check(
    Schema.makeFilter((value) =>
      hasOnlyPairedSurrogates(value)
        ? true
        : "clientRequestId must contain valid paired Unicode surrogates.",
    ),
  )
  .annotate({ description: "Stable idempotency key to reuse when retrying this mutation." });

const ThreadMetadataMcpPullRequestUrl = TrimmedNonEmptyString.check(
  Schema.makeFilter((value) =>
    isHttpUrl(value) ? true : "Pull request URL must be a well-formed HTTP(S) URL.",
  ),
).annotate({
  description: "Canonical HTTP(S) pull request URL, including self-hosted repository URLs.",
});

export const ThreadMetadataMcpAction = Schema.Literals([
  "rename",
  "regenerate_title",
  "link_pull_request",
  "unlink_pull_request",
  "move_project",
]).annotate({
  description:
    "Metadata mutation: rename, regenerate_title, link_pull_request, unlink_pull_request, or move_project.",
});
export type ThreadMetadataMcpAction = typeof ThreadMetadataMcpAction.Type;

export const ThreadMetadataMcpPullRequest = Schema.Struct({
  repository: TrimmedNonEmptyString.annotate({
    description: "Repository name as owner/name.",
  }),
  number: PositiveInt.annotate({ description: "Pull request number." }),
  url: ThreadMetadataMcpPullRequestUrl,
});
export type ThreadMetadataMcpPullRequest = typeof ThreadMetadataMcpPullRequest.Type;

export const ThreadMetadataMcpUpdateInput = Schema.Struct({
  threadId: Schema.optional(ThreadId).annotate({
    description: "Thread in the calling project. Omit to update the calling thread.",
  }),
  action: ThreadMetadataMcpAction,
  title: Schema.optional(ThreadMetadataTitle),
  pullRequest: Schema.optional(ThreadMetadataMcpPullRequest).annotate({
    description: "Pull request to link. Required only when action is link_pull_request.",
  }),
  projectId: Schema.optional(ProjectId).annotate({
    description: "Target project id. Required only when action is move_project.",
  }),
  clientRequestId: Schema.optional(ThreadMetadataClientRequestId),
}).check(
  Schema.makeFilter((input) => {
    switch (input.action) {
      case "rename":
        return input.title !== undefined &&
          input.pullRequest === undefined &&
          input.projectId === undefined
          ? true
          : "rename requires title and does not accept pullRequest or projectId.";
      case "link_pull_request":
        return input.pullRequest !== undefined &&
          input.title === undefined &&
          input.projectId === undefined
          ? true
          : "link_pull_request requires pullRequest and does not accept title or projectId.";
      case "move_project":
        return input.projectId !== undefined &&
          input.title === undefined &&
          input.pullRequest === undefined
          ? true
          : "move_project requires projectId and does not accept title or pullRequest.";
      case "regenerate_title":
      case "unlink_pull_request":
        return input.title === undefined &&
          input.pullRequest === undefined &&
          input.projectId === undefined
          ? true
          : `${input.action} does not accept title, pullRequest, or projectId.`;
    }
  }),
);
export type ThreadMetadataMcpUpdateInput = typeof ThreadMetadataMcpUpdateInput.Type;

export const ThreadMetadataMcpUpdateResult = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  action: ThreadMetadataMcpAction,
  commandId: CommandId,
  sequence: NonNegativeInt,
  title: Schema.String,
  titleRegeneration: Schema.NullOr(ThreadTitleRegeneration),
  linkedPullRequest: Schema.NullOr(ThreadLinkedPullRequest),
  updatedAt: IsoDateTime,
});
export type ThreadMetadataMcpUpdateResult = typeof ThreadMetadataMcpUpdateResult.Type;

const AskUserOption = Schema.Struct({
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  description: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(300))),
});

const AskUserQuestion = Schema.Struct({
  question: TrimmedNonEmptyString.check(Schema.isMaxLength(2000)).annotate({
    description: "The question, complete enough to answer without reading the conversation.",
  }),
  header: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(40))).annotate({
    description: "A short label for the question, such as 'Avatar'.",
  }),
  options: Schema.optional(Schema.Array(AskUserOption).check(Schema.isMaxLength(6))).annotate({
    description: "Choices to offer. The user can always type their own answer instead.",
  }),
  multiSelect: Schema.optional(Schema.Boolean),
});

export const AskUserMcpInput = Schema.Struct({
  questions: Schema.Array(AskUserQuestion).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
  clientRequestId: Schema.optional(ThreadMetadataClientRequestId),
});
export type AskUserMcpInput = typeof AskUserMcpInput.Type;

export const AskUserMcpResult = Schema.Struct({
  threadId: ThreadId,
  requestId: TrimmedNonEmptyString,
  status: Schema.Literal("asked"),
});
export type AskUserMcpResult = typeof AskUserMcpResult.Type;
