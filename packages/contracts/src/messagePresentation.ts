import type {
  OrchestrationV2Actor,
  OrchestrationV2CreationSource,
  OrchestrationV2MessagePresentation,
} from "./orchestrationV2.ts";

export interface MessagePresentationInput {
  readonly id?: string | undefined;
  readonly role: string;
  readonly text?: string | undefined;
  readonly runId?: string | null | undefined;
  readonly presentation?: OrchestrationV2MessagePresentation | undefined;
  readonly createdBy?: OrchestrationV2Actor | undefined;
  readonly creationSource?: OrchestrationV2CreationSource | undefined;
  readonly scheduledTaskId?: string | undefined;
  readonly delegatedCompletion?: { readonly parentRunId: string } | undefined;
  readonly notification?: { readonly source: { readonly kind: string } } | undefined;
}
export interface MessagePresentationContext {
  readonly runs?:
    | ReadonlyArray<{ readonly id: string; readonly userMessageId: string }>
    | undefined;
  readonly messages?: ReadonlyArray<MessagePresentationInput> | undefined;
}

/** Presentation never changes provider context. Missing provenance remains visible. */
export function resolveMessagePresentation(
  message: MessagePresentationInput,
  context: MessagePresentationContext = {},
): OrchestrationV2MessagePresentation {
  if (message.presentation !== undefined) return message.presentation;
  if (message.role === "user") {
    return message.createdBy === "agent" &&
      message.scheduledTaskId === undefined &&
      (message.creationSource === "mcp" ||
        message.delegatedCompletion !== undefined ||
        message.notification !== undefined)
      ? "activity"
      : "conversation";
  }
  if (message.role !== "assistant" || message.runId == null) return "conversation";
  // A human steer shares the original run id. Its answer must not inherit the
  // original internal trigger's visibility; ambiguous legacy ordering stays visible.
  if (
    context.messages?.some(
      (candidate) =>
        candidate.runId === message.runId &&
        candidate.role === "user" &&
        candidate.createdBy === "user",
    )
  )
    return "conversation";
  const run = context.runs?.find((run) => run.id === message.runId);
  const trigger = run && context.messages?.find((candidate) => candidate.id === run.userMessageId);
  return trigger?.role === "user" ? resolveMessagePresentation(trigger) : "conversation";
}
