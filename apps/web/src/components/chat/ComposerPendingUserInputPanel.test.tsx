import { RuntimeRequestId } from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { ComposerPendingUserInputPanel } from "./ComposerPendingUserInputPanel";
import type { PendingUserInput } from "../../session-logic";

const prompt: PendingUserInput = {
  requestId: RuntimeRequestId.make("request-1"),
  responseCapability: "live" as const,
  createdAt: "2026-08-15T00:00:00.000Z",
  questions: [
    {
      id: "question-1",
      header: "Approach",
      question: "Which approach should the migration take?",
      options: [
        { label: "Incremental", description: "Move one module at a time" },
        { label: "Big bang", description: "Move everything in one release" },
      ],
      multiSelect: false,
    },
  ],
  dismissible: true,
};

function renderPanel(
  pendingUserInput: PendingUserInput = prompt,
  submitError: string | null = null,
) {
  return renderToStaticMarkup(
    <ComposerPendingUserInputPanel
      pendingUserInputs={[pendingUserInput]}
      respondingRequestIds={[]}
      submitError={submitError}
      answers={{}}
      questionIndex={0}
      onToggleOption={() => {}}
      onAdvance={() => {}}
      onDismiss={() => {}}
      onEditOption={() => {}}
    />,
  );
}

describe("ComposerPendingUserInputPanel", () => {
  it("says in the panel why the answers were refused, and nothing when they were not", () => {
    expect(renderPanel()).not.toContain("data-pending-user-input-error");

    const markup = renderPanel(prompt, "Answer each question before sending.");
    const alert = markup.match(/<p[^>]*data-pending-user-input-error[^>]*>.*?<\/p>/s)?.[0];
    expect(alert).toBeDefined();
    expect(alert).toContain('role="alert"');
    expect(alert).toContain("Your answers were not sent");
    expect(alert).toContain("Answer each question before sending.");
    // Shown above the collapsible body, so it stays visible with the question folded.
    expect(markup.indexOf("data-pending-user-input-error")).toBeLessThan(
      markup.indexOf("Which approach should the migration take?"),
    );
  });

  it("renders the header as a disclosure control for the question body", () => {
    const markup = renderPanel();

    const toggle = markup.match(/<button[^>]*data-pending-user-input-toggle="[^"]*"[^>]*>/)?.[0];
    expect(toggle).toBeDefined();
    expect(toggle).toContain('data-pending-user-input-toggle="expanded"');
    expect(toggle).toContain('aria-expanded="true"');
    expect(toggle).toContain('type="button"');

    const controlledId = toggle?.match(/aria-controls="([^"]+)"/)?.[1];
    expect(controlledId).toBeDefined();
    expect(markup).toMatch(new RegExp(`<div[^>]*\\sid="${controlledId}"`));
  });

  it("lets each answer be edited or copied, and the question copied", () => {
    const markup = renderPanel();
    expect(markup).toContain('aria-label="Copy question"');
    expect(markup).toContain('aria-label="Edit answer: Incremental"');
    expect(markup).toContain('aria-label="Copy answer: Big bang"');
    // A question that takes no typed answer cannot be edited into one.
    const fixed = renderPanel({
      ...prompt,
      questions: [{ ...prompt.questions[0]!, allowCustomAnswer: false }],
    });
    expect(fixed).not.toContain("Edit answer");
    expect(fixed).toContain('aria-label="Copy answer: Incremental"');
  });

  it("offers dismiss only for async questions", () => {
    expect(renderPanel()).toContain("data-pending-user-input-dismiss");
    expect(renderPanel({ ...prompt, dismissible: false })).not.toContain(
      "data-pending-user-input-dismiss",
    );
  });

  it("starts expanded so the question and its options are visible", () => {
    const markup = renderPanel();

    expect(markup).toContain("Approach");
    expect(markup).toContain("Which approach should the migration take?");
    expect(markup).toContain("Incremental");
    expect(markup).toContain("Big bang");
  });

  it("shows a Back control in the card from the second question on, never on the first", () => {
    const two: PendingUserInput = {
      ...prompt,
      questions: [prompt.questions[0]!, { ...prompt.questions[0]!, id: "question-2" }],
    };
    const render = (questionIndex: number) =>
      renderToStaticMarkup(
        <ComposerPendingUserInputPanel
          pendingUserInputs={[two]}
          respondingRequestIds={[]}
          answers={{}}
          questionIndex={questionIndex}
          onToggleOption={() => {}}
          onAdvance={() => {}}
          onBack={() => {}}
          onDismiss={() => {}}
        />,
      );
    expect(render(0)).not.toContain("Back to the previous question");
    const second = render(1);
    expect(second).toContain('aria-label="Back to the previous question"');
    expect(second).toContain("pointer-coarse:min-h-11");
    expect(second).toContain("data-pending-user-input-review");
  });
});
