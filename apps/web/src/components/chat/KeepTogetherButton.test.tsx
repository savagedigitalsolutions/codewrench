import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { KeepTogetherButton } from "./KeepTogetherButton";

const { keep, toast } = vi.hoisted(() => ({ keep: vi.fn(), toast: vi.fn() }));
vi.mock("../../state/threads", () => ({ threadEnvironment: { keepTogether: "keep" } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => keep }));
vi.mock("../ui/toast", () => ({
  stackedThreadToast: (value: unknown) => value,
  toastManager: { add: toast },
}));

const environmentId = EnvironmentId.make("env");
const threadId = ThreadId.make("thread:parent");
let renderer: ReactTestRenderer;
const button = () => renderer.root.findByType("button");
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await act(async () => {
    renderer = create(<KeepTogetherButton environmentId={environmentId} threadId={threadId} />);
  });
});
afterEach(async () => {
  await act(async () => renderer?.unmount());
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it("sends one keep-together command for the thread and ignores a second click while it runs", async () => {
  let finish: (value: { _tag: "Success" }) => void = () => {};
  keep.mockReturnValue(new Promise((resolve) => (finish = resolve)));
  const stopPropagation = vi.fn();
  let first!: Promise<unknown>;
  await act(async () => {
    first = button().props.onClick({ stopPropagation });
  });
  expect(button().props.disabled).toBe(true);
  await act(async () => button().props.onClick({ stopPropagation }));
  expect(keep).toHaveBeenCalledTimes(1);
  expect(keep).toHaveBeenCalledWith({ environmentId, input: { threadId } });
  await act(async () => {
    finish({ _tag: "Success" });
    await first;
  });
  expect(button().props.disabled).toBe(false);
  expect(toast).not.toHaveBeenCalled();
});

it("tells the person why when the server refuses", async () => {
  const { Cause } = await import("effect");
  keep.mockResolvedValue({
    _tag: "Failure",
    cause: Cause.fail(
      new Error('"Fix export" has already finished a turn, so the split can no longer be undone.'),
    ),
  });
  await act(async () => button().props.onClick({ stopPropagation: vi.fn() }));
  expect(toast).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "error",
      description: expect.stringContaining("already finished a turn"),
    }),
  );
});
