import {
  EnvironmentId,
  ThreadId,
  WS_METHODS,
  type DirectorSessionRow,
  type WorkspaceAgent,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { act, createElement, type ComponentProps } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { SessionsView } from "./SessionsView";

const transport = vi.hoisted(() => ({
  list: vi.fn(),
  send: vi.fn(),
  interrupt: vi.fn(),
  refresh: vi.fn(),
  rows: [] as DirectorSessionRow[],
  error: null as string | null,
}));

vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  createEnvironmentRpcQueryAtomFamily:
    (_: unknown, options: { tag: string }) => (target: unknown) => {
      transport.list(options.tag, target);
      return target;
    },
  createEnvironmentRpcCommand: (_: unknown, options: { tag: string }) => options.tag,
}));
vi.mock("../../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: transport.error ? null : { sessions: transport.rows },
    error: transport.error,
    refresh: transport.refresh,
  }),
}));
vi.mock("../../state/threads", () => ({ threadEnvironment: { interruptTurn: "interruptTurn" } }));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (tag: string) =>
    tag === WS_METHODS.directorSessionsAct
      ? transport.send
      : tag === "interruptTurn"
        ? transport.interrupt
        : undefined,
}));
vi.mock("react-native", () => ({ View: "div", Pressable: "button" }));
vi.mock("../../components/AppText", () => ({ AppText: "span" }));
vi.mock("../../components/GlassSurface", () => ({ GlassSurface: "section" }));
vi.mock("../settings/AgentAvatar", () => ({ AgentAvatar: () => null }));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "light" }),
}));
vi.mock("./CalmRow", () => ({
  CalmButton: (props: {
    label: string;
    accessibilityLabel?: string;
    onPress: () => void;
    disabled?: boolean;
  }) =>
    createElement(
      "button",
      {
        "aria-label": props.accessibilityLabel ?? props.label,
        disabled: props.disabled,
        onClick: props.onPress,
      },
      props.label,
    ),
}));
vi.mock("../../components/SegmentedControl", () => ({
  SegmentedControl: (props: {
    options: readonly { value: string; label: string }[];
    onSelect: (value: string) => void;
  }) =>
    props.options.map((option) =>
      createElement(
        "button",
        {
          key: option.value,
          "aria-label": option.label,
          onClick: () => props.onSelect(option.value),
        },
        option.label,
      ),
    ),
}));
vi.mock("./ItemTranscript", () => ({
  ItemTranscript: (props: { threadId: ThreadId; onOpen: () => void; onClose: () => void }) => (
    <div>
      {props.threadId}
      <button aria-label="Open Full Thread" onClick={props.onOpen} />
      <button aria-label="Close" onClick={props.onClose} />
    </div>
  ),
}));

const environmentId = EnvironmentId.make("home");
const agent = { profile: { name: "Sales", id: "sales" } } as WorkspaceAgent;
const defaults = {
  environmentId,
  company: "All",
  agents: new Map([["sales", agent]]),
  onOpen: vi.fn(),
} as const;
let renderer: ReactTestRenderer;
const success = { _tag: "Success", value: { ok: true } };
function session(
  title: string,
  group: DirectorSessionRow["group"],
  extra: Partial<DirectorSessionRow> = {},
): DirectorSessionRow {
  return {
    threadId: ThreadId.make(title),
    title,
    group,
    startedBy: "agent",
    agentId: "sales",
    itemId: null,
    pendingRequests: [],
    modelLabel: null,
    lastActivity: "2026-11-22T09:00:00Z",
    ...extra,
  };
}
async function render(props: Partial<ComponentProps<typeof SessionsView>> = {}) {
  await act(() => {
    renderer = create(<SessionsView {...defaults} {...props} />);
  });
}
const text = () =>
  renderer.root
    .findAllByType("span")
    .map((node) => node.children.join(""))
    .join("\n");
const button = (label: string) =>
  renderer.root.find((node) => node.type === "button" && node.props["aria-label"] === label);
const press = (label: string) => act(async () => button(label).props.onClick());

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.resetAllMocks();
  transport.rows = [];
  transport.error = null;
  transport.send.mockResolvedValue(success);
  transport.interrupt.mockResolvedValue(success);
});
afterEach(async () => {
  await act(() => renderer?.unmount());
  vi.unstubAllGlobals();
});

it("requests agent sessions first, then includes personal sessions under All", async () => {
  transport.rows = [
    session("your task", "stopped", { startedBy: "you", agentId: null }),
    session("fix the invoice", "running"),
  ];
  await render();
  expect(transport.list).toHaveBeenLastCalledWith(WS_METHODS.directorSessionsList, {
    environmentId,
    input: { scope: "agents" },
  });
  expect(text()).toContain("Fix the Invoice");
  expect(text()).not.toContain("Your Task");
  await press("All");
  expect(transport.list).toHaveBeenLastCalledWith(WS_METHODS.directorSessionsList, {
    environmentId,
    input: { scope: "all" },
  });
  expect(text()).toContain("Your Task");
  transport.refresh.mockImplementationOnce(() => {
    transport.rows = transport.rows.filter((row) => row.startedBy === "agent");
  });
  await press("Archive Your Task");
  expect(transport.send).toHaveBeenCalledWith({
    environmentId,
    input: { threadId: "your task", action: "archive" },
  });
  expect(text()).not.toContain("Your Task");
  expect(text()).toContain("Fix the Invoice");
});

