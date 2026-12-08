import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import TestRenderer, { act, type ReactTestInstance } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { buildBtwSideQuestionPrompt } from "~/sideChat";
import { SideChatPanel } from "./SideChatPanel";

const mockProjection = vi.fn();

vi.mock("~/state/entities", () => ({
  useThreadProjection: (...args: unknown[]) => mockProjection(...args),
}));

afterEach(() => {
  mockProjection.mockReset();
});

const envId = "env-1" as EnvironmentId;
const sideThreadId = "thread-side-1" as ThreadId;

function textOf(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : textOf(child))).join("");
}

describe("SideChatPanel", () => {
  it("renders empty-state guidance and submits a new side question", () => {
    mockProjection.mockReturnValue(null);

    const onSendQuestion = vi.fn();
    let renderer: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(
        <SideChatPanel
          environmentId={envId}
          sideThreadId={null}
          onSendQuestion={onSendQuestion}
          onReset={vi.fn()}
          onPromoteToThread={vi.fn()}
          onInsertIntoParent={vi.fn()}
        />,
      );
    });

    const root = renderer!.root;
    const allText = textOf(root);
    expect(allText).toContain("Side Chat (/btw)");
    expect(allText).toContain("Read-only");

    const textarea = root.findByProps({ "data-testid": "side-chat-input" });
    act(() => {
      textarea.props.onChange({ target: { value: "Where is retry logic defined?" } });
    });

    const form = root.findByType("form");
    act(() => {
      form.props.onSubmit({ preventDefault: () => {} });
    });

    expect(onSendQuestion).toHaveBeenCalledWith("Where is retry logic defined?");
    act(() => {
      renderer!.unmount();
    });
  });

  it("strips the btw wrapper from user messages and wires Insert, Open, and Reset actions", () => {
    mockProjection.mockReturnValue({
      environmentId: envId,
      projection: {
        runs: [],
        messages: [
          {
            id: "m1" as MessageId,
            role: "user",
            text: buildBtwSideQuestionPrompt("What does RetryPolicy do?"),
            streaming: false,
          },
          {
            id: "m2" as MessageId,
            role: "assistant",
            text: "RetryPolicy applies exponential backoff with jitter.",
            streaming: false,
          },
        ],
      },
    });

    const onInsert = vi.fn();
    const onPromote = vi.fn();
    const onReset = vi.fn();

    let renderer: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(
        <SideChatPanel
          environmentId={envId}
          sideThreadId={sideThreadId}
          onSendQuestion={vi.fn()}
          onReset={onReset}
          onPromoteToThread={onPromote}
          onInsertIntoParent={onInsert}
        />,
      );
    });

    const root = renderer!.root;
    const allText = textOf(root);
    expect(allText).toContain("What does RetryPolicy do?");
    expect(allText).not.toContain("<btw_side_question");
    expect(allText).toContain("RetryPolicy applies exponential backoff with jitter.");

    const insertBtn = root.findAll(
      (node) => node.type === "button" && node.props["data-testid"] === "side-chat-insert",
    )[0]!;
    act(() => {
      insertBtn.props.onClick();
    });
    expect(onInsert).toHaveBeenCalledWith("RetryPolicy applies exponential backoff with jitter.");

    const promoteBtn = root.findAll(
      (node) => node.type === "button" && node.props["data-testid"] === "side-chat-promote",
    )[0]!;
    act(() => {
      promoteBtn.props.onClick();
    });
    expect(onPromote).toHaveBeenCalledWith(sideThreadId);

    const resetBtn = root.findAll(
      (node) => node.type === "button" && node.props["data-testid"] === "side-chat-reset",
    )[0]!;
    act(() => {
      resetBtn.props.onClick();
    });
    expect(onReset).toHaveBeenCalledOnce();

    act(() => {
      renderer!.unmount();
    });
  });
});
