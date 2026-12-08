// @vitest-environment jsdom
import { EnvironmentId, type SignInApproval } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  done: vi.fn(async (_id: string) => undefined),
  error: null as string | null,
  liveView: vi.fn(),
}));

vi.mock("../workbench/AgentApprovalCards", () => ({
  useSignInDone: () => ({ done: mocks.done, busy: false, error: mocks.error }),
}));
vi.mock("../computers/ComputerLiveView", () => ({
  ComputerLiveView: (props: { control: boolean; fill: boolean }) => {
    mocks.liveView(props);
    return <div data-live-view>{props.control ? "in control" : "watching"}</div>;
  },
}));
vi.mock("../computers/useCanControlComputer", () => ({ useCanControlComputer: () => true }));
vi.mock("../computers/openComputerLiveView", () => ({ openComputerLiveView: vi.fn() }));

import { ThreadComputerPanel } from "./ThreadComputerPanel";
import type { ThreadComputer } from "./useThreadComputer";

const environmentId = EnvironmentId.make("env-1");
const card = (id: string, host: string, computerAgentId: string | null = "secret-thread:t") =>
  ({ id, host, computerAgentId }) as unknown as SignInApproval;
const computer = (overrides: Partial<ThreadComputer> = {}): ThreadComputer => ({
  agentId: "secret-thread:t",
  hasComputer: true,
  deciding: false,
  switchedOn: true,
  shared: false,
  state: { kind: "running" },
  signInCards: [],
  startError: null,
  refresh: vi.fn(),
  start: vi.fn(async () => undefined),
  ...overrides,
});

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.done.mockClear();
  mocks.liveView.mockClear();
  mocks.error = null;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const render = (value: ThreadComputer, visible = true) =>
  act(() =>
    root.render(
      <ThreadComputerPanel environmentId={environmentId} computer={value} visible={visible} />,
    ),
  );
const button = (name: string) =>
  [...container.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === name);

it("names the host and answers Done for the right card", () => {
  render(computer({ signInCards: [card("signin:1", "www.instagram.com")] }));
  expect(container.textContent).toContain("Sign in at www.instagram.com");
  act(() => button("Done")!.click());
  expect(mocks.done).toHaveBeenCalledExactlyOnceWith("signin:1");
});

it("offers Done even when the computer has stopped, so the agent is not stranded", () => {
  render(
    computer({ state: { kind: "stopped" }, signInCards: [card("signin:1", "x.example.com")] }),
  );
  expect(button("Done")).toBeDefined();
  expect(button("Start computer")).toBeDefined();
});

it("shows why Done failed, in the card's own words", () => {
  mocks.error = "This was already answered, perhaps on another device.";
  render(computer({ signInCards: [card("signin:1", "x.example.com")] }));
  expect(container.querySelector("[role=alert]")?.textContent).toBe(mocks.error);
});

it("gives a sign-in in a local tab no Done here: that card is not about this screen", () => {
  render(computer({ signInCards: [card("signin:1", "x.example.com", null)] }));
  expect(button("Done")).toBeUndefined();
});

it("hands control back when the sign-in ends, from whichever place it was pressed", () => {
  render(computer({ signInCards: [card("signin:1", "x.example.com")] }));
  const take = mocks.liveView.mock.lastCall![0] as { onControlChange: (on: boolean) => void };
  act(() => take.onControlChange(true));
  expect(container.textContent).toContain("in control");
  render(computer({ signInCards: [] }));
  expect(container.textContent).toContain("watching");
});

it("keeps control through a change that is not the sign-in ending", () => {
  render(computer({ signInCards: [card("signin:1", "x.example.com")] }));
  const take = mocks.liveView.mock.lastCall![0] as { onControlChange: (on: boolean) => void };
  act(() => take.onControlChange(true));
  render(
    computer({ signInCards: [card("signin:1", "x.example.com"), card("signin:2", "y.example")] }),
  );
  expect(container.textContent).toContain("in control");
});

it("drops the connection, and with it control, while the panel is hidden", () => {
  render(computer());
  const take = mocks.liveView.mock.lastCall![0] as { onControlChange: (on: boolean) => void };
  act(() => take.onControlChange(true));
  render(computer(), false);
  expect(container.querySelector("[data-live-view]")).toBeNull();
  render(computer());
  expect(container.textContent).toContain("watching");
});

it.each([
  ["stopped", "The computer is stopped", "Start computer"],
  ["absent", "No computer yet", "Start computer"],
  ["unhealthy", "The computer is not responding", "Start computer"],
  ["off", "Agent computers are off", "Open Computers"],
] as const)("draws %s with a next step", (kind, title, action) => {
  render(computer({ state: { kind } }));
  expect(container.textContent).toContain(title);
  expect(button(action)).toBeDefined();
});

it("retries a failed read", () => {
  const value = computer({ state: { kind: "failed", message: "Could not reach the server." } });
  render(value);
  act(() => button("Try again")!.click());
  expect(value.refresh).toHaveBeenCalled();
});

it("shows why a start failed instead of the usual words", () => {
  render(computer({ state: { kind: "stopped" }, startError: "4 computers are already running." }));
  expect(container.textContent).toContain("4 computers are already running.");
});

it("shows a spinner, not an empty panel, while starting", () => {
  render(computer({ state: { kind: "starting" } }));
  expect(container.textContent).toContain("Starting the computer");
});
