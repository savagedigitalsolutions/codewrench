// @vitest-environment jsdom
// @effect-diagnostics nodeBuiltinImport:off -- reads local CSS stylesheets for specificity regression testing.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { DirectorItemId } from "@t3tools/contracts";
import { makeBoard, makeItem } from "@t3tools/shared/director2Fixtures";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { useWorkbenchStore } from "../workbenchStore";
import { DirectorTabs } from "./DirectorTabs";
import { TodayView } from "./TodayView";
import { buttonNamed, todayProps, typeInto } from "./director2.testUtils";

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("uses the visible decisions for the tab badge and headline, and orders urgent work first", () => {
  const props = todayProps(
    makeBoard({
      mode: "live",
      items: [
        makeItem({
          id: DirectorItemId.make("later"),
          state: "needs_owner",
          title: "Choose a Date",
        }),
        makeItem({
          id: DirectorItemId.make("snoozed"),
          state: "needs_owner",
          title: "Snoozed Decision",
        }),
        makeItem({
          id: DirectorItemId.make("urgent"),
          state: "needs_owner",
          priority: "urgent",
          title: "Approve the Budget",
        }),
      ],
    }),
    {
      notNow: [{ key: "director:snoozed", at: "2026-10-30T09:00:00Z" }],
      voice: [{ sequence: 1, at: "2026-10-30T09:00:00Z", text: "Check the quote.", why: null }],
    },
  );
  act(() =>
    root.render(
      <>
        <DirectorTabs view="today" inbox={props.inbox} onSelect={vi.fn()} />
        <TodayView {...props} />
      </>,
    ),
  );
  const rows = container.querySelectorAll("[data-wb-calm-decide] ul > li");
  expect(rows).toHaveLength(3);
  expect(rows[0]?.textContent).toContain("Approve the Budget");
  expect(container.querySelector(".calm-tab-count")?.textContent).toBe(rows.length + " Need You");
  expect(container.querySelector(".calm-summary")?.textContent).toContain(
    rows.length + " decisions need you.",
  );
});

it("keeps failures with the Director and shows a plain status when expanded", () => {
  const raw = "grep: /srv/private/tasks: No such file or directory";
  const props = todayProps(
    makeBoard({
      mode: "live",
      items: [
        // The Director takes a final failure back as queued work.
        makeItem({
          state: "queued",
          title: "Check the Gallery",
          lastError: raw,
          handlingReason: "final_failure",
        }),
      ],
    }),
  );
  act(() => root.render(<TodayView {...props} />));
  expect(container.textContent).toContain("Nothing Needs You");
  const decide = container.querySelector('section[aria-labelledby$="-decide"]')!;
  expect(decide.textContent).not.toContain("Check the Gallery");
  // Stuck and Why names it with a plain reason, never the raw error.
  const stuck = container.querySelector('[data-status="stuck"]')!;
  expect(stuck.textContent).toContain("Check the Gallery");
  expect(stuck.textContent).toContain("The Director is deciding what to do next.");
  act(() => buttonNamed(container, /The Director Is Handling/)!.click());
  const quiet = container.querySelector('[aria-label="Handled by the Director"]')!;
  expect(quiet.textContent).toContain("Check the Gallery");
  expect(quiet.querySelectorAll("button")).toHaveLength(1);
  expect(quiet.textContent).not.toMatch(/failed \d+ times?/i);
  expect(container.textContent).not.toContain(raw);
  act(() => buttonNamed(container, /The Director Is Handling/)!.click());
  expect(decide.textContent).not.toContain("Check the Gallery");
});

it("keeps a failed composer draft and clears it after a successful retry", async () => {
  const onAddOutcome = vi.fn(async () => false);
  act(() => root.render(<TodayView {...todayProps()} onAddOutcome={onAddOutcome} />));
  const box = container.querySelector("textarea")!;
  typeInto(box, "Review the quotes");
  const send = buttonNamed(container, "Send")!;
  await act(async () => send.click());
  expect(box.value).toBe("Review the quotes");
  onAddOutcome.mockResolvedValueOnce(true);
  await act(async () => send.click());
  expect(onAddOutcome).toHaveBeenCalledWith("Review the quotes");
  expect(box.value).toBe("");
});

it("shows a neutral loading state and retries a failed board without exposing transport errors", () => {
  const props = todayProps(null);
  act(() => root.render(<TodayView {...props} boardLoading />));
  expect(container.querySelector('[role="status"]')).toBeTruthy();
  expect(container.textContent).not.toContain("Nothing Needs You");
  act(() => root.render(<TodayView {...props} boardError="Error: /home/server/board" />));
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Could not load");
  expect(container.textContent).not.toContain("/home/server");
  act(() => buttonNamed(container, "Try Again")!.click());
  expect(props.onRetryBoard).toHaveBeenCalledOnce();
});

