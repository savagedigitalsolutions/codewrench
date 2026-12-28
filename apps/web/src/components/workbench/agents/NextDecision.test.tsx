// @vitest-environment jsdom
import { DirectorItemId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { makeBoard, makeItem } from "@t3tools/shared/director2Fixtures";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { useWorkbenchStore } from "../workbenchStore";
import { registerWorkbenchTabOpener } from "../workbenchTabs";
import { toastManager } from "../../ui/toast";
import { requestNextDecision } from "./decisionRequest";
import { buttonNamed, todayProps, typeInto } from "./director2.testUtils";
import { NextDecision } from "./NextDecision";
import { TodayView } from "./TodayView";

const previous = useWorkbenchStore.getState();
let root: Root;
let container: HTMLDivElement;
const question = makeItem({
  id: DirectorItemId.make("job-a"),
  title: "Review Preview",
  state: "needs_owner",
  question: "Which revision should we use?",
  questionFirstAskedAt: "2026-10-30T07:00:00Z",
  questionTimesAsked: 3,
  directorChecked: "The preview returned a missing page.",
  threadId: ThreadId.make("exact-thread"),
  projectId: ProjectId.make("preview-site"),
});
const other = makeItem({
  ...question,
  id: DirectorItemId.make("job-b"),
  title: "Review Release",
  questionFirstAskedAt: null,
  directorChecked: null,
  latestAssistantPreview: "All checks passed",
  acceptance: [{ kind: "command", target: "test" }],
});
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
async function close() {
  await act(async () =>
    dialog()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
  );
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useWorkbenchStore.setState({ mode: "agent", agentView: "today", company: "Acme Studio" });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  registerWorkbenchTabOpener(null);
  useWorkbenchStore.setState(previous);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("cycles canonical asks once without scrolling, submitting, changing company or clearing the draft", async () => {
  const props = todayProps(makeBoard({ mode: "live", items: [question, question, other] }));
  act(() => root.render(<TodayView {...props} />));
  expect(container.querySelectorAll(".calm-decision-trigger")).toHaveLength(2);
  const composer = container.querySelector("textarea")!;
  typeInto(composer, "Unsaved question");
  composer.focus();
  container.scrollTop = 75;
  const next = () => act(async () => requestNextDecision(props.environmentId!));
  await next();
  expect(dialog()?.textContent).toContain("job-a");
  expect(dialog()?.textContent).toContain("Client Delivery Desk");
  expect(dialog()?.textContent).toContain("preview-site");
  expect(dialog()?.textContent).toContain("today-test");
  expect(dialog()?.textContent).toContain("3h · Asked 3 Times");
  expect(dialog()?.textContent).toContain("The preview returned a missing page.");
  await close();
  expect(document.activeElement).toBe(composer);
  await next();
  expect(dialog()?.textContent).toContain("job-b");
  expect(dialog()?.textContent).toContain("First AskedUnknown");
  expect(dialog()?.textContent).toContain("No verified step recorded.");
  await close();
  await next();
  await act(async () => buttonNamed(dialog()!, "Open Thread")!.click());
  expect(props.onOpen).toHaveBeenCalledWith(
    { environmentId: props.environmentId, threadId: "exact-thread" },
    "agent-desk",
  );
  expect(composer.value).toBe("Unsaved question");
  expect(container.scrollTop).toBe(75);
  expect(useWorkbenchStore.getState().company).toBe("Acme Studio");
  expect(props.command.run).not.toHaveBeenCalled();
  expect(props.onAddOutcome).not.toHaveBeenCalled();
});

it("never broadens an empty filter, opens a deferred ask or retries a stale request", async () => {
  const toast = vi.spyOn(toastManager, "add");
  const props = todayProps(
    makeBoard({
      mode: "live",
      items: [question, other, { ...other, id: DirectorItemId.make("job-c") }],
    }),
    {
      notNow: [{ key: "director:job-a", at: "2026-10-30T09:30:00Z" }],
    },
  );
  act(() => root.render(<TodayView {...props} />));
  const filter = buttonNamed(container, /^PRs/)!;
  act(() => filter.click());
  await act(async () => requestNextDecision(props.environmentId!));
  expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "No Matching Decisions" }));
  expect(dialog()).toBeNull();
  expect(filter.getAttribute("aria-pressed")).toBe("true");
  act(() => buttonNamed(container, /^All\d/)!.click());
  expect(dialog()).toBeNull();
  await act(async () => requestNextDecision(EnvironmentId.make("different-host")));
  expect(dialog()).toBeNull();
  await act(async () => requestNextDecision(props.environmentId!));
  expect(dialog()?.textContent).toContain("job-b");
  await close();
  await act(async () => requestNextDecision(props.environmentId!));
  expect(dialog()?.textContent).toContain("job-c");
  expect(props.command.run).not.toHaveBeenCalled();
});

