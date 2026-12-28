import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { act, createElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { ItemTranscript } from "./ItemTranscript";

const transport = vi.hoisted(() => ({
  status: "live",
  run: "running",
  pending: false,
  send: vi.fn(),
  call: vi.fn(),
}));
vi.mock("react-native", () => ({ TextInput: "input", View: "div" }));
vi.mock("expo-crypto", () => ({ randomUUID: () => crypto.randomUUID() }));
vi.mock("../../components/AppText", () => ({ AppText: "span" }));
vi.mock("./CalmRow", () => ({
  CalmButton: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
  }) => createElement("button", { disabled, onClick: onPress }, label),
}));
vi.mock("../voice/mobileDirectorCallContext", () => ({
  useMobileDirectorCall: () => ({ startCall: transport.call }),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => transport.send }));
vi.mock("../../state/entities", () => ({
  useThreadShell: () => ({ source: { pendingAccessRequest: transport.pending } }),
  useEnvironmentServerConfig: () => ({ settings: { director2: { voiceDirectorCall: true } } }),
}));
vi.mock("../../state/threads", () => ({
  threadEnvironment: { startTurn: "send" },
  useEnvironmentThread: (_: string, id: string) => ({
    status: transport.status,
    error: Option.none(),
    data: Option.some({
      thread: {
        id,
        title: "Check Changes",
        lineage: {},
        modelSelection: { model: "chosen" },
        interactionMode: "default",
        runtimeMode: "approval-required",
      },
      runs: [{ id: "run", status: transport.run }],
      runtimeRequests: [],
      turnItems: [{ runId: "run", type: "file_search", status: "running" }],
      messages: Array.from({ length: 100 }, (_, i) => ({
        id: String(i),
        role: "assistant",
        text: "Progress " + i,
      })),
    }),
  }),
}));

const view = (id = "selected") => (
  <ItemTranscript
    environmentId={EnvironmentId.make("env")}
    threadId={ThreadId.make(id)}
    onOpen={() => {}}
    onClose={() => {}}
  />
);
let renderer: ReactTestRenderer;
const button = (name: string) =>
  renderer.root.findAllByType("button").find((b) => b.children[0] === name);
const input = () => renderer.root.findByType("input");
const messages = () =>
  renderer.root.findAllByType("span").filter((b) => String(b.children[0]).startsWith("Progress"));
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  transport.status = "live";
  transport.pending = false;
  transport.run = "running";
  transport.send.mockReset();
  act(() => {
    renderer = create(view());
  });
});
afterEach(() => {
  act(() => renderer.unmount());
  vi.unstubAllGlobals();
});
it("opens at the latest message and mounts earlier pages only on demand", () => {
  expect(messages()).toHaveLength(6);
  expect(messages()[0]!.children[0]).toBe("Progress 99");
  act(() => button("Show Earlier Messages")!.props.onClick());
  expect(messages()).toHaveLength(18);
  act(() => renderer.update(view("new")));
  expect(messages()).toHaveLength(6);
});
it("keeps the selected session and permissions, prevents duplicate sends and retains a refused note", async () => {
  const result = Promise.withResolvers<{ _tag: string }>();
  transport.send.mockReturnValue(result.promise);
  act(() => input().props.onChangeText("  Check offline mode  "));
  const click = button("Send Note")!.props.onClick;
  act(() => {
    click();
    click();
  });
  expect(transport.send).toHaveBeenCalledTimes(1);
  expect(transport.send).toHaveBeenCalledWith(
    expect.objectContaining({
      environmentId: "env",
      input: expect.objectContaining({
        threadId: "selected",
        dispatchMode: "steer",
        runtimeMode: "approval-required",
        modelSelection: { model: "chosen" },
        message: expect.objectContaining({ text: "Check offline mode" }),
      }),
    }),
  );
  await act(async () => result.resolve({ _tag: "Failure" }));
  expect(input().props.value).toBe("  Check offline mode  ");
  transport.send.mockResolvedValue({ _tag: "Success" });
  await act(async () => button("Send Note")!.props.onClick());
  expect(input().props.value).toBe("");
});
it.each(["pending", "cached", "waiting", "queued"])(
  "does not send a draft after the session becomes %s",
  (reason) => {
    act(() => input().props.onChangeText("private draft"));
    if (reason === "pending") transport.pending = true;
    else if (reason === "cached") transport.status = reason;
    else transport.run = reason;
    act(() => renderer.update(view()));
    expect(button("Send Note")!.props.disabled).toBe(true);
    act(() => button("Send Note")!.props.onClick());
    expect(transport.send).not.toHaveBeenCalled();
    transport.pending = false;
    transport.status = "live";
    transport.run = "completed";
    act(() => renderer.update(view("next")));
    expect(input().props.value).toBe("");
  },
);