it("preserves refused stopped work, shows server prose and discloses technical details on demand", async () => {
  transport.rows = [session("guarded", "stopped")];
  transport.send.mockResolvedValueOnce({
    _tag: "Failure",
    cause: Cause.fail({ detail: "This session is protected.\nError: busy" }),
  });
  await render();
  await press("Archive Guarded");
  expect(text()).toContain("Guarded");
  expect(text()).toContain("This session is protected.");
  expect(text()).not.toContain("Error: busy");
  expect(transport.refresh).not.toHaveBeenCalled();
  await act(() =>
    renderer.root
      .find((node) => node.type === "button" && !!node.props.accessibilityState)
      .props.onPress(),
  );
  expect(text()).toContain("Error: busy");
});

it("serializes duplicate resume taps until the server replies", async () => {
  transport.rows = [session("stopped", "stopped")];
  const deferred = Promise.withResolvers<typeof success>();
  transport.send.mockReturnValueOnce(deferred.promise);
  await render();
  await act(() => {
    const click = button("Resume Stopped").props.onClick;
    click();
    click();
  });
  expect(transport.send).toHaveBeenCalledTimes(1);
  expect(transport.send).toHaveBeenCalledWith({
    environmentId,
    input: { threadId: "stopped", action: "resume" },
  });
  expect(button("Archive Stopped").props.disabled).toBe(true);
  await act(async () => deferred.resolve(success));
  expect(transport.refresh).toHaveBeenCalledOnce();
  expect(text()).toContain("Resume Requested");
});

it("settles a finished session through the owner action without archiving it", async () => {
  transport.rows = [session("finished invoice", "finished"), session("busy", "running")];
  await render();
  await press("Settle Finished Invoice");
  expect(transport.send).toHaveBeenCalledWith({
    environmentId,
    input: { threadId: "finished invoice", action: "settle" },
  });
  expect(text()).toContain("Settle Requested");
  expect(() => button("Settle Busy")).toThrow();
});

it("archives only the visible finished group and reports partial acceptance", async () => {
  transport.rows = [
    session("done", "finished"),
    session("protected", "finished"),
    session("still running", "running"),
    session("unassigned", "finished", { agentId: null }),
    session("another company", "finished", { agentId: "engineering" }),
    session("personal", "finished", { startedBy: "you", agentId: null }),
  ];
  transport.send.mockResolvedValueOnce(success).mockResolvedValueOnce({
    _tag: "Failure",
    cause: Cause.fail({ detail: "This session is protected." }),
  });
  await render({ company: "Acme Studios" });
  await press("All");
  await press("Archive All Finished Sessions");
  expect(transport.send.mock.calls.map(([request]) => request.input)).toEqual([
    { threadId: "done", action: "archive" },
    { threadId: "protected", action: "archive" },
  ]);
  expect(text()).toContain("Archive Requested for 1 Session. 1 Session Could Not Be Archived.");
  expect(text()).toContain("Protected");
  expect(transport.refresh).toHaveBeenCalledOnce();
});

it("opens board-only questions with the board and runtime questions in their thread", async () => {
  transport.rows = [
    session("board", "waiting", { itemId: "board-item" }),
    session("runtime", "waiting", { itemId: "board-item", pendingRequests: ["runtime"] }),
  ];
  const onAnswerBoardItem = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
  await render({ onAnswerBoardItem });
  await press("Answer Board");
  expect(onAnswerBoardItem).toHaveBeenCalledWith("board-item");
  expect(defaults.onOpen).not.toHaveBeenCalled();
  await press("Answer Board");
  expect(defaults.onOpen).toHaveBeenCalledWith("board");
  await press("Answer Runtime");
  expect(defaults.onOpen).toHaveBeenLastCalledWith("runtime");
  expect(onAnswerBoardItem).toHaveBeenCalledTimes(2);
});

it("watches a running personal session, returns to the list, and interrupts its run", async () => {
  transport.rows = [session("personal", "running", { startedBy: "you", agentId: null })];
  await render();
  await press("All");
  await press("Watch Personal");
  await press("Open Full Thread");
  expect(defaults.onOpen).toHaveBeenCalledWith("personal");
  await press("Close");
  await press("Stop Personal");
  expect(transport.interrupt).toHaveBeenCalledWith({
    environmentId,
    input: { threadId: "personal" },
  });
  expect(text()).toContain("Session Stopped");
  expect(transport.refresh).toHaveBeenCalledOnce();
});

it("keeps every finished session visible when all archive requests are refused", async () => {
  transport.rows = [session("held", "finished")];
  transport.send.mockResolvedValue({
    _tag: "Failure",
    cause: Cause.fail({ detail: "The session is pinned." }),
  });
  await render();
  await press("Archive All Finished Sessions");
  expect(text()).toContain("Archive Requested for 0 Sessions. 1 Session Could Not Be Archived.");
  expect(transport.refresh).not.toHaveBeenCalled();
  await press("Open Held");
  expect(defaults.onOpen).toHaveBeenCalledWith("held");
});

it("lets the owner retry a list error without exposing diagnostic text on the list", async () => {
  transport.error = "Error: transport closed";
  await render();
  expect(text()).toContain("Could Not Load Sessions");
  expect(text()).not.toContain(transport.error);
  expect(text()).not.toContain("No Matching Sessions");
  await press("Try Again");
  expect(transport.refresh).toHaveBeenCalledOnce();
});