it("keeps setup reachable when the board and roster confirm it is needed", () => {
  const props = todayProps(makeBoard({ directorAgentId: null }));
  act(() => root.render(<TodayView {...props} setupNeeded director={null} />));
  expect(container.querySelector("textarea")?.disabled).toBe(true);
  act(() => buttonNamed(container, "Finish Setup")!.click());
  expect(props.onFinishSetup).toHaveBeenCalledOnce();
});

it("splits Decide into headed groups, aged from the first ask, with stale asks last", () => {
  const props = todayProps(
    makeBoard({
      mode: "live",
      items: [
        makeItem({
          id: DirectorItemId.make("old"),
          state: "needs_owner",
          title: "Old Venue Question",
          question: "Which venue address should the crew use?",
          priority: "low",
          createdAt: "2026-10-20T10:00:00Z",
          // A later touch does not make the ask look new.
          updatedAt: "2026-10-30T09:00:00Z",
        }),
        makeItem({
          id: DirectorItemId.make("fresh"),
          state: "needs_owner",
          title: "Lens Kit",
          question: "Which lens kit should the second shooter bring?",
          priority: "low",
          createdAt: "2026-10-30T09:00:00Z",
        }),
        makeItem({
          id: DirectorItemId.make("merge"),
          state: "needs_owner",
          title: "Footer Change",
          question: "PR #12 changes the footer. Approve merging it?",
          createdAt: "2026-10-29T10:00:00Z",
        }),
        makeItem({
          id: DirectorItemId.make("renew"),
          state: "needs_owner",
          title: "Claude Sign-In",
          question: "Can you renew the Claude 2 sign-in before December 5?",
          createdAt: "2026-10-30T09:59:40Z",
        }),
      ],
    }),
  );
  act(() => root.render(<TodayView {...props} />));
  const groups = [...container.querySelectorAll("[data-wb-calm-decide] section")].map((group) => [
    group.querySelector("h3")?.firstChild?.textContent,
    [...group.querySelectorAll("li .calm-copy strong")].map((title) => title.textContent),
  ]);
  expect(groups).toEqual([
    ["Approvals", ["Footer Change"]],
    ["Questions", ["Lens Kit", "Old Venue Question"]],
    ["Access and Sign-Ins", ["Claude Sign-In"]],
  ]);
  const ages = [...container.querySelectorAll("[data-wb-calm-decide] .calm-decision-age")].map(
    (chip) => chip.textContent,
  );
  expect(ages).toEqual(["1d", "1h", "10dStale", "Under 1m"]);
  expect(container.querySelector("[data-wb-calm-decide] h3")?.id).toBeTruthy();
});

it("opens the focused Director decision sheet when opened from a notification and expands deferred items", () => {
  const scrollIntoView = vi.fn();
  Element.prototype.scrollIntoView = scrollIntoView;
  const props = todayProps(
    makeBoard({
      mode: "live",
      items: [
        makeItem({
          id: DirectorItemId.make("item_focus_me"),
          state: "needs_owner",
          title: "Approve the Venue Contract",
          question: "Ready to sign the venue contract?",
        }),
        makeItem({
          id: DirectorItemId.make("item_later_focus"),
          state: "needs_owner",
          title: "Deferred Studio Upgrade",
          question: "Upgrade studio lights?",
        }),
      ],
    }),
    {
      notNow: [{ key: "director:item_later_focus", at: "2026-10-30T09:00:00Z" }],
    },
  );

  act(() => {
    useWorkbenchStore.getState().openDirectorDecision("item_focus_me");
    root.render(<TodayView {...props} />);
  });
  const sheet = document.querySelector<HTMLElement>('[role="dialog"]');
  expect(sheet).toBeTruthy();
  expect(sheet?.textContent).toContain("Approve the Venue Contract");
  expect(useWorkbenchStore.getState().focusedDecisionKey).toBeNull();

  // Focusing a deferred (Not now) item expands the deferred section and opens its sheet.
  act(() => {
    useWorkbenchStore.getState().openDirectorDecision("item_later_focus");
    root.render(<TodayView {...props} />);
  });
  const laterDetails = container.querySelector("details");
  expect(laterDetails?.open).toBe(true);
  expect(useWorkbenchStore.getState().focusedDecisionKey).toBeNull();

  // Focusing an already-resolved item clears focus cleanly without throwing.
  act(() => {
    useWorkbenchStore.getState().openDirectorDecision("item_already_gone");
    root.render(<TodayView {...props} />);
  });
  expect(useWorkbenchStore.getState().focusedDecisionKey).toBeNull();
});

