import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { CommandId, MessageId, type EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { makeTurnCommandMetadata } from "../../lib/commandMetadata";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSelectedThreadProjection } from "../../state/use-thread-detail";
import { CONTINUE_MESSAGE, continueRunTarget } from "./threadContinue";

/**
 * Above the composer when the latest run stopped or failed: why, and Continue, which picks the
 * same run back up the way the web's Continue does. The server refuses a stale or doubled tap.
 */
export function ThreadContinueCard({
  thread,
  environmentId,
}: {
  thread: EnvironmentThreadShell;
  environmentId: EnvironmentId;
}) {
  const projection = useSelectedThreadProjection();
  const startTurn = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const runs = projection?.projection.runs ?? [];
  const target = continueRunTarget(runs, thread, projection?.projection.turnItems ?? []);
  if (target === null) return null;
  const projectionThread = projection?.projection.thread;
  async function continueRun() {
    if (!target?.run || projectionThread === undefined) return;
    setPending(true);
    setError(null);
    const metadata = makeTurnCommandMetadata();
    try {
      const result = await startTurn({
        environmentId,
        input: {
          commandId: CommandId.make(metadata.commandId),
          creationSource: "mobile",
          threadId: thread.id,
          manualContinuationOfRunId: target.run.id,
          message: {
            messageId: MessageId.make(metadata.messageId),
            role: "user",
            text: CONTINUE_MESSAGE,
            attachments: [],
          },
          modelSelection: projectionThread.modelSelection,
          runtimeMode: projectionThread.runtimeMode,
          interactionMode: projectionThread.interactionMode,
          dispatchMode: "start",
        },
      });
      if (result._tag === "Failure") throw Cause.squash(result.cause);
    } catch (cause) {
      setError(
        cause instanceof Error && cause.message.trim()
          ? cause.message
          : "Could not continue. Check the connection and try again.",
      );
    } finally {
      setPending(false);
    }
  }
  return (
    <View className="mx-3 mb-2 gap-2 rounded-xl border border-warning-foreground/25 bg-background p-3">
      <Text className="text-sm text-warning-foreground">{target.reason}</Text>
      {target.run ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Continue: ${target.reason}`}
          disabled={pending || projectionThread === undefined}
          onPress={() => void continueRun()}
          className="self-start rounded-lg bg-subtle px-3 py-2 active:opacity-70"
        >
          <Text className="text-sm text-foreground">{pending ? "Continuing…" : "Continue"}</Text>
        </Pressable>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" className="text-sm text-destructive">
          {error}
        </Text>
      ) : null}
    </View>
  );
}
