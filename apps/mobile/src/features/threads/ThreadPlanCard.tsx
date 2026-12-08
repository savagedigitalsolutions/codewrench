import { selectProposedPlanForReview } from "./threadPlanReview";
import { PlanSpeakButton } from "./PlanSpeakButton";
import { useState, useSyncExternalStore } from "react";
import { Alert, Modal, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  CommandId,
  MessageId,
  type EnvironmentId,
  type PlanId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AppText as Text } from "../../components/AppText";
import { FileMarkdownPreview } from "../files/FileMarkdownPreview";
import { useProject } from "../../state/entities";
import { useThreadProjection } from "../../state/use-thread-detail";
import { useAtomCommand } from "../../state/use-atom-command";
import { threadEnvironment } from "../../state/threads";
import { makeTurnCommandMetadata } from "../../lib/commandMetadata";
import { useRemoteEnvironmentRuntime } from "../../state/use-remote-environment-registry";

type Target = { environmentId: EnvironmentId; threadId: ThreadId; planId?: PlanId };
let reader: Target | null = null;
const listeners = new Set<() => void>();
const inFlight = new Set<string>();
export function openThreadPlan(target: Target) {
  reader = target;
  listeners.forEach((listener) => listener());
}
function closeReader() {
  reader = null;
  listeners.forEach((listener) => listener());
}

export function ThreadPlanCard(props: Target & { markdown?: string; fullScreen?: boolean }) {
  const detail = useThreadProjection(props);
  const plan = selectProposedPlanForReview(detail?.projection, props.planId);
  const markdown = plan?.kind === "proposed_plan" ? plan.markdown : (props.markdown ?? "");
  const thread = detail?.projection.thread;
  const project = useProject(
    thread ? { environmentId: props.environmentId, projectId: thread.projectId } : null,
  );
  const cwd = thread?.worktreePath ?? project?.workspaceRoot ?? "/";
  const runtime = useRemoteEnvironmentRuntime(props.environmentId);
  const startTurn = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [metadata] = useState(makeTurnCommandMetadata);
  const busy =
    detail?.projection.runs.some((run) =>
      ["preparing", "queued", "starting", "running", "waiting"].includes(run.status),
    ) ?? true;
  const canImplement =
    plan?.status === "active" &&
    markdown.trim().length > 0 &&
    !busy &&
    !submitting &&
    !submitted &&
    runtime?.connectionState === "connected";
  const implement = async () => {
    if (!canImplement || !thread || !plan) return;
    const key = `${props.environmentId}:${props.threadId}:${plan.id}`;
    if (inFlight.has(key)) return;
    inFlight.add(key);
    setSubmitting(true);
    try {
      const result = await startTurn({
        environmentId: props.environmentId,
        input: {
          commandId: CommandId.make(metadata.commandId),
          creationSource: "mobile",
          threadId: props.threadId,
          message: {
            messageId: MessageId.make(metadata.messageId),
            role: "user",
            text: `PLEASE IMPLEMENT THIS PLAN:\n${markdown.trim()}`,
            attachments: [],
          },
          runtimeMode: thread.runtimeMode,
          interactionMode: "default",
          modelSelection: thread.modelSelection,
          sourceProposedPlan: { threadId: props.threadId, planId: plan.id },
        },
      });
      if (result._tag === "Failure") throw Cause.squash(result.cause);
      setSubmitted(true);
    } catch (error) {
      Alert.alert(
        "Could Not Start Implementation",
        error instanceof Error ? error.message : "Check the connection before trying again.",
      );
    } finally {
      inFlight.delete(key);
      setSubmitting(false);
    }
  };
  return (
    <View
      className={
        props.fullScreen ? "flex-1 bg-screen" : "my-3 rounded-xl border border-border-subtle p-3"
      }
    >
      <View className="flex-row items-center justify-between p-2">
        <Text numberOfLines={1} className="min-w-0 flex-1 font-t3-semibold text-foreground">
          {submitted
            ? "Implementation Requested"
            : markdown.trim()
              ? "Proposed Plan"
              : "No Proposed Plan Yet"}
        </Text>
        <View className="flex-row items-center gap-2">
          <PlanSpeakButton markdown={markdown} />
          {!props.fullScreen ? (
            <Pressable
              accessibilityRole="button"
              hitSlop={12}
              onPress={() => openThreadPlan(props)}
            >
              <Text className="text-foreground">Expand</Text>
            </Pressable>
          ) : null}
        </View>
      </View>
      {props.fullScreen ? (
        <FileMarkdownPreview
          environmentId={props.environmentId}
          threadId={props.threadId}
          cwd={cwd}
          relativePath="plan.md"
          markdown={markdown}
        />
      ) : (
        <View style={{ height: 240 }}>
          <FileMarkdownPreview
            environmentId={props.environmentId}
            threadId={props.threadId}
            cwd={cwd}
            relativePath="plan.md"
            markdown={markdown.split("\n").slice(0, 14).join("\n")}
          />
        </View>
      )}
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ disabled: !canImplement }}
        disabled={!canImplement}
        className="p-3"
        onPress={() => {
          void implement();
        }}
      >
        <Text
          className={
            canImplement ? "font-t3-semibold text-foreground" : "text-foreground-secondary"
          }
        >
          {submitting
            ? "Starting…"
            : plan?.status === "completed"
              ? "Implemented"
              : plan?.status === "superseded"
                ? "Superseded"
                : "Implement Plan"}
        </Text>
      </Pressable>
    </View>
  );
}

export function ThreadPlanReaderHost() {
  const insets = useSafeAreaInsets();
  const target = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => reader,
  );
  return (
    <Modal
      visible={target !== null}
      animationType="slide"
      presentationStyle="fullScreen"
      onRequestClose={closeReader}
    >
      <View
        className="flex-1 bg-screen"
        style={{ paddingTop: insets.top, paddingBottom: insets.bottom }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close Plan"
          onPress={closeReader}
          className="p-4"
        >
          <Text className="text-foreground">Done</Text>
        </Pressable>
        {target ? (
          <ThreadPlanCard
            key={`${target.environmentId}:${target.threadId}:${target.planId ?? "latest"}`}
            {...target}
            fullScreen
          />
        ) : null}
      </View>
    </Modal>
  );
}