it("renders collapsed-by-default Daily Digest, filter chips, keyboard triage with auto-advance, batch toggle, and snoozed other decisions", async () => {
  const digest = {
    sequence: 9,
    at: "2026-10-30T08:00:00.000Z",
    kind: "digest.daily" as const,
    actor: "system" as const,
    itemId: null,
    initiativeId: null,
    laneAgentId: null,
    summary: "Done 2, doing 1, needs you 2.",
    detail: JSON.stringify({
      done: ["Published changelog"],
      doing: ["Building mobile release"],
      dryRun: false,
    }),
  };
  const props = todayProps(
    {
      ...makeBoard({
        mode: "live",
        items: [
          makeItem({
            id: DirectorItemId.make("item_urgent"),
            state: "needs_owner",
            title: "Production outage rollback",
            question: "Site down — approve rollback?",
            questionKind: "allow",
            updatedAt: "2026-10-30T09:50:00Z",
          }),
          makeItem({
            id: DirectorItemId.make("item_routine"),
            state: "needs_owner",
            title: "Rename button label",
            question: "Rename submit button?",
            questionKind: "allow",
            updatedAt: "2026-10-30T09:00:00Z",
          }),
        ],
      }),
      digest,
      waitingOnYou: {
        scannedAt: "2026-10-30T09:55:00Z",
        pullRequests: [
          {
            repo: "acme/app",
            number: 44,
            title: "Tighten sidebar spacing",
            url: "https://github.com/acme/app/pull/44",
          },
          {
            repo: "acme/app",
            number: 45,
            title: "Snoozed refactor",
            url: "https://github.com/acme/app/pull/45",
          },
        ],
        externalQuestions: [],
        deferred: [],
        caps: { perScan: 2, perDay: 6, open: 4 },
      },
    },
    {
      notNow: [{ key: "pr:https://github.com/acme/app/pull/45", at: "2026-10-30T09:00:00Z" }],
    },
  );
  (props.command.run as ReturnType<typeof vi.fn>).mockResolvedValue({
    initiativeId: null,
    itemId: null,
    board: null,
  });

  act(() => root.render(<TodayView {...props} />));

  // Daily Digest starts collapsed (does not leak summary inline) and expands on click, then dismisses.
  expect(container.textContent).toContain("Daily Digest");
  expect(container.textContent).not.toContain("Done 2, doing 1");
  const digestToggle = container.querySelector<HTMLButtonElement>(".calm-digest-toggle")!;
  act(() => digestToggle.click());
  expect(container.textContent).toContain("Done 2, doing 1");
  expect(container.textContent).toContain("Published changelog");
  act(() =>
    container.querySelector<HTMLButtonElement>('[aria-label="Dismiss Daily Digest"]')!.click(),
  );
  expect(container.querySelector("[data-wb-calm-digest]")).toBeNull();

  // Filter chips filter visible decisions cleanly.
  const prsChip = [...container.querySelectorAll<HTMLButtonElement>(".calm-filter-chip")].find(
    (btn) => btn.textContent?.includes("PRs"),
  )!;
  act(() => prsChip.click());
  expect(container.querySelectorAll("[data-wb-calm-decide] ul > li")).toHaveLength(1);
  expect(container.textContent).toContain("Tighten Sidebar Spacing");

  const allChip = [...container.querySelectorAll<HTMLButtonElement>(".calm-filter-chip")].find(
    (btn) => btn.textContent?.includes("All"),
  )!;
  act(() => allChip.click());
  expect(container.querySelectorAll("[data-wb-calm-decide] ul > li")).toHaveLength(3);

  // Batch Answer by Team toggle renders department batch UI.
  const batchToggle = container.querySelector<HTMLButtonElement>("[data-wb-calm-batch-toggle]")!;
  act(() => batchToggle.click());
  expect(container.querySelector("[data-wb-calm-batch]")).toBeTruthy();
  act(() => batchToggle.click());

  // Snoozed PR appears in Put Off With Not Now with Bring Back.
  const laterSummary = container.querySelector("details summary");
  expect(laterSummary?.textContent).toContain("Put Off With Not Now (1)");
  expect(container.querySelector("details")?.textContent).toContain("Snoozed Refactor");

  // Keyboard triage: j selects first item, 1 triggers quick-reply and auto-advances to second item.
  act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
  });
  let selectedRows = [
    ...container.querySelectorAll('[data-wb-calm-decide] li[data-selected="true"]'),
  ];
  expect(selectedRows).toHaveLength(1);
  expect(selectedRows[0]?.textContent).toContain("Production Outage Rollback");

  // Typing inside the composer textarea must NOT trigger triage hotkeys.
  const textarea = container.querySelector("textarea")!;
  act(() => {
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "1", bubbles: true }));
  });
  expect(props.command.run).not.toHaveBeenCalled();

  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "1", bubbles: true }));
    await Promise.resolve();
  });
  expect(props.command.run).toHaveBeenCalledWith(
    { _tag: "item.answer", itemId: "item_urgent", decision: "approve" },
    expect.objectContaining({ key: "answer-approve:item_urgent" }),
  );
  selectedRows = [...container.querySelectorAll('[data-wb-calm-decide] li[data-selected="true"]')];
  expect(selectedRows[0]?.textContent).toContain("Tighten Sidebar Spacing");
});

