import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { ProviderInstanceId, type RoutingDecision } from "@t3tools/contracts";
import {
  attachedSkills,
  attachedSkillChoices,
  isEffortStepDown,
  judgedBy,
  pickSummary,
  predictionSummary,
  RoutedPickLine,
  useRoutingPicks,
} from "./routingPicks";

const claude = ProviderInstanceId.make("claude");
const decision = (overrides: Partial<RoutingDecision> = {}): RoutingDecision => ({
  commandId: "command",
  threadId: "thread",
  messageId: "message-1",
  decidedAt: "2026-10-03T08:00:00.000Z",
  mode: "automatic",
  judge: "jev",
  capability: "advanced",
  effort: "high",
  fromInstanceId: claude,
  fromModel: "sonnet",
  fromEffort: null,
  toInstanceId: claude,
  toModel: "opus",
  toEffort: "high",
  applied: true,
  reason: "Jev: high effort.",
  overridden: false,
  ...overrides,
});
let renderer: ReactTestRenderer | undefined;
const render = async (value: RoutingDecision) => {
  useRoutingPicks.setState({ picks: { [value.messageId!]: value } });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await act(async () => {
    renderer = create(<RoutedPickLine messageId={value.messageId!} />);
  });
  // JSX interpolation splits one sentence into several text nodes; read them as the page does.
  const flatten = (node: unknown): string =>
    typeof node === "string"
      ? node
      : node && typeof node === "object" && "children" in node
        ? ((node as { children: unknown[] | null }).children ?? []).map(flatten).join("")
        : "";
  return flatten(renderer!.toJSON());
};
const flattenTree = (): string => {
  const flatten = (node: unknown): string =>
    typeof node === "string"
      ? node
      : node && typeof node === "object" && "children" in node
        ? ((node as { children: unknown[] | null }).children ?? []).map(flatten).join("")
        : "";
  return flatten(renderer!.toJSON());
};
afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  useRoutingPicks.setState({ picks: {} });
  vi.unstubAllGlobals();
});

it("keeps an ordinary pick out of the timeline; the Auto-Pilot popover explains it", async () => {
  expect(await render(decision())).toBe("");
  expect(
    await render(decision({ judge: "reused", reason: "Kept this thread's model and effort." })),
  ).toBe("");
  expect(judgedBy({ judge: "reused" })).toBe("Same as the last message");
  expect(attachedSkills({ skillName: "managed:go" })).toEqual(["go"]);
});

it("uses stable skill identity independently of its display name", () => {
  expect(
    attachedSkillChoices(decision({ skillNames: ["Reel Review"], skillIds: ["reel-review"] })),
  ).toEqual([{ id: "reel-review", name: "Reel Review" }]);
});

it("names a split by what it did, not by a model", () => {
  const split = decision({
    toModel: "sonnet",
    split: {
      confidence: 0.9,
      children: [
        { threadId: "thread:split:1:0", title: "Fix export" },
        { threadId: "thread:split:1:1", title: "Persist theme" },
      ],
    },
  });
  expect(pickSummary(split)).toBe("Split into 2 threads");
});

it("includes account display name and fallback model effort in pick and prediction summaries", () => {
  const accounts = [
    {
      instanceId: claude,
      name: "Claude 2",
      models: [{ slug: "opus", name: "Claude Opus 4.7" }],
    },
  ];
  expect(pickSummary(decision({ toEffort: null, fromEffort: "medium" }), accounts)).toBe(
    "Claude Opus 4.7 · medium effort on Claude 2",
  );
  expect(
    predictionSummary(
      {
        instanceId: claude,
        model: "opus",
        modelName: "Claude Opus 4.7",
        effort: "high",
        basis: "local",
      },
      accounts,
    ),
  ).toBe("Claude Opus 4.7 · high effort on Claude 2");
});