it("opens over Work after a tab mount and drops the exact sheet when the job disappears", async () => {
  const props = todayProps(makeBoard({ mode: "live", items: [question] }));
  useWorkbenchStore.setState({ mode: "thread", agentView: "work" });
  registerWorkbenchTabOpener(previous.setMode);
  requestNextDecision(props.environmentId!);
  const render = (loading: boolean, decisions: typeof props.inbox.decisions) =>
    act(async () =>
      root.render(
        <NextDecision {...props} decisions={decisions} loading={loading} unavailable={false} />,
      ),
    );
  await render(true, props.inbox.decisions);
  expect(dialog()).toBeNull();
  await render(false, props.inbox.decisions);
  expect(dialog()?.textContent).toContain("job-a");
  expect(useWorkbenchStore.getState().agentView).toBe("work");
  await render(false, []);
  expect(dialog()).toBeNull();
  await act(async () => requestNextDecision(props.environmentId!));
  await render(false, props.inbox.decisions);
  expect(dialog()).toBeNull();
  expect(props.command.run).not.toHaveBeenCalled();
});

it("opens a voice ask for inspection without marking it done, even on a repeated command", async () => {
  const props = todayProps(makeBoard(), {
    voice: [{ sequence: 7, at: "2026-10-30T09:00:00Z", text: "Review the preview.", why: null }],
  });
  act(() => root.render(<TodayView {...props} />));
  await act(async () => requestNextDecision(props.environmentId!));
  expect(dialog()?.textContent).toContain("Review the preview.");
  await act(async () => requestNextDecision(props.environmentId!));
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
  await close();
  expect(props.onVoiceAskDone).not.toHaveBeenCalled();
  expect(props.command.run).not.toHaveBeenCalled();
});

it("cancels navigation when leaving a loading view and never opens a stale board on error", async () => {
  const props = todayProps(makeBoard({ mode: "live", items: [question] }));
  act(() => root.render(<TodayView {...props} boardLoading />));
  await act(async () => requestNextDecision(props.environmentId!));
  act(() => previous.setMode("code"));
  act(() => previous.setMode("agent"));
  await act(async () => root.render(<TodayView {...props} />));
  expect(dialog()).toBeNull();
  act(() => root.render(<TodayView {...props} boardError="Offline" />));
  await act(async () => requestNextDecision(props.environmentId!));
  expect(dialog()).toBeNull();
  expect(props.command.run).not.toHaveBeenCalled();
});

it("does not mount a remembered conversation when arriving from Code", async () => {
  useWorkbenchStore.setState({ mode: "code", agentView: "conversation" });
  registerWorkbenchTabOpener(previous.setMode);
  const props = todayProps(makeBoard({ mode: "live", items: [question] }));
  requestNextDecision(props.environmentId!);
  expect(useWorkbenchStore.getState().agentView).toBe("today");
  await act(async () => root.render(<TodayView {...props} />));
  expect(dialog()?.textContent).toContain("job-a");
  expect(props.command.run).not.toHaveBeenCalled();
});

it("requires the kernel receipt for the selected job and current finish", async () => {
  const done = makeItem({
    state: "done",
    updatedAt: "2026-10-30T10:00:00Z",
    latestAssistantPreview: "It passed",
  });
  const receipt = {
    itemId: done.id,
    kind: "item.complete",
    actor: "kernel",
    at: done.updatedAt,
    sequence: 2,
    summary: "Finished",
    initiativeId: null,
    laneAgentId: null,
    detail: JSON.stringify({ detail: "Verified the preview heading." }),
  } as const;
  const render = async (valid: boolean) => {
    const props = todayProps(
      makeBoard({
        mode: "live",
        items: [done],
        recentEvents: [
          { ...receipt, itemId: question.id, sequence: 5 },
          { ...receipt, actor: "worker", sequence: 4 },
          { ...receipt, at: "2026-10-29T07:00:00Z", sequence: 3 },
          { ...receipt, detail: valid ? receipt.detail : "malformed" },
        ],
      }),
    );
    await act(async () => root.render(<TodayView {...props} />));
  };
  await render(false);
  await act(async () => buttonNamed(container, "View Work")!.click());
  expect(dialog()?.textContent).toContain("No verified step recorded.");
  expect(dialog()?.textContent).not.toContain("Verified the preview heading.");
  await render(true);
  expect(dialog()?.textContent).toContain("Verified the preview heading.");
});

it("shows the upcoming retry with no automatic retry", async () => {
  const props = todayProps(
    makeBoard({
      mode: "live",
      items: [
        makeItem({ holdReason: "backoff", attempts: 1, nextAttemptAt: "2026-10-30T11:00:00Z" }),
      ],
    }),
  );
  act(() => root.render(<TodayView {...props} />));
  await act(async () => buttonNamed(container, "View Work")!.click());
  expect(dialog()?.textContent).toContain("Next Retry");
  expect(dialog()?.textContent).toContain("7:00 AM EDT");
  expect(props.command.run).not.toHaveBeenCalled();
});
