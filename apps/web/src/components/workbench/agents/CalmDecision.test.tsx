// @vitest-environment jsdom
import { EnvironmentId, type DirectorItem } from "@t3tools/contracts";
import {
  DIRECTOR_NOT_NOW_MS,
  directorClosedKey,
  directorNotNowKey,
  splitDirectorNotNow,
} from "@t3tools/shared/director2Board";
import { makeItem } from "@t3tools/shared/director2Fixtures";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { ToastProvider } from "../../ui/toast";
import { resolveInboxState, useInboxState, useInboxStateStore } from "../inboxStateStore";
import { ANSWERED_ON_ITEM, CalmDecision, type CalmDecisionProps } from "./CalmDecision";
import { buttonNamed, fakeCommand, profile, typeInto } from "./director2.testUtils";

const reviewCheckIn = vi.hoisted(() => vi.fn(async () => ({ _tag: "Success" })));
vi.mock("../../../state/use-atom-command", () => ({ useAtomCommand: () => reviewCheckIn }));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useParams: () => ({}),
}));

const environmentId = EnvironmentId.make("office");
const desk = profile("agent-desk", "Client Desk");
const finance = profile("finance", "Finance");
const profiles = new Map([
  [desk.id, desk],
  [finance.id, finance],
]);
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  reviewCheckIn.mockClear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useInboxStateStore.setState({ pending: {}, server: {} });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function InboxRow({ now, ...props }: CalmDecisionProps & { now: number }) {
  const { notNow } = useInboxState(environmentId);
  const visible =
    splitDirectorNotNow([props.item], notNow, now).shown.length > 0 &&
    !notNow.some((entry) => entry.key === directorClosedKey(props.item));
  return (
    <ToastProvider>
      <ul>{visible && <CalmDecision {...props} />}</ul>
    </ToastProvider>
  );
}

function renderRow(
  kind: CalmDecisionProps["kind"],
  fields: Partial<DirectorItem> = {},
  extra: Partial<CalmDecisionProps> = {},
) {
  const command = fakeCommand();
  const state = kind === "stopped" ? "failed" : kind === "question" ? "needs_owner" : "queued";
  const item = makeItem({ state, ...fields });
  act(() =>
    root.render(
      <InboxRow
        now={Date.now()}
        item={item}
        kind={kind}
        command={command}
        environmentId={environmentId}
        profiles={profiles}
        team={[desk, finance]}
        {...extra}
      />,
    ),
  );
  return { item, command };
}

async function click(element: HTMLElement | undefined | null) {
  expect(element).toBeTruthy();
  await act(async () => element!.click());
}

function menuItem(label: string) {
  return Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
    (item) => item.textContent === label,
  );
}

it("offers both worker answers inline and sends the original choice", async () => {
  const { command, item } = renderRow("question", {
    questionChoices: ["send a draft", "wait for the price"],
  });
  expect(buttonNamed(container, "Choose")).toBeUndefined();
  expect(buttonNamed(container, "Send a Draft")).toBeDefined();
  await click(buttonNamed(container, "Wait for the Price"));
  expect(command.run).toHaveBeenCalledWith(
    { _tag: "item.answer", itemId: item.id, decision: "retry", note: "wait for the price" },
    expect.anything(),
  );
});

it("opens three answers in the sheet with their explanations and explicit recommendation", async () => {
  const choice = "send a draft (recommended) — The client can review the terms.";
  const { command, item } = renderRow("question", {
    questionChoices: [choice, "wait", "ask for a quote"],
  });
  expect(buttonNamed(container, /Send a Draft/)).toBeUndefined();
  await click(buttonNamed(container, "Choose"));
  const sheet = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(sheet.textContent).toContain("Your Answer");
  expect(sheet.textContent).toContain("Recommended");
  expect(sheet.textContent).toContain("The client can review the terms.");
  await click(buttonNamed(sheet, /Send a Draft/));
  expect(command.run).toHaveBeenCalledWith(
    { _tag: "item.answer", itemId: item.id, decision: "retry", note: choice },
    expect.anything(),
  );
});

