import {
  CommandId,
  MessageId,
  type ModelSelection,
  type ProviderInteractionMode,
  type RunId,
  type RuntimeMode,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";

import { resolveProviderInteractionMode } from "../../state/legacy-plan-mode";
import { CONTINUE_MESSAGE } from "./threadContinue";

export const MAX_VISIBLE_USAGE_LIMIT_FALLBACK_OPTIONS = 3;

export function buildUsageLimitFallbackContinueInput(input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly selection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly providers?: ReadonlyArray<
    Pick<ServerProvider, "instanceId" | "showInteractionModeToggle">
  > | null;
  readonly modelPinned?: boolean;
  readonly metadata: { readonly commandId: string; readonly messageId: string };
}) {
  const targetProvider = input.providers?.find(
    (provider) => provider.instanceId === input.selection.instanceId,
  );
  return {
    commandId: CommandId.make(input.metadata.commandId),
    creationSource: "mobile" as const,
    threadId: input.threadId,
    manualContinuationOfRunId: input.runId,
    message: {
      messageId: MessageId.make(input.metadata.messageId),
      role: "user" as const,
      text: CONTINUE_MESSAGE,
      attachments: [],
    },
    modelSelection: input.selection,
    ...(input.modelPinned !== undefined ? { modelPinned: input.modelPinned } : {}),
    runtimeMode: input.runtimeMode,
    interactionMode: resolveProviderInteractionMode(targetProvider, input.interactionMode),
    dispatchMode: "start" as const,
  };
}
