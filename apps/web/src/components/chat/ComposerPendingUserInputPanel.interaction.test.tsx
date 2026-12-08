// @vitest-environment jsdom
import { RuntimeRequestId } from "@t3tools/contracts";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  buildPendingUserInputAnswers,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "../../pendingUserInput";
import type { PendingUserInput } from "../../session-logic";
import { ComposerPendingUserInputPanel } from "./ComposerPendingUserInputPanel";

const prompt: PendingUserInput = {
  requestId: RuntimeRequestId.make("request-1"),
  responseCapability: "live" as const,
  createdAt: "2026-08-15T00:00:00.000Z",
  dismissible: true,
  questions: ["a", "b", "c"].map((id) => ({
    id: `q-${id}`,
    header: `Header ${id.toUpperCase()}`,
    question: `Question ${id}?`,
    options: [
      { label: `${id} one`, description: "first" },
      { label: `${id} two`, description: "second" },
    ],
    multiSelect: false,
  })),
};

let container: HTMLDivElement;
let root: Root;
let submitted: Array<Record<string, string | string[]>>;

/** Mirrors ChatView: answers and the question index live above the panel, and the last advance submits. */
function Harness({ startIndex = 0 }: { startIndex?: number }) {
  const [answers, setAnswers] = useState<Record<string, PendingUserInputDraftAnswer>>({});
  const [index, setIndex] = useState(startIndex);
  const last = prompt.questions.length - 1;
  return (
    <>
      <ComposerPendingUserInputPanel
        pendingUserInputs={[prompt]}
        respondingRequestIds={[]}
        answers={answers}
        questionIndex={index}
        onToggleOption={(questionId, value) =>
          setAnswers((existing) => ({
            ...existing,
            [questionId]: togglePendingUserInputOptionSelection(
              prompt.questions.find((q) => q.id === questionId)!,
              existing[questionId],
              value,
            ),
          }))
        }
        onAdvance={() => {
          if (index >= last) {
            const built = buildPendingUserInputAnswers(prompt.questions, answers);
            if (built) submitted.push(built);
            return;
          }
          setIndex(index + 1);
        }}
        onBack={() => setIndex(Math.max(index - 1, 0))}
        onGoToQuestion={setIndex}
        onDismiss={() => {}}
      />
      <output data-testid="answers">{JSON.stringify(answers)}</output>
      <button
        type="button"
        data-testid="type-custom"
        onClick={() =>
          setAnswers((existing) => ({
            ...existing,
            "q-b": setPendingUserInputCustomAnswer(existing["q-b"], "typed by hand"),
          }))
        }
      />
    </>
  );
}

function button(label: string): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll("button")).find(
    (el) => el.textContent?.includes(label) || el.getAttribute("aria-label")?.includes(label),
  );
  if (!found) throw new Error(`no button: ${label}`);
  return found as HTMLButtonElement;
}

async function tap(label: string) {
  await act(async () => {
    button(label).click();
    // Past the 200ms single-select auto-advance.
    await vi.advanceTimersByTimeAsync(250);
  });
}

beforeEach(async () => {
  vi.useFakeTimers();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  submitted = [];
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<Harness />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe("ComposerPendingUserInputPanel back and last-answer behaviour", () => {
  it("has no Back on the first question and one on the others", async () => {
    expect(container.querySelector("[data-pending-user-input-back]")).toBeNull();
    await tap("a one");
    expect(container.querySelectorAll("[data-pending-user-input-back]")).toHaveLength(1);
    expect(button("Back to the previous question").tagName).toBe("BUTTON");
  });

  it("does not submit when the last question is tapped, and shows a review line", async () => {
    await tap("a one");
    await tap("b two");
    expect(container.textContent).toContain("Question c?");
    await tap("c one");
    expect(submitted).toEqual([]);
    const review = container.querySelector("[data-pending-user-input-review]");
    expect(review?.textContent).toContain("Header A:a one");
    expect(review?.textContent).toContain("Header B:b two");
    expect(review?.textContent).toContain("Header C:c one");
  });

  it("goes back from Q3 to Q1 and keeps the answers", async () => {
    await tap("a two");
    await tap("b one");
    await tap("c two");
    await tap("Back to the previous question");
    expect(container.textContent).toContain("Question b?");
    await tap("Back to the previous question");
    expect(container.textContent).toContain("Question a?");
    expect(container.querySelector("[data-pending-user-input-back]")).toBeNull();
    // Q1 still shows its choice (a check mark replaces the shortcut key).
    expect(button("a two").querySelector("svg")).not.toBeNull();
  });

  it("jumps back from the review line and keeps a typed custom answer", async () => {
    await tap("a one");
    await tap("b one");
    await act(async () =>
      container.querySelector<HTMLButtonElement>("[data-testid=type-custom]")!.click(),
    );
    await tap("c one");
    const reviewText = () =>
      container.querySelector("[data-pending-user-input-review]")?.textContent ?? "";
    expect(reviewText()).toContain("Header B:typed by hand");
    await tap("Change answer to Header B");
    expect(container.textContent).toContain("Question b?");
    await tap("Back to the previous question");
    expect(container.textContent).toContain("Question a?");
    // Change A, then walk forward without touching B: the typed answer is still there.
    await tap("a two");
    expect(container.textContent).toContain("Question b?");
    const stored = JSON.parse(
      container.querySelector("[data-testid=answers]")!.textContent ?? "{}",
    ) as Record<string, PendingUserInputDraftAnswer>;
    expect(stored["q-b"]?.customAnswer).toBe("typed by hand");
    expect(stored["q-a"]?.selectedOptionValues).toEqual(["a two"]);
  });

  it("goes back on Alt+ArrowLeft outside editable fields only", async () => {
    await tap("a one");
    expect(container.textContent).toContain("Question b?");
    const input = document.createElement("input");
    document.body.append(input);
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowLeft", altKey: true, bubbles: true }),
      );
    });
    expect(container.textContent).toContain("Question b?");
    input.remove();
    await act(async () => {
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowLeft", altKey: true, bubbles: true }),
      );
    });
    expect(container.textContent).toContain("Question a?");
  });
});
