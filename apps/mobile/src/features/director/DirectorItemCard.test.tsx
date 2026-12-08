import {
  EnvironmentId,
  ThreadId,
  type DirectorItemId,
  type WorkspaceAgent,
} from "@t3tools/contracts";
import { makeItem } from "@t3tools/shared/director2Fixtures";
import { act, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { DirectorCommandRunner } from "./useDirector";

const dialogs = vi.hoisted(() => ({ last: null as null | { onConfirm: () => void } }));

vi.mock("react-native", () => ({
  View: (props: { children?: ReactNode; accessibilityLabel?: string }) => (
    <div aria-label={props.accessibilityLabel}>{props.children}</div>
  ),
  Text: "span",
  Pressable: (props: {
    children: ReactNode;
    onPress: () => void;
    accessibilityLabel?: string;
    disabled?: boolean;
  }) => (
    <button aria-label={props.accessibilityLabel} disabled={props.disabled} onClick={props.onPress}>
      {props.children}
    </button>
  ),
}));
vi.mock("../../components/AppText", () => ({
  AppText: (props: { children: ReactNode }) => <span>{props.children}</span>,
}));
vi.mock("../../components/ConfirmDialogHost", () => ({
  showConfirmDialog: (request: { onConfirm: () => void }) => {
    dialogs.last = request;
  },
}));
vi.mock("../settings/AgentAvatar", () => ({ AgentAvatar: () => null }));
vi.mock("../settings/components/ActionButton", () => ({
  ActionButton: (props: {
    label: string;
    accessibilityLabel?: string;
    onPress: () => void;
    disabled?: boolean;
  }) => (
    <button
      aria-label={props.accessibilityLabel ?? props.label}
      disabled={props.disabled}
      onClick={props.onPress}
    >
      {props.label}
    </button>
  ),
}));
vi.mock("../settings/components/ClampedText", () => ({
  ClampedText: (props: { text: string }) => <span>{props.text}</span>,
}));

import { DirectorItemCard } from "./DirectorItemCard";

const environmentId = EnvironmentId.make("home");
const NOW = Date.parse("2026-10-30T10:00:00.000Z");
let renderer: ReactTestRenderer | undefined;

afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  dialogs.last = null;
  vi.unstubAllGlobals();
});

const agents = new Map<string, WorkspaceAgent>([
  ["agent-desk", { profile: { id: "agent-desk", name: "Desk" } } as unknown as WorkspaceAgent],
  ["agent-seo", { profile: { id: "agent-seo", name: "Scout" } } as unknown as WorkspaceAgent],
]);
const names = new Map([
  ["agent-desk", "Desk"],
  ["agent-seo", "Scout"],
]);

async function render(
  item: ReturnType<typeof makeItem>,
  options: {
    readonly suggestion?: { readonly aside: boolean } | null;
    readonly command?: Partial<DirectorCommandRunner>;
    readonly closable?: boolean;
  } = {},
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const run = vi.fn(async () => ({ initiativeId: null, itemId: null, board: null as never }));
  const command: DirectorCommandRunner = { run, pending: null, notice: null, ...options.command };
  const onNotNow = vi.fn();
  const onBringBack = vi.fn();
  const onWatch = vi.fn();
  const onOpen = vi.fn();
  const onClose = vi.fn();
  await act(() => {
    renderer = create(
      <DirectorItemCard
        environmentId={environmentId}
        item={item}
        first
        agents={agents}
        names={names}
        nowMs={NOW}
        command={command}
        suggestion={
          options.suggestion ? { aside: options.suggestion.aside, onNotNow, onBringBack } : null
        }
        onWatch={onWatch}
        onOpen={onOpen}
        {...(options.closable ? { onClose } : {})}
      />,
    );
  });
  return { run, onNotNow, onBringBack, onOpen, onWatch, onClose };
}

