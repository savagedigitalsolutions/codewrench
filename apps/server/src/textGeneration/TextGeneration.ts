import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type {
  BranchNamingOptions,
  ChatAttachment,
  ModelSelection,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { TextGenerationError } from "@t3tools/contracts";

import * as ProviderInstanceRegistry from "../provider/Services/ProviderInstanceRegistry.ts";
import type { ProviderInstance } from "../provider/ProviderDriver.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as ThreadTitleLinks from "./ThreadTitleLinks.ts";
import type { TextGenerationPolicy } from "./TextGenerationPolicy.ts";

export interface CommitMessageGenerationInput {
  cwd: string;
  branch: string | null;
  stagedSummary: string;
  stagedPatch: string;
  /** When true, the model also returns a semantic branch name for the change. */
  includeBranch?: boolean;
  policy?: TextGenerationPolicy | undefined;
  /** What model and provider to use for generation. */
  modelSelection: ModelSelection;
}

export interface CommitMessageGenerationResult {
  subject: string;
  body: string;
  /** Only present when `includeBranch` was set on the input. */
  branch?: string | undefined;
}

export interface PrContentGenerationInput {
  cwd: string;
  baseBranch: string;
  headBranch: string;
  commitSummary: string;
  diffSummary: string;
  diffPatch: string;
  changeRequestTemplate?: string | undefined;
  policy?: TextGenerationPolicy | undefined;
  /** What model and provider to use for generation. */
  modelSelection: ModelSelection;
}

export interface PrContentGenerationResult {
  title: string;
  body: string;
}

export interface BranchNameGenerationInput {
  naming?: BranchNamingOptions | undefined;
  cwd: string;
  message: string;
  attachments?: ReadonlyArray<ChatAttachment> | undefined;
  /** What model and provider to use for generation. */
  modelSelection: ModelSelection;
}

export interface BranchNameGenerationResult {
  branch: string;
}

export interface ThreadTitleGenerationInput {
  linkedContext?: string | undefined;
  cwd: string;
  message: string;
  /** Present when replacing an existing title from the current thread history. */
  previousTitle?: string | undefined;
  attachments?: ReadonlyArray<ChatAttachment> | undefined;
  /** What model and provider to use for generation. */
  modelSelection: ModelSelection;
}

export interface ThreadTitleGenerationResult {
  title: string;
  needsRefinement?: boolean | undefined;
}

export interface ReplySuggestionGenerationInput {
  cwd: string;
  /** The user's latest message, already bounded by the caller. */
  lastUserMessage: string;
  /** The end of the assistant's latest reply, already bounded by the caller. */
  assistantTail: string;
  /** Earlier messages from the user, oldest first, as samples of how they write. */
  recentUserMessages: ReadonlyArray<string>;
  /** What model and provider to use for generation. */
  modelSelection: ModelSelection;
}

export interface ReplySuggestionGenerationResult {
  /** One short reply in the user's voice, or null when nothing useful follows. */
  reply: string | null;
}

export interface StopCheckMatch {
  readonly rule: string;
  readonly evidence: string;
}

export interface StopCheckReviewInput {
  cwd: string;
  title: string;
  spec: string;
  /** Every stop-check match on the job: the rule in plain words and the words that tripped it. */
  matches: ReadonlyArray<StopCheckMatch>;
  /** Active board + lane standing rules approved by Owner (trusted preferences, never override hard stops). */
  standingRules?: ReadonlyArray<string>;
  modelSelection: ModelSelection;
}

export interface StopCheckReviewResult {
  verdict: "clear" | "stop";
  /** One plain sentence naming what the job does. */
  reason: string;
}

export interface CallAnswerInput {
  /** What the model is told to be, and how it must reply. */
  readonly system: string;
  /** What was said, and the details needed to answer it. */
  readonly user: string;
  readonly modelSelection: ModelSelection;
}

/**
 * TextGeneration - Service tag for commit and change request text generation.
 */
export class TextGeneration extends Context.Service<
  TextGeneration,
  {
    /**
     * Generate a commit message from staged change context.
     */
    readonly generateCommitMessage: (
      input: CommitMessageGenerationInput,
    ) => Effect.Effect<CommitMessageGenerationResult, TextGenerationError>;

    /**
     * Generate change request title/body from branch and diff context.
     */
    readonly generatePrContent: (
      input: PrContentGenerationInput,
    ) => Effect.Effect<PrContentGenerationResult, TextGenerationError>;

    /**
     * Generate a concise branch name from a user message.
     */
    readonly generateBranchName: (
      input: BranchNameGenerationInput,
    ) => Effect.Effect<BranchNameGenerationResult, TextGenerationError>;

    /** Generate a concise thread title from a first message or thread history. */
    readonly generateThreadTitle: (
      input: ThreadTitleGenerationInput,
    ) => Effect.Effect<ThreadTitleGenerationResult, TextGenerationError>;

    /** Predict the user's next short reply after an assistant turn, or nothing. */
    readonly generateReplySuggestion: (
      input: ReplySuggestionGenerationInput,
    ) => Effect.Effect<ReplySuggestionGenerationResult, TextGenerationError>;

    /**
     * Second read on a Director job the stop check flagged: does it plainly send, buy, delete or
     * change nothing owner-only? Optional on providers; the service fails when the chosen one lacks it.
     */
    readonly reviewStopCheck?: (
      input: StopCheckReviewInput,
    ) => Effect.Effect<StopCheckReviewResult, TextGenerationError>;

    /**
     * Answers one spoken turn of a Director call, with no tools and nothing kept. Only providers
     * that can promise both have it. The reply is the model's own text, unchecked: the caller
     * parses it. Reached through the provider instance picked on the call screen, never through
     * the service, so no default can ever stand in for that choice.
     */
    readonly answerCall?: (
      input: CallAnswerInput,
    ) => Effect.Effect<{ readonly reply: string }, TextGenerationError>;
  }
>()("t3/textGeneration/TextGeneration") {}

type TextGenerationOp =
  | "generateCommitMessage"
  | "generatePrContent"
  | "generateBranchName"
  | "generateThreadTitle"
  | "generateReplySuggestion"
  | "reviewStopCheck";

const resolveInstance = (
  registry: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"],
  operation: TextGenerationOp,
  instanceId: ProviderInstanceId,
): Effect.Effect<ProviderInstance["textGeneration"], TextGenerationError> =>
  registry.getInstance(instanceId).pipe(
    Effect.flatMap((instance) =>
      instance
        ? Effect.succeed(instance.textGeneration)
        : Effect.fail(
            new TextGenerationError({
              operation,
              detail: `No provider instance registered for id '${instanceId}'.`,
            }),
          ),
    ),
  );

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const sourceControl = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  return TextGeneration.of({
    generateCommitMessage: (input) =>
      resolveInstance(registry, "generateCommitMessage", input.modelSelection.instanceId).pipe(
        Effect.flatMap((textGeneration) => textGeneration.generateCommitMessage(input)),
      ),
    generatePrContent: (input) =>
      resolveInstance(registry, "generatePrContent", input.modelSelection.instanceId).pipe(
        Effect.flatMap((textGeneration) => textGeneration.generatePrContent(input)),
      ),
    generateBranchName: (input) =>
      resolveInstance(registry, "generateBranchName", input.modelSelection.instanceId).pipe(
        Effect.flatMap((textGeneration) => textGeneration.generateBranchName(input)),
      ),
    generateThreadTitle: (input) =>
      resolveInstance(registry, "generateThreadTitle", input.modelSelection.instanceId).pipe(
        Effect.flatMap((textGeneration) =>
          Effect.gen(function* () {
            const linkedContext =
              input.linkedContext ??
              (yield* ThreadTitleLinks.resolveThreadTitleLinks(input).pipe(
                Effect.provideService(
                  SourceControlProviderRegistry.SourceControlProviderRegistry,
                  sourceControl,
                ),
              ));
            return yield* textGeneration.generateThreadTitle({ ...input, linkedContext });
          }),
        ),
      ),
    generateReplySuggestion: (input) =>
      resolveInstance(registry, "generateReplySuggestion", input.modelSelection.instanceId).pipe(
        Effect.flatMap((textGeneration) => textGeneration.generateReplySuggestion(input)),
      ),
    reviewStopCheck: (input) =>
      resolveInstance(registry, "reviewStopCheck", input.modelSelection.instanceId).pipe(
        Effect.flatMap((textGeneration) =>
          textGeneration.reviewStopCheck
            ? textGeneration.reviewStopCheck(input)
            : Effect.fail(
                new TextGenerationError({
                  operation: "reviewStopCheck",
                  detail: `Provider instance '${input.modelSelection.instanceId}' cannot review stop checks.`,
                }),
              ),
        ),
      ),
  });
});

export const layer = Layer.effect(TextGeneration, make);