it("offers a stronger model after a move to another account, and sets the composer up for it", async () => {
  const { useComposerDraftStore } = await import("../../composerDraftStore");
  const { EnvironmentId, ThreadId } = await import("@t3tools/contracts");
  const setModelSelection = vi.fn();
  const setPrompt = vi.fn();
  useComposerDraftStore.setState({ setModelSelection, setPrompt } as never);
  const openrouter = ProviderInstanceId.make("openrouter");
  const moved = decision({
    capability: "basic",
    toInstanceId: openrouter,
    toModel: "deepseek/deepseek-v4.1-flash-1017",
  });
  useRoutingPicks.setState({ picks: { [moved.messageId!]: moved } });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const threadRef = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
  await act(async () => {
    renderer = create(
      <RoutedPickLine messageId={moved.messageId!} threadRef={threadRef} isLatestMessage />,
    );
  });
  const button = renderer!.root.findByProps({ "data-wb-try-stronger": "" });
  expect(flattenTree()).toContain("Auto-Pilot used deepseek/deepseek-v4.1-flash-1017");
  await act(async () => button.props.onClick());
  expect(setModelSelection).toHaveBeenCalledWith(
    threadRef,
    { instanceId: claude, model: "sonnet" },
    { explicit: true },
  );
  expect(setPrompt).toHaveBeenCalledWith(threadRef, "That didn't work. Please try that again.");
});

it("offers nothing for a pick that kept or raised the model", async () => {
  useRoutingPicks.setState({ picks: { "message-1": decision() } });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { EnvironmentId, ThreadId } = await import("@t3tools/contracts");
  await act(async () => {
    renderer = create(
      <RoutedPickLine
        messageId="message-1"
        isLatestMessage
        threadRef={{ environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") }}
      />,
    );
  });
  expect(renderer!.root.findAllByProps({ "data-wb-try-stronger": "" })).toHaveLength(0);
});

it("removes the retry action from an older message when a later decision arrives", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { EnvironmentId, ThreadId } = await import("@t3tools/contracts");
  const older = decision({ capability: "basic", toModel: "small" });
  useRoutingPicks.setState({ picks: { "message-1": older } });
  await act(async () => {
    renderer = create(
      <RoutedPickLine
        messageId="message-1"
        isLatestMessage
        threadRef={{ environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") }}
      />,
    );
  });
  expect(renderer!.root.findAllByProps({ "data-wb-try-stronger": "" })).toHaveLength(1);
  await act(async () => {
    useRoutingPicks.getState().addPicks([
      decision({
        messageId: "message-2",
        commandId: "second",
        decidedAt: "2026-10-03T08:01:00.000Z",
      }),
    ]);
  });
  expect(renderer!.root.findAllByProps({ "data-wb-try-stronger": "" })).toHaveLength(0);
});

it("treats an effort step-down as eligible for retry and shows fromEffort -> toEffort", async () => {
  expect(isEffortStepDown("high", "low")).toBe(true);
  expect(isEffortStepDown("low", "high")).toBe(false);
  const { useComposerDraftStore } = await import("../../composerDraftStore");
  const { EnvironmentId, ThreadId } = await import("@t3tools/contracts");
  const setModelSelection = vi.fn();
  const setPrompt = vi.fn();
  useComposerDraftStore.setState({ setModelSelection, setPrompt } as never);
  const steppedDown = decision({
    capability: "standard",
    fromModel: "opus",
    toModel: "opus",
    fromEffort: "high",
    toEffort: "low",
  });
  useRoutingPicks.setState({ picks: { [steppedDown.messageId!]: steppedDown } });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const threadRef = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
  await act(async () => {
    renderer = create(
      <RoutedPickLine messageId={steppedDown.messageId!} threadRef={threadRef} isLatestMessage />,
    );
  });
  const button = renderer!.root.findByProps({ "data-wb-try-stronger": "" });
  expect(flattenTree()).toContain(
    "Auto-Pilot used opus · low effort (high -> low) for this message.",
  );
  await act(async () => button.props.onClick());
  expect(setModelSelection).toHaveBeenCalledWith(
    threadRef,
    { instanceId: claude, model: "opus", options: [{ id: "effort", value: "high" }] },
    { explicit: true },
  );
});