it("routes questions and chat to the Director conversation while preserving an explicit Add as Outcome override", async () => {
  const onAddOutcome = vi.fn(async () => true);
  const onAskDirector = vi.fn(async () => true);
  act(() =>
    root.render(
      <TodayView {...todayProps()} onAddOutcome={onAddOutcome} onAskDirector={onAskDirector} />,
    ),
  );
  const box = container.querySelector("textarea")!;

  // Question routes to Director chat by default and shows the override hint.
  typeInto(box, "What is running right now?");
  expect(container.querySelector('[data-wb-composer-route="chat"]')?.textContent).toContain(
    "Question",
  );
  await act(async () => buttonNamed(container, "Send")!.click());
  expect(onAskDirector).toHaveBeenCalledWith("What is running right now?");
  expect(onAddOutcome).not.toHaveBeenCalled();
  expect(box.value).toBe("");

  // Explicit override turns a question into an Outcome instead.
  typeInto(box, "How can we cut image processing latency?");
  await act(async () => buttonNamed(container, "Add as Outcome")!.click());
  expect(onAddOutcome).toHaveBeenCalledWith("How can we cut image processing latency?");
  expect(onAskDirector).toHaveBeenCalledTimes(1);
  expect(box.value).toBe("");

  // Work instruction routes straight to Outcome with no chat-routing hint.
  typeInto(box, "Ship the pricing page update");
  expect(container.querySelector('[data-wb-composer-route="chat"]')).toBeNull();
  await act(async () => buttonNamed(container, "Send")!.click());
  expect(onAddOutcome).toHaveBeenLastCalledWith("Ship the pricing page update");
  expect(onAskDirector).toHaveBeenCalledTimes(1);
});

it("keeps active Decide filter chips readable and pill-shaped inside [data-wb-agents]", () => {
  const calmCss = NodeFS.readFileSync(
    NodePath.resolve(import.meta.dirname, "calm-decision.css"),
    "utf8",
  );
  const workbenchCss = NodeFS.readFileSync(
    NodePath.resolve(import.meta.dirname, "../workbench.css"),
    "utf8",
  );
  const legacyButtonRules = [
    workbenchCss.match(/\[data-wb-agents\] button \{[^}]+\}/)?.[0],
    workbenchCss.match(/\[data-wb-agents\] button\[aria-pressed="true"\] \{[^}]+\}/)?.[0],
  ]
    .filter(Boolean)
    .join("\n");
  expect(legacyButtonRules).toContain('[data-wb-agents] button[aria-pressed="true"]');

  // Put calm-decision.css BEFORE the legacy rules so the test proves specificity wins
  // regardless of stylesheet bundle order.
  const style = document.createElement("style");
  style.textContent = `${calmCss}\n${legacyButtonRules}`;
  document.head.append(style);

  try {
    const props = todayProps(
      makeBoard({
        mode: "live",
        items: [
          makeItem({
            id: DirectorItemId.make("urgent_chip"),
            state: "needs_owner",
            priority: "urgent",
            title: "Approve Deploy",
          }),
          makeItem({
            id: DirectorItemId.make("normal_chip"),
            state: "needs_owner",
            priority: "normal",
            title: "Confirm Copy",
          }),
        ],
      }),
    );
    act(() => {
      root.render(
        <div data-wb-agents="">
          <TodayView {...props} />
        </div>,
      );
    });

    const activeChip = container.querySelector<HTMLButtonElement>(
      '.calm-filter-chip[data-active="true"]',
    );
    const inactiveChip = container.querySelector<HTMLButtonElement>(
      '.calm-filter-chip:not([data-active="true"])',
    );
    expect(activeChip).not.toBeNull();
    expect(inactiveChip).not.toBeNull();

    const activeStyle = window.getComputedStyle(activeChip!);
    const activeBg = activeStyle.getPropertyValue("background") || activeStyle.backgroundColor;
    expect(activeStyle.borderRadius).toBe("999px");
    expect(activeBg).toContain("var(--foreground)");
    expect(activeStyle.color).toContain("var(--background)");
    expect(activeBg).not.toContain("var(--accent)");

    const inactiveStyle = window.getComputedStyle(inactiveChip!);
    expect(inactiveStyle.borderRadius).toBe("999px");

    // Hovering an active chip must also out-specify [data-wb-agents] button:hover.
    expect(calmCss).toContain('[data-wb-agents] button.calm-filter-chip[data-active="true"]:hover');
  } finally {
    style.remove();
  }
});
