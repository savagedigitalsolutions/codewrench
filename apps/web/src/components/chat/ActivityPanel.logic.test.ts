import { describe, expect, it } from "vite-plus/test";
import {
  MessageId,
  NodeId,
  PlanId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { deriveTimelineEntriesFromVisibleTurnItems } from "../../session-logic";
import { makeStreamingTimelineFixture } from "../../test-fixtures";
import { partitionActivityTimeline } from "./ActivityPanel.logic";

function fixture() {
  const source = makeStreamingTimelineFixture("Routine agent reply");
  const visibleTurnItems = source.visibleTurnItems.map((row) =>
    row.item.type === "user_message" && row.item.runId === source.runId
      ? {
          ...row,
          item: {
            ...row.item,
            createdBy: "agent" as const,
            creationSource: "mcp" as const,
            senderThreadId: ThreadId.make("sender"),
          },
        }
      : row,
  );
  const entries = deriveTimelineEntriesFromVisibleTurnItems({
    visibleTurnItems,
    optimisticMessages: [],
  });
  return {
    ...source,
    entries,
    visibleTurnItems,
    context: {
      runs: [{ id: source.runId, userMessageId: "live-user" }],
      messages: entries.flatMap((entry) => (entry.kind === "message" ? [entry.message] : [])),
    },
  };
}

describe("Activity timeline partition", () => {
  it("moves MCP input and its streaming response before chat row assembly, retaining human answers", () => {
    const { entries, context } = fixture();
    const result = partitionActivityTimeline(entries, context);
    expect(result.conversation.map((row) => row.id)).toEqual(["history-user", "history-assistant"]);
    expect(result.activity.map((row) => row.id)).toContain("live-user");
    expect(result.activity.map((row) => row.id)).toContain("live-assistant");
    expect(result.activity.find((row) => row.id === "live-user")).toBe(
      entries.find((row) => row.id === "live-user"),
    );
    expect(result.activity.find((row) => row.id === "history-work")).toBe(
      entries.find((row) => row.id === "history-work"),
    );
  });
  it("uses persisted presentation after reload when the triggering run is outside the page", () => {
    const source = fixture();
    const rows = source.visibleTurnItems.flatMap((row) =>
      row.item.type === "assistant_message" && row.item.runId === source.runId
        ? [{ ...row, item: { ...row.item, presentation: "activity" as const } }]
        : [],
    );
    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: rows,
      optimisticMessages: [],
    });
    expect(partitionActivityTimeline(entries, {}).conversation).toEqual([]);
    expect(entries[0]?.kind === "message" && entries[0].message.presentation).toBe("activity");
    const milestone = rows.map((row) => ({
      ...row,
      item: {
        ...row.item,
        messageId: MessageId.make("milestone"),
        presentation: "conversation" as const,
      },
    }));
    const published = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: milestone,
      optimisticMessages: [],
    });
    expect(partitionActivityTimeline(published, source.context).conversation).toHaveLength(1);
  });
});

it.each(["activity", "conversation"] as const)(
  "preserves entry-level %s when the projected message has no presentation",
  (presentation) => {
    const source = fixture();
    const entries = source.entries.flatMap((entry) =>
      entry.kind === "message" && entry.id === "live-assistant"
        ? [{ ...entry, message: { ...entry.message, presentation } }]
        : [],
    );
    expect(partitionActivityTimeline(entries, source.context)[presentation]).toEqual(entries);
  },
);
it.each(["proposed_plan"] as const)("retains %s work milestones in chat", (itemType) => {
  const source = fixture().entries.find((entry) => entry.kind === "work");
  if (!source || source.kind !== "work") throw new Error("Missing work fixture");
  const entry = { ...source, entry: { ...source.entry, itemType } };
  expect(partitionActivityTimeline([entry], {}).conversation).toEqual([entry]);
});

it("retains the dedicated proposed-plan card", () => {
  const source = fixture().visibleTurnItems[0]!;
  if (source.item.type !== "user_message") throw new Error("Missing user fixture");
  const item = {
    ...source.item,
    type: "proposed_plan" as const,
    planId: PlanId.make("human-plan"),
    markdown: "Human requested plan",
    streaming: false,
  };
  const entries = deriveTimelineEntriesFromVisibleTurnItems({
    visibleTurnItems: [{ ...source, item }],
    optimisticMessages: [],
  });
  expect(entries[0]?.kind).toBe("proposed-plan");
  expect(partitionActivityTimeline(entries, {}).conversation).toEqual(entries);
});

it("routes standalone successful subagent records to Activity but retains their failures", () => {
  const row = fixture().visibleTurnItems[0]!;
  if (row.item.type !== "user_message") throw new Error("Missing fixture");
  const item = {
    ...row.item,
    type: "subagent" as const,
    origin: "app_owned" as const,
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    childThreadId: ThreadId.make("child"),
    subagentId: NodeId.make("task"),
    prompt: "Check",
    result: "Finished",
  };
  const entries = deriveTimelineEntriesFromVisibleTurnItems({
    optimisticMessages: [],
    visibleTurnItems: [{ ...row, item }],
  });
  expect(entries[0]?.kind).toBe("event");
  expect(partitionActivityTimeline(entries, {}).conversation).toEqual([]);
  expect(partitionActivityTimeline(entries, {}).activity).toEqual(entries);
  const failure = deriveTimelineEntriesFromVisibleTurnItems({
    optimisticMessages: [],
    visibleTurnItems: [{ ...row, item: { ...item, status: "failed" } }],
  });
  expect(partitionActivityTimeline(failure, {}).conversation).toEqual(failure);
});

it("keeps a one-line arrival notice in chat when a helper reports back", () => {
  const { entries, context } = fixture();
  const report = entries.find((entry) => entry.id === "live-user");
  if (!report || report.kind !== "message") throw new Error("Missing report fixture");
  const messages = context.messages.map((message) =>
    message.id === report.message.id
      ? {
          ...message,
          delegatedCompletion: { parentRunId: "run-parent", taskIds: [NodeId.make("task-1")] },
        }
      : message,
  );
  const tasks = new Map([
    ["task-1", { title: "Delivery outcomes", result: "All 12 deliveries reconciled." }],
  ]);
  const result = partitionActivityTimeline(entries, { ...context, messages }, tasks);
  // Activity and chat both show the notice, not the wake-up note as a message from the user.
  expect(result.activity.find((entry) => entry.id === report.id)).toMatchObject({
    arrivalNotice: { label: "Delivery outcomes reported back" },
  });
  const notice = result.conversation.find((entry) => entry.id === report.id);
  // "Show" opens what the helper found, not the wake-up note that announced it.
  expect(notice?.kind === "message" && notice.arrivalNotice).toEqual({
    label: "Delivery outcomes reported back",
    reports: [
      { taskId: "task-1", title: "Delivery outcomes", text: "All 12 deliveries reconciled." },
    ],
  });
  // With no recorded result there is nothing better to show than the note itself.
  const silent = partitionActivityTimeline(
    entries,
    { ...context, messages },
    new Map([["task-1", { title: "Delivery outcomes", result: "  " }]]),
  ).conversation.find((entry) => entry.id === report.id);
  expect(silent?.kind === "message" && silent.arrivalNotice?.reports).toEqual([]);
  // Ordinary agent coordination still leaves no trace in chat.
  expect(
    partitionActivityTimeline(entries, context).conversation.some(
      (entry) => entry.id === report.id,
    ),
  ).toBe(false);
});
