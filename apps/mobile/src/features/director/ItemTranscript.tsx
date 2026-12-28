import {
  CommandId,
  MessageId,
  type EnvironmentId,
  type ThreadId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import {
  canStopSession,
  currentActivity,
  workStatus,
} from "@t3tools/client-runtime/voice-conversation/work-updates";
import * as Option from "effect/Option";
import * as Crypto from "expo-crypto";
import { memo, useRef, useState } from "react";
import { TextInput, View } from "react-native";
import { AppText } from "../../components/AppText";
import { threadEnvironment, useEnvironmentThread } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useEnvironmentServerConfig, useThreadShell } from "../../state/entities";
import { useMobileDirectorCall } from "../voice/mobileDirectorCallContext";
import { CalmButton } from "./CalmRow";

type TranscriptProps = {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  onClose: () => void;
  onOpen: () => void;
  title?: string;
  onStop?: (() => void) | undefined;
  stopping?: boolean;
  feedback?: string | undefined;
};

export function ItemTranscript(props: TranscriptProps) {
  return <Session key={JSON.stringify([props.environmentId, props.threadId])} {...props} />;
}

function Session(props: TranscriptProps) {
  const state = useEnvironmentThread(props.environmentId, props.threadId);
  const data = Option.getOrNull(state.data);
  const thread = data?.thread.id === props.threadId ? data : null;
  const shell = useThreadShell({ environmentId: props.environmentId, threadId: props.threadId });
  const error = Option.getOrNull(state.error);
  const work = {
    target: props,
    projection: thread,
    live: !error && state.status === "live",
    pendingAccess: !!shell?.source.pendingAccessRequest,
  };
  const status = workStatus(work);
  const [count, setCount] = useState(6);
  return (
    <View className="gap-3">
      <View className="flex-row flex-wrap items-center justify-between">
        <CalmButton label="Back" accessibilityLabel="Close Transcript" onPress={props.onClose} />
        <CalmButton label="Open Full Thread" onPress={props.onOpen} />
      </View>
      <View className="gap-1">
        <AppText accessibilityRole="header" className="text-2xl font-t3-bold">
          {props.title ?? thread?.thread.title ?? "Transcript"}
        </AppText>
        {thread && (
          <View className="flex-row items-center gap-2">
            {status === "Working" && <View className="size-2 rounded-full bg-emerald-600" />}
            <AppText accessibilityLiveRegion="polite" className="flex-1 text-sm text-foreground">
              {status === "Disconnected" ? "Saved Transcript" : (currentActivity(work) ?? status)}
            </AppText>
            {canStopSession(work, status) && props.onStop && (
              <CalmButton
                label={props.stopping ? "Stopping…" : "Stop"}
                disabled={!!props.stopping}
                onPress={props.onStop}
              />
            )}
          </View>
        )}
      </View>
      {props.feedback && <AppText accessibilityLiveRegion="polite">{props.feedback}</AppText>}
      {error && <AppText accessibilityRole="alert">{error}</AppText>}
      {!thread && !error && (
        <AppText>
          {state.status === "deleted" ? "Session Unavailable" : "Loading Transcript…"}
        </AppText>
      )}
      {thread && (
        <>
          <SessionComposer session={props} projection={thread} status={status} />
          {!thread.messages.length && <AppText>No Messages Yet</AppText>}
          {thread.messages
            .slice(-count)
            // oxlint-disable-next-line unicorn/no-array-reverse -- Hermes lacks toReversed, slice made a copy.
            .reverse()
            .map((message) => (
              <Update key={message.id} role={message.role} text={message.text} />
            ))}
          {thread.messages.length > count && (
            <CalmButton label="Show Earlier Messages" onPress={() => setCount((n) => n + 12)} />
          )}
        </>
      )}
    </View>
  );
}

const Update = memo(function Update({ role, text }: { role: string; text: string }) {
  const [expanded, setExpanded] = useState(false);
  const long = text.length > 700;
  return (
    <View className="gap-1 border-t border-border py-2">
      <AppText className="text-sm font-t3-medium text-foreground">
        {role === "user" ? "You" : role === "assistant" ? "Agent" : "System"}
      </AppText>
      <AppText className="text-base leading-6" selectable>
        {long && !expanded ? text.slice(0, 700) + "…" : text}
      </AppText>
      {long && (
        <CalmButton
          label={expanded ? "Show Less" : "Read More"}
          onPress={() => setExpanded(!expanded)}
        />
      )}
    </View>
  );
});

function SessionComposer({
  session,
  projection,
  status,
}: {
  session: TranscriptProps;
  projection: OrchestrationV2ThreadProjection;
  status: ReturnType<typeof workStatus>;
}) {
  const enabled = useEnvironmentServerConfig(session.environmentId)?.settings.director2
    ?.voiceDirectorCall;
  const { startCall } = useMobileDirectorCall();
  const dispatch = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState("");
  const sending = useRef(false);
  const allowed = (status === "Working" || status === "Ready") && !session.stopping;
  const thread = projection.thread;
  async function send() {
    const text = note.trim();
    if (!text || !allowed || sending.current) return;
    sending.current = true;
    setBusy(true);
    setReceipt("");
    try {
      const result = await dispatch({
        environmentId: session.environmentId,
        input: {
          threadId: session.threadId,
          commandId: CommandId.make(Crypto.randomUUID()),
          message: {
            messageId: MessageId.make(Crypto.randomUUID()),
            role: "user",
            text,
            attachments: [],
          },
          modelSelection: thread.modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          dispatchMode: status === "Working" ? "steer" : "auto",
        },
      });
      if (result._tag === "Success") {
        setNote("");
        setReceipt("Note Sent");
      } else setReceipt("Delivery unconfirmed. Check the thread before retrying.");
    } catch {
      setReceipt("Delivery unconfirmed. Check the thread before retrying.");
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }
  if (!allowed && !note && !busy && !receipt)
    return status === "Waiting on You" ? (
      <AppText>Open the full thread to answer the pending request.</AppText>
    ) : null;
  return (
    <View className="gap-1">
      <View className="rounded-3xl border border-border bg-grouped-card p-2">
        <TextInput
          className="min-h-11 max-h-32 px-2 text-base text-foreground"
          placeholderTextColorClassName="accent-placeholder"
          accessibilityLabel="Message This Session"
          placeholder={status === "Working" ? "Guide the agent…" : "Message the agent…"}
          multiline
          maxLength={15000}
          editable={allowed && !busy}
          value={note}
          onChangeText={(text) => {
            setNote(text);
            setReceipt("");
          }}
        />
        <View className="flex-row flex-wrap items-center justify-between gap-1">
          {enabled && (
            <CalmButton
              label="Call Director"
              accessibilityLabel="Call Director About This Session"
              disabled={!allowed || busy}
              onPress={() =>
                void startCall({
                  environmentId: session.environmentId,
                  workThreadId: session.threadId,
                  label: session.title ?? thread.title,
                })
              }
            />
          )}
          <View className="ml-auto">
            <CalmButton
              label={busy ? "Sending…" : "Send Note"}
              disabled={!allowed || busy || !note.trim()}
              primary
              onPress={() => void send()}
            />
          </View>
        </View>
      </View>
      {!!receipt && (
        <AppText accessibilityLiveRegion="polite" className="text-sm text-foreground">
          {receipt}
        </AppText>
      )}
    </View>
  );
}