it("confines technical text, cost and attempts to the closed disclosure", async () => {
  const raw = "grep -q paid /tmp/terms";
  renderRow("question", {
    title: raw,
    question: "May we send this?\n" + raw,
    spec: "The price is unchanged.\n" + raw,
    questionChoices: [raw, "Wait"],
    lastError: raw,
    acceptance: [{ kind: "command", target: raw }],
    costUsd: 12.5,
    attempts: 2,
  });
  expect(container.textContent).not.toContain(raw);
  await click(container.querySelector(".calm-decision-trigger"));
  const sheet = document.querySelector<HTMLElement>('[role="dialog"]')!;
  const details = sheet.querySelector("details")!;
  expect(details.open).toBe(false);
  const plain = sheet.cloneNode(true) as HTMLElement;
  plain.querySelector("details")!.remove();
  for (const text of [raw, "$12.50", "Attempts"]) expect(plain.textContent).not.toContain(text);
  await click(details.querySelector("summary"));
  expect(details.open).toBe(true);
  for (const text of [raw, "$12.50", "2 of 3"]) expect(details.textContent).toContain(text);
});

it.each(["question", "suggestion", "stopped"] as const)(
  "snoozes a %s for three days and Undo restores its row",
  async (kind) => {
    const { item, command } = renderRow(kind);
    await click(buttonNamed(container, "More Actions"));
    await click(menuItem("Not Now (3 Days)"));
    expect(container.querySelector("li.calm-row")).toBeNull();
    const entries = resolveInboxState(
      useInboxStateStore.getState(),
      environmentId,
      Date.now(),
    ).notNow;
    expect(entries.map((entry) => entry.key)).toEqual([directorNotNowKey(item.id)]);
    const expires = Date.parse(entries[0]!.at) + DIRECTOR_NOT_NOW_MS;
    expect(splitDirectorNotNow([item], entries, expires - 1).shown).toHaveLength(0);
    expect(splitDirectorNotNow([item], entries, expires).shown).toEqual([item]);
    await click(buttonNamed(document.body, "Undo"));
    expect(container.querySelector("li.calm-row")).toBeTruthy();
    expect(command.run).not.toHaveBeenCalled();
  },
);

it("lets the Director keep handling work while its details are open", async () => {
  renderRow("handling");
  expect(container.querySelectorAll("button")).toHaveLength(1);
  await click(container.querySelector("button"));
  const sheet = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(sheet.textContent).toContain("Evidence and Technical Details");
  expect(sheet.textContent).not.toContain("Your Answer");
  expect(sheet.textContent).not.toContain("Not Now");
});

it("keeps a failed reply editable and sends the trimmed note on retry", async () => {
  const { item, command } = renderRow("question");
  await click(container.querySelector(".calm-decision-trigger"));
  await click(buttonNamed(document.body, "Reply With a Note"));
  const box = document.querySelector("textarea")!;
  typeInto(box, "  Send tomorrow  ");
  command.run.mockResolvedValueOnce(null);
  await click(buttonNamed(document.body, "Send"));
  expect(box.value).toBe("  Send tomorrow  ");
  await click(buttonNamed(document.body, "Send"));
  expect(command.run).toHaveBeenLastCalledWith(
    { _tag: "item.answer", itemId: item.id, decision: "retry", note: "Send tomorrow" },
    expect.anything(),
  );
});