const text = () =>
  renderer!.root
    .findAll((node) => typeof node.type === "string")
    .flatMap((node) => node.children.filter((child) => typeof child === "string"))
    .join(" ")
    .replace(/\s+/g, " ");
const labels = () =>
  renderer!.root
    .findAll((node) => node.type === "button")
    .map((node) => node.props["aria-label"] as string);
const press = (label: string) =>
  act(async () =>
    renderer!.root
      .find((node) => node.type === "button" && node.props["aria-label"] === label)
      .props.onClick(),
  );

describe("DirectorItemCard", () => {
  it("starts a suggestion with Do It, and puts it aside with Not Now", async () => {
    const item = makeItem({ title: "Reply to Jo", spec: "Draft the reply to Jo" });
    const { run, onNotNow } = await render(item, { suggestion: { aside: false } });
    expect(text()).toContain("Suggestion");
    expect(text()).toContain("Draft the reply to Jo");
    await press("Do it: Reply to Jo");
    expect(run).toHaveBeenCalledWith(
      { _tag: "item.dispatch", itemId: "item-1" },
      expect.objectContaining({ key: "dispatch:item-1" }),
    );
    await press("Not now: Reply to Jo");
    expect(onNotNow).toHaveBeenCalled();
  });

  it("brings back a suggestion put aside, and offers no Do It until then", async () => {
    const { onBringBack } = await render(makeItem({ title: "Reply to Jo" }), {
      suggestion: { aside: true },
    });
    expect(labels()).not.toContain("Do it: Reply to Jo");
    await press("Bring back: Reply to Jo");
    expect(onBringBack).toHaveBeenCalled();
  });

  it("confirms finished work with the question's own answers", async () => {
    const item = makeItem({
      title: "Publish the page",
      state: "needs_owner",
      questionKind: "confirm_done",
      question: "agent-seo says the page is live. Is it done?",
    });
    const { run } = await render(item);
    expect(text()).toContain("Scout says the page is live. Is it done?");
    expect(labels()).toEqual(
      expect.arrayContaining([
        "Looks Done: Publish the page",
        "Run It Again: Publish the page",
        "Close Publish the page",
      ]),
    );
    expect(labels()).not.toContain("Cancel: Publish the page");
    await press("Looks Done: Publish the page");
    expect(run).toHaveBeenCalledWith(
      { _tag: "item.answer", itemId: "item-1", decision: "approve" },
      expect.objectContaining({ key: "answer-approve:item-1" }),
    );
  });

  it("answers a worker's question with one of its choices", async () => {
    const item = makeItem({
      title: "Draft a reply for Sasha",
      state: "needs_owner",
      questionKind: "run_again",
      question: "Does the promo cover it?",
      questionChoices: ["Yes: send draft A", "No: send draft B"],
    });
    const { run } = await render(item);
    expect(labels()).not.toContain("Run It Again: Draft a reply for Sasha");
    await press("No: send draft B: Draft a reply for Sasha");
    expect(run).toHaveBeenCalledWith(
      {
        _tag: "item.answer",
        itemId: "item-1",
        decision: "retry",
        note: "No: send draft B",
      },
      expect.objectContaining({ key: "answer-choice-1:item-1" }),
    );
  });

  it("says Decline cancels a yes or no ask, and never sends it back to run", async () => {
    const item = makeItem({
      title: "Merge footer",
      state: "needs_owner",
      questionKind: "run_again",
      question: "PR #12 changes the footer. Approve merging it?",
    });
    const { run } = await render(item);
    expect(labels()).toContain("Approve: Merge footer");
    expect(text()).toContain("Cancels This Item");
    await press("Decline: Merge footer. Cancels This Item");
    expect(run).toHaveBeenCalledWith(
      { _tag: "item.answer", itemId: "item-1", decision: "cancel" },
      expect.anything(),
    );
    expect(run).not.toHaveBeenCalledWith(
      expect.objectContaining({ decision: "retry" }),
      expect.anything(),
    );
  });

  it("allows or refuses a hard stop", async () => {
    const item = makeItem({ title: "Send invoices", state: "needs_owner", questionKind: "allow" });
    const { run } = await render(item);
    expect(labels()).toContain("Allow It: Send invoices");
    await press("Close Send invoices");
    expect(run).toHaveBeenCalledWith(
      { _tag: "item.answer", itemId: "item-1", decision: "cancel" },
      expect.anything(),
    );
  });

  it("asks before cancelling, and cancels only once confirmed", async () => {
    const { run } = await render(makeItem({ title: "Tidy docs", state: "running" }));
    await press("Cancel Tidy docs");
    expect(run).not.toHaveBeenCalled();
    await act(async () => dialogs.last!.onConfirm());
    expect(run).toHaveBeenCalledWith({ _tag: "item.cancel", itemId: "item-1" }, expect.anything());
  });

  it("closes a suggestion at once, since nothing ran yet", async () => {
    const { run } = await render(makeItem({ title: "Reply to Jo" }), {
      suggestion: { aside: false },
    });
    expect(labels()).not.toContain("Cancel Reply to Jo");
    await press("Close Reply to Jo");
    expect(dialogs.last).toBeNull();
    expect(run).toHaveBeenCalledWith(
      { _tag: "item.cancel", itemId: "item-1" },
      expect.objectContaining({ success: 'Closed "Reply to Jo"' }),
    );
  });

  it("closes stopped work off Today without running it again", async () => {
    const { run, onClose } = await render(makeItem({ title: "Tidy docs", state: "failed" }), {
      closable: true,
    });
    await press("Close Tidy docs");
    expect(onClose).toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("hands work to another agent", async () => {
    const { run } = await render(makeItem({ title: "Tidy docs" }));
    await press("Reassign Tidy docs");
    await press("Scout");
    expect(run).toHaveBeenCalledWith(
      { _tag: "item.reassign", itemId: "item-1", laneAgentId: "agent-seo" },
      expect.objectContaining({ success: "Handed to Scout" }),
    );
  });

  it("retries failed work and opens its conversation", async () => {
    const { run, onOpen, onWatch } = await render(
      makeItem({
        title: "Tidy docs",
        state: "failed",
        threadId: ThreadId.make("thread-9"),
        lastError: "Timed out",
      }),
    );
    expect(text()).toContain("Timed out");
    await press("Retry Tidy docs");
    expect(run).toHaveBeenCalledWith({ _tag: "item.retry", itemId: "item-1" }, expect.anything());
    await press("Watch Tidy docs");
    expect(onWatch).toHaveBeenCalledWith("thread-9");
    expect(onOpen).not.toHaveBeenCalled();
    await press("Open Tidy docs");
    expect(onOpen).toHaveBeenCalledWith("thread-9");
  });

  it("renders inline thread title and latest assistant preview when available", async () => {
    await render(
      makeItem({
        title: "Publish changelog",
        threadTitle: "Release v2.4 Prep",
        latestAssistantPreview: "Compiled all highlights and waiting for final sign-off.",
      }),
    );
    expect(text()).toContain("Release v2.4 Prep");
    expect(text()).toContain("Compiled all highlights and waiting for final sign-off.");
  });

  it("shows why its own command failed, and locks its buttons while one runs", async () => {
    await render(makeItem({ id: "item-1" as DirectorItemId, title: "Tidy docs" }), {
      suggestion: { aside: false },
      command: {
        pending: "dispatch:item-1",
        notice: { key: "dispatch:item-1", tone: "error", text: "Could not start it. Try again." },
      },
    });
    expect(text()).toContain("Could not start it. Try again.");
    expect(text()).toContain("Starting…");
    const doIt = renderer!.root.find(
      (node) => node.type === "button" && node.props["aria-label"] === "Do it: Tidy docs",
    );
    expect(doIt.props.disabled).toBe(true);
  });
});
