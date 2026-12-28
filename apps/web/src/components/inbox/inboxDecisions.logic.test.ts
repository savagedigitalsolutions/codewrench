import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { ThreadId, type AgentTaskItem, type EnvironmentId } from "@t3tools/contracts";
import { makeItem } from "@t3tools/shared/director2Fixtures";
import { expect, it } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";
import {
  groupInboxDecisions,
  inboxDecisionRow,
  isCoveredByDecision,
  mergeInboxEntries,
  type InboxDecision,
} from "./inboxDecisions.logic";

const at = (hour: number) => `2026-12-19T${String(hour).padStart(2, "0")}:00:00.000Z`;
const thread = (id: string, overrides: Partial<EnvironmentThreadShell> = {}) =>
  makeThreadFixture({ id: ThreadId.make(id), ...overrides });
const here = thread("thread-1").environmentId;

type Inbox = Parameters<typeof groupInboxDecisions>[0];
type Approval = Extract<InboxDecision, { kind: "approval" }>["approval"];

const entry = (key: string, when = at(9)) => ({ key, urgent: false, at: when });
const question = (key: string, checkInIds: ReadonlyArray<string> = []) =>
  ({
    ...entry(key),
    kind: "question",
    item: makeItem({ id: key as never, question: "Which date?" }),
    checkIns: checkInIds.map((checkInId) => ({ checkInId }) as AgentTaskItem),
  }) as unknown as InboxDecision;
const stopped = { ...question("stopped"), kind: "stopped" } as InboxDecision;
const approval = (id: string, threadId: string) =>
  ({
    ...entry(id),
    kind: "approval",
    approval: {
      _tag: "spend",
      id,
      threadId,
      agentId: "agent-desk",
      agentLabel: "Desk",
      title: "Buy a font",
      reason: "",
    } as unknown as Approval,
  }) as InboxDecision;
const task = { ...entry("task"), kind: "task", task: {} } as unknown as InboxDecision;

const inbox = (
  decisions: ReadonlyArray<InboxDecision>,
  rest: Partial<Pick<Inbox, "later" | "laterOther">> = {},
) => ({ decisions, later: [], laterOther: [], ...rest }) as unknown as Inbox;
const sessions = (decide: ReadonlyArray<EnvironmentThreadShell> = []) => ({
  decide,
  issues: [],
  working: [],
  finished: [],
  later: [],
});
const keys = (list: ReadonlyArray<InboxDecision>) => list.map(({ key }) => key);

it("puts what the Director asks under Decide and what stopped under System Issues", () => {
  const { decide, issues } = groupInboxDecisions(
    inbox([question("q"), stopped, task]),
    sessions(),
    here,
  );
  expect(keys(decide)).toEqual(["q"]);
  expect(keys(issues)).toEqual(["stopped"]);
});

it("leaves out an access request only where its own session is already listed", () => {
  const asks = inbox([approval("a", "thread-1"), approval("b", "thread-2")]);
  const listed = sessions([thread("thread-1")]);
  const grouped = groupInboxDecisions(asks, listed, here);
  expect(keys(grouped.decide)).toEqual(["b"]);
  expect([...grouped.coveredRequestIds]).toEqual(["b"]);
  // The same thread id on another computer is another session.
  expect(keys(groupInboxDecisions(asks, listed, "other" as EnvironmentId).decide)).toEqual([
    "a",
    "b",
  ]);
});

it("hides a check-in from Needs You only once every ask it stands for is on a decision", () => {
  const { coveredRequestIds } = groupInboxDecisions(
    inbox([question("q", ["c1", "c2"])]),
    sessions(),
    here,
  );
  const covered = (item: object) => isCoveredByDecision(item as AgentTaskItem, coveredRequestIds);
  expect(covered({ checkInId: "c1" })).toBe(true);
  expect(covered({ checkInId: "c1", earlierAsks: [{ checkInId: "c2" }] })).toBe(true);
  expect(covered({ checkInId: "c1", earlierAsks: [{ checkInId: "c3" }] })).toBe(false);
  // More asks exist than the list names, so one of them may not be shown anywhere.
  expect(covered({ checkInId: "c1", earlierAsks: [], earlierAsksTotal: 1 })).toBe(false);
  expect(covered({ checkInId: "c3" })).toBe(false);
  expect(covered({})).toBe(false);
});

it("keeps put-off decisions until they are closed", () => {
  const { later, coveredRequestIds } = groupInboxDecisions(
    inbox([], {
      later: [makeItem({ id: "i" as never, title: "Pick a date" })],
      laterOther: [
        { source: approval("a", "thread-9"), notNowKey: "key-a", closed: false },
        { source: approval("b", "thread-9"), notNowKey: "key-b", closed: true },
      ] as unknown as Inbox["laterOther"],
    }),
    sessions(),
    here,
  );
  expect(later).toHaveLength(2);
  expect(later[1]!.notNowKey).toBe("key-a");
  // Needs You must not ask again what is put off here.
  expect([...coveredRequestIds]).toEqual(["a"]);
});

it("lists urgent decisions first, then newest, then those without a time", () => {
  const urgent = { ...question("urgent"), urgent: true, at: at(1) } as InboxDecision;
  const untimed = { ...question("untimed"), at: "" } as InboxDecision;
  const older = { ...question("older"), at: at(2) } as InboxDecision;
  const newest = thread("thread-1", { updatedAt: at(11), latestUserMessageAt: at(11) });
  const merged = mergeInboxEntries([newest], [untimed, older, urgent]);
  expect(merged.map((row) => row.decision?.key ?? row.thread?.id)).toEqual([
    "urgent",
    "thread-1",
    "older",
    "untimed",
  ]);
});

it("names the agent that asks, and the Director when none is known", () => {
  const names = new Map([["agent-desk", "Client Desk"]]);
  expect(inboxDecisionRow(question("q"), names).agent).toBe("Client Desk");
  expect(inboxDecisionRow(question("q"), new Map()).agent).toBe("Director");
  expect(inboxDecisionRow(approval("a", "t"), new Map())).toMatchObject({
    agent: "Desk",
    need: "Needs a spend approved",
  });
});

it("names the act each decision asks for", () => {
  const action = (decision: InboxDecision) => inboxDecisionRow(decision, new Map()).action;
  expect(action(question("q"))).toBe("Answer");
  expect(action(stopped)).toBe("Recover");
  expect(action(approval("a", "t"))).toBe("Review");
});
