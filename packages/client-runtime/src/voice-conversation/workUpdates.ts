import {
  CommandId,
  MessageId,
  isProviderNativeSubagentThread,
  type OrchestrationV2ThreadProjection,
  type ScopedThreadRef,
} from "@t3tools/contracts";
interface VoiceWorkSnapshot {
  messages: readonly {
    id: string;
    runId: string | null;
    role: string;
    text: string;
    streaming: boolean;
  }[];
  runs: readonly { id: string; status: string }[];
  runtimeRequests: readonly { id: string; status: string }[];
}
const terminal = (status: string) =>
  ["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(status);
/** Observe the existing thread stream; history loaded before the call is context, not new news. */
export function createVoiceWorkObserver(
  initial: VoiceWorkSnapshot,
  options: { speakProgress?: boolean; sessionMode?: boolean } = {},
) {
  const seen = new Set(
    initial.messages.filter((message) => !message.streaming).map((message) => message.id),
  );
  for (const request of initial.runtimeRequests)
    if (request.status === "pending") seen.add(request.id);
  const spoken = new Set(initial.runs.filter((run) => terminal(run.status)).map((run) => run.id));
  let previous = initial;
  return (snapshot: VoiceWorkSnapshot) => {
    const updates: { text: string; speak: boolean }[] = [];
    // Tool events usually keep these immutable collections. A streaming final
    // message can still settle after its run, so retry terminals on either change.
    const messagesChanged = previous.messages !== snapshot.messages;
    const runsChanged = previous.runs !== snapshot.runs;
    const requestsChanged = previous.runtimeRequests !== snapshot.runtimeRequests;
    previous = snapshot;
    if (messagesChanged)
      for (const message of snapshot.messages) {
        if (
          message.role !== "assistant" ||
          message.streaming ||
          seen.has(message.id) ||
          !message.text.trim()
        )
          continue;
        seen.add(message.id);
        // The final reply is announced once below, even when it arrives in the same snapshot.
        if (
          (options.speakProgress || options.sessionMode) &&
          snapshot.runs.some((run) => run.id === message.runId && terminal(run.status))
        )
          continue;
        updates.push({
          text: options.sessionMode
            ? message.text.slice(0, 550)
            : `Agent progress: ${message.text.slice(0, 1800)}`,
          speak: options.speakProgress ?? false,
        });
      }
    if (messagesChanged || runsChanged)
      for (const run of snapshot.runs) {
        if (!terminal(run.status) || spoken.has(run.id)) continue;
        let result: VoiceWorkSnapshot["messages"][number] | undefined;
        for (let index = snapshot.messages.length - 1; index >= 0; index--) {
          const message = snapshot.messages[index]!;
          if (message.runId === run.id && message.role === "assistant") {
            result = message;
            break;
          }
        }
        if (result?.streaming) continue;
        spoken.add(run.id);
        updates.push({
          text: options.sessionMode
            ? run.status === "completed"
              ? result?.text.trim().slice(0, 1200) ||
                "The run finished. Open the session to review it."
              : run.status === "interrupted" || run.status === "cancelled"
                ? "The session stopped."
                : "The run ended without completing. Check the session for details."
            : `Agent run ${run.status}. ${result?.text.slice(0, 2400) ?? "No final reply is available; check the thread."}`,
          speak: true,
        });
      }
    if (requestsChanged)
      for (const request of snapshot.runtimeRequests) {
        if (request.status !== "pending" || seen.has(request.id)) continue;
        seen.add(request.id);
        updates.push({
          text: "Your agent needs your attention. Open its conversation to answer the pending question or approval request.",
          speak: true,
        });
      }
    return updates;
  };
}

export interface SessionWork {
  target: ScopedThreadRef;
  projection: OrchestrationV2ThreadProjection | null;
  live: boolean;
  pendingAccess: boolean;
}

type SessionRun = OrchestrationV2ThreadProjection["runs"][number];

const held = (run: SessionRun) => run.status === "starting" && !!run.admissionHoldReason;
const working = (run: SessionRun) =>
  run.status === "running" ||
  run.status === "preparing" ||
  (run.status === "starting" && !held(run));

export function canStopSession(work: SessionWork, status: ReturnType<typeof workStatus>) {
  return status === "Working" || (status === "Queued" && !!work.projection?.runs.some(held));
}

export function workStatus({ projection, target, live, pendingAccess }: SessionWork) {
  if (!live || !projection || projection.thread.id !== target.threadId) return "Disconnected";
  const { thread, runtimeRequests, runs } = projection;
  if (thread.deletedAt || thread.archivedAt || isProviderNativeSubagentThread(thread))
    return "Read Only";
  if (
    pendingAccess ||
    runtimeRequests.some((request) => request.status === "pending") ||
    runs.some((run) => run.status === "waiting")
  )
    return "Waiting on You";
  if (runs.some(working)) return "Working";
  return runs.some((run) => run.status === "queued" || held(run)) ? "Queued" : "Ready";
}

/** Only surface known activity categories. Tool arguments, outputs and private model
 * reasoning must not be read aloud or displayed in a minimized call. */
export function currentActivity(work: SessionWork) {
  if (!work.projection || workStatus(work) !== "Working") return null;
  const run = work.projection.runs.find((run) => run.status === "running");
  if (!run) return null;
  const item = work.projection.turnItems.findLast(
    (item) =>
      item.runId === run.id &&
      item.status === "running" &&
      [
        "dynamic_tool",
        "file_search",
        "web_search",
        "command_execution",
        "file_change",
        "subagent",
      ].includes(item.type),
  );
  switch (item?.type) {
    case "dynamic_tool":
      if (item.toolName?.includes("host_computer")) return "Using Your Computer";
      if (item.toolName?.includes("preview_")) return "Using the Browser";
      return "Using a Tool";
    case "file_search":
      return "Searching Files";
    case "file_change":
      return "Editing Files";
    case "command_execution":
      return "Running a Command";
    case "subagent":
      return "Working With an Agent";
    case "web_search":
      return "Searching the Web";
    default:
      return null;
  }
}

/** Resolve controls against the pinned live projection. Never turn an approval or a denied
 * board command into an agent prompt. Only explicit session mode reaches this path. */
export function planSessionWork(work: SessionWork, input: string, id: string) {
  const text = input.trim();
  const command = text
    .toLowerCase()
    .replace(/[.!?]+$/, "")
    .trim();
  const status = workStatus(work);
  const { projection, target } = work;
  const reply = (message: string) => ({ type: "reply", message }) as const;
  if (
    /^(?:show|open) (?:the |this )?(?:session|thread|transcript|conversation|browser|preview)$/.test(
      command,
    )
  )
    return { type: "open", preview: /browser|preview/.test(command) } as const;
  if (!projection || status === "Disconnected")
    return reply(
      "I can’t see this session live. Reconnect and check the thread before trying again.",
    );
  if (status === "Read Only")
    return reply("This session is read only. Open the thread for details.");
  if (
    /^(?:please )?stop(?: (?:work|working|the run|the task|this task|this run|now))?(?: please)?$/.test(
      command,
    )
  ) {
    if (!canStopSession(work, status) && status !== "Waiting on You")
      return reply("I don’t see a running task to stop. Check the thread for queued work.");
    return {
      type: "stop",
      request: { environmentId: target.environmentId, input: { threadId: target.threadId } },
    } as const;
  }
  if (status === "Waiting on You")
    return reply(
      "There’s a question or permission request in this session. Open the thread to answer it.",
    );
  if (
    /^(?:status|status update|what(?:'s|’s| is) (?:happening|going on|the status|the latest)|what are you doing|where are we|catch me up)$/.test(
      command,
    )
  ) {
    if (status === "Queued") return reply("Work is queued.");
    const run = projection.runs.find(working);
    const recent = projection.messages.findLast(
      (message) =>
        message.role === "assistant" &&
        (!run || message.runId === run.id) &&
        !message.streaming &&
        message.text.trim(),
    );
    const activity = currentActivity(work);
    const lead = run
      ? activity
        ? activity + "."
        : "This session is running."
      : "Nothing is running right now.";
    return reply(recent ? lead + " Last update: " + recent.text.trim().slice(0, 320) : lead);
  }
  if (status === "Queued" && projection.runs.some(held))
    return reply(
      "This request is still queued. You can stop it or wait until it starts to give new instructions.",
    );
  if (!text || text.length > 15000) return reply("Please send a shorter request.");
  const thread = projection.thread;
  return {
    type: "send",
    request: {
      environmentId: target.environmentId,
      input: {
        threadId: target.threadId,
        commandId: CommandId.make(id),
        message: {
          messageId: MessageId.make(id),
          role: "user" as const,
          attachments: [],
          text:
            "Live Director session. Follow this request in the current thread. Give short conversational updates and verify the result. Clarify ambiguous speech before acting. Use the connected preview for browser work. Only if I explicitly request work on my own computer, use host_computer with app approval, pause for human control and end the session when done. If unavailable, tell me. Never bypass permissions.\n\n" +
            text,
        },
        modelSelection: thread.modelSelection,
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        dispatchMode: status === "Working" ? ("steer" as const) : ("auto" as const),
      },
    },
  } as const;
}

export function workReceipt(kind: "send" | "stop", accepted: boolean) {
  if (!accepted)
    return kind === "stop"
      ? "I couldn’t confirm the stop. Check the session."
      : "I couldn’t confirm delivery. Check the thread before retrying.";
  return kind === "stop" ? "Stop requested. Waiting for the session to confirm." : "Request sent.";
}