it("dismisses the sheet with Escape without answering", async () => {
  const { command } = renderRow("question", { questionKind: "allow" });
  const trigger = container.querySelector<HTMLButtonElement>(".calm-decision-trigger")!;
  await click(trigger);
  expect(buttonNamed(document.body, "Reply With a Note")).toBeUndefined();
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  await act(async () => {
    dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(command.run).not.toHaveBeenCalled();
});

it("hands the work to the chosen agent from the overflow menu", async () => {
  const { item, command } = renderRow("suggestion");
  await click(buttonNamed(container, "More Actions"));
  await click(menuItem("Give to Another Agent"));
  await click(buttonNamed(document.body, "Finance"));
  expect(command.run).toHaveBeenCalledWith(
    { _tag: "item.reassign", itemId: item.id, laneAgentId: finance.id },
    expect.anything(),
  );
});

it.each([
  ["suggestion", "Do It", "item.dispatch"],
  ["stopped", "Retry", "item.retry"],
] as const)("starts %s work with its inline action", async (kind, label, tag) => {
  const { item, command } = renderRow(kind);
  await click(buttonNamed(container, label));
  expect(command.run).toHaveBeenCalledWith({ _tag: tag, itemId: item.id }, expect.anything());
});

it("removes stopped work from Today and Undo brings it back", async () => {
  const { command } = renderRow("stopped");
  await click(buttonNamed(container, "More Actions"));
  await click(menuItem("Close"));
  expect(container.querySelector(".calm-row")).toBeNull();
  await click(buttonNamed(document.body, "Undo"));
  expect(buttonNamed(container, "Retry")).toBeDefined();
  expect(command.run).not.toHaveBeenCalled();
});

it("renders inline thread title and latest assistant preview on the row and detail sheet", async () => {
  renderRow("question", {
    threadTitle: "Spring Launch Copy",
    latestAssistantPreview: "Drafted three subject lines and waiting on your pick.",
  });
  expect(container.querySelector("[data-wb-thread-context]")).not.toBeNull();
  expect(container.textContent).toContain("Spring Launch Copy");
  expect(container.textContent).toContain("Drafted three subject lines and waiting on your pick.");
  await click(container.querySelector<HTMLButtonElement>(".calm-decision-trigger")!);
  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog?.textContent).toContain("Spring Launch Copy");
  expect(dialog?.textContent).toContain("Drafted three subject lines and waiting on your pick.");
});

it("surfaces safe repo and config scope chips and inline code terms without exposing host paths", async () => {
  renderRow("question", {
    spec: [
      "Update `org/models.json` in `example/claude-config` for PR #412.",
      "Error: ENOENT /home/developer/secret.txt",
    ].join("\n"),
    question: "Approve switching planning to `gemini-4-neon`?",
    questionChoices: ["approve switch", "hold"],
  });
  await click(container.querySelector<HTMLButtonElement>(".calm-decision-trigger")!);
  const sheet = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(sheet.textContent).toContain("Approve switching planning to gemini-4-neon?");
  expect(sheet.textContent).toContain("example/claude-config");
  expect(sheet.textContent).toContain("org/models.json");
  expect(sheet.textContent).toContain("#412");
  const visibleWithoutDetails = sheet.cloneNode(true) as HTMLElement;
  for (const details of visibleWithoutDetails.querySelectorAll("details:not([open])")) {
    details.remove();
  }
  expect(visibleWithoutDetails.textContent).not.toContain("/home/developer");
  expect(visibleWithoutDetails.textContent).not.toContain("ENOENT");
});

it("answers a question in words with Answer and Continue instead of Run It Again", async () => {
  const { item, command } = renderRow("question", {
    question: "Can you provision self-hosted macOS runners for Acme Cloud?",
  });
  expect(buttonNamed(container, "Run It Again")).toBeUndefined();
  await click(buttonNamed(container, "Answer and Continue"));
  // Pressing it opens the answer box rather than sending a bare answer.
  expect(command.run).not.toHaveBeenCalled();
  expect(buttonNamed(document.body, "Reply With a Note")).toBeUndefined();
  const box = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Your Answer"]')!;
  expect(box).toBeTruthy();
  typeInto(box, "Yes, use the Mac mini");
  const sheet = document.querySelector<HTMLElement>('[role="dialog"]')!;
  const submit = Array.from(sheet.querySelectorAll<HTMLButtonElement>('button[type="submit"]'));
  expect(submit.map((button) => button.textContent)).toEqual(["Answer and Continue"]);
  await click(submit[0]);
  expect(command.run).toHaveBeenLastCalledWith(
    { _tag: "item.answer", itemId: item.id, decision: "retry", note: "Yes, use the Mac mini" },
    expect.anything(),
  );
});

it("offers Approve and Decline for a yes or no, sent back as the answer", async () => {
  const { item, command } = renderRow("question", {
    question: "PR #3324 changes Zola first replies. Approve merging it that way?",
  });
  expect(buttonNamed(container, "Run It Again")).toBeUndefined();
  expect(buttonNamed(container, "Decline")).toBeDefined();
  await click(buttonNamed(container, "Approve"));
  expect(command.run).toHaveBeenCalledWith(
    { _tag: "item.answer", itemId: item.id, decision: "retry", note: "Approved." },
    expect.anything(),
  );
});

it("says Decline cancels the item, and never sends it back to run", async () => {
  const { item, command } = renderRow("question", {
    question: "PR #3324 changes Zola first replies. Approve merging it that way?",
  });
  const decline = buttonNamed(container, "Decline");
  const hint = document.getElementById(decline?.getAttribute("aria-describedby") ?? "");
  expect(hint?.textContent).toBe("Cancels This Item");
  await click(decline);
  expect(command.run).toHaveBeenCalledWith(
    { _tag: "item.answer", itemId: item.id, decision: "cancel" },
    expect.anything(),
  );
  expect(command.run).not.toHaveBeenCalledWith(
    expect.objectContaining({ decision: "retry" }),
    expect.anything(),
  );
});

it("still offers Retry Failed Run for a run that failed", async () => {
  const { item, command } = renderRow("question", {
    question: "Gallery upload failed 3 times. Run it again, or cancel it?",
  });
  expect(buttonNamed(container, "Answer and Continue")).toBeUndefined();
  await click(buttonNamed(container, "Retry Failed Run"));
  expect(command.run).toHaveBeenCalledWith(
    { _tag: "item.answer", itemId: item.id, decision: "retry" },
    expect.anything(),
  );
});

it("shows the folded check-in as context on the board item it names", async () => {
  renderRow(
    "question",
    { question: "Can you renew the Claude 2 sign-in?" },
    {
      checkIns: [
        {
          key: "check-in:check-in-9",
          section: "needs-you",
          source: "check-in",
          title: "Platform Engineering",
          agentId: null,
          ownerLabel: null,
          need: "check-in",
          detail: "The nightly jobs stop on December 5 without it.",
          startedAt: null,
          updatedAt: "2026-12-01T10:00:00Z",
          threadId: null,
          checkInId: "check-in-9",
        },
      ],
    },
  );
  await click(container.querySelector(".calm-decision-trigger"));
  const sheet = document.querySelector<HTMLElement>('[role="dialog"]')!;
  const section = Array.from(sheet.querySelectorAll("section")).find(
    (candidate) => candidate.querySelector("h3")?.textContent === "From the Agent’s Check-In",
  );
  expect(section?.textContent).toContain("The nightly jobs stop on December 5 without it.");
});

it("settles the folded check-in when its board item is answered", async () => {
  const checkIn = {
    key: "check-in:check-in-9",
    section: "needs-you",
    source: "check-in",
    title: "Platform Engineering",
    agentId: null,
    ownerLabel: null,
    need: "check-in",
    detail: "Board item item_741d524f tracks the renewal.",
    startedAt: null,
    updatedAt: "2026-12-01T10:00:00Z",
    threadId: null,
    checkInId: "check-in-9",
  } as const;
  const { command } = renderRow(
    "question",
    { question: "PR #12 changes the footer. Approve merging it?" },
    { checkIns: [checkIn] },
  );
  await click(buttonNamed(container, "Approve"));
  expect(command.run).toHaveBeenCalled();
  expect(reviewCheckIn).toHaveBeenCalledWith({
    environmentId,
    input: { id: "check-in-9", action: "dismiss", note: ANSWERED_ON_ITEM },
  });
});
