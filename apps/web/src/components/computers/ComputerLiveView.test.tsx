// @vitest-environment jsdom
import { COMPUTER_CONTROL_NOT_RETURNED_CLOSE_CODE, EnvironmentId } from "@t3tools/contracts";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  tickets: 0,
  canReturnControl: true,
  listeners: new Set<() => void>(),
  sockets: [] as Array<EventTarget & { readonly url: URL }>,
  screens: [] as Array<EventTarget>,
}));

vi.mock("../../state/computers", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useComputerLiveViewUrl: (key: { control: boolean }) => {
      const ticket = useSyncExternalStore(
        (listener) => {
          state.listeners.add(listener);
          return () => state.listeners.delete(listener);
        },
        () => state.tickets,
      );
      return `ws://t3.test/rfb?wsTicket=${ticket}${key.control ? "&control=1" : ""}`;
    },
    refreshComputerLiveViewUrl: () => {
      state.tickets += 1;
      for (const listener of state.listeners) listener();
    },
  };
});
vi.mock("../../state/entities", () => ({
  useServerConfigs: () =>
    new Map([
      [
        "env-1",
        { environment: { capabilities: { computerControlReturn: state.canReturnControl } } },
      ],
    ]),
}));
vi.mock("@novnc/novnc", () => ({
  default: class extends EventTarget {
    constructor() {
      super();
      state.screens.push(this);
    }
    disconnect() {}
    focus() {}
  },
}));

import { ComputerLiveView } from "./ComputerLiveView";
import { COME_BACK_WITHIN_MS } from "./liveViewComeBack";

let root: Root;
let container: HTMLDivElement;

const render = async (element = <LiveView />) => {
  await act(async () => root.render(element));
  await settle();
};
const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)));
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const connect = () =>
  act(async () => void state.screens.at(-1)?.dispatchEvent(new Event("connect")));
const drop = async (code = 1006) => {
  await act(async () => {
    state.sockets.at(-1)?.dispatchEvent(Object.assign(new Event("close"), { code }));
    state.screens.at(-1)?.dispatchEvent(new Event("disconnect"));
  });
  await settle();
};
const button = (name: string) =>
  [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === name);
const click = async (name: string) => {
  await act(async () => button(name)?.click());
  await settle();
};
const asked = () => {
  const params = state.sockets.at(-1)?.url.searchParams;
  return { control: params?.get("control") === "1", back: params?.get("back") === "1" };
};

function LiveView(props: { readonly shown?: boolean }) {
  const [control, setControl] = useState(false);
  return props.shown === false ? null : (
    <ComputerLiveView
      environmentId={EnvironmentId.make("env-1")}
      agentId="agent-1"
      agentName="The agent"
      canControl
      control={control}
      onControlChange={setControl}
    />
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "WebSocket",
    class extends EventTarget {
      readonly url: URL;
      constructor(url: string) {
        super();
        this.url = new URL(url);
        state.sockets.push(this);
      }
    },
  );
  state.tickets = 0;
  state.canReturnControl = true;
  state.sockets.length = 0;
  state.screens.length = 0;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("reconnects by itself and asks for the control it had, from the same window", async () => {
  await render();
  await connect();
  await click("Take Control");
  expect(asked()).toEqual({ control: true, back: false });
  const view = state.sockets.at(-1)?.url.searchParams.get("view");
  await connect();

  await drop();
  expect(container.textContent).toContain("Reconnecting…");
  expect(button("Reconnect")).toBeUndefined();
  await pass(500);
  expect(asked()).toEqual({ control: true, back: true });
  expect(state.sockets.at(-1)?.url.searchParams.get("view")).toBe(view);
  await connect();
  expect(container.textContent).toContain("You have control.");
});

it("only watches when the server says control is no longer theirs", async () => {
  await render();
  await connect();
  await click("Take Control");
  await connect();
  await drop();
  await pass(500);
  await drop(COMPUTER_CONTROL_NOT_RETURNED_CLOSE_CODE);
  expect(asked()).toEqual({ control: false, back: false });
  await connect();
  expect(container.textContent).toContain("You no longer have control.");

  // Taking it again is a new request, by the person.
  await click("Take Control");
  expect(asked()).toEqual({ control: true, back: false });
});

it("gives up after two minutes, lets go of control and offers Reconnect", async () => {
  await render();
  await connect();
  await click("Take Control");
  await connect();
  await drop();
  const deadline = Date.now() + COME_BACK_WITHIN_MS;
  while (Date.now() < deadline) {
    expect(container.textContent).toContain("Reconnecting…");
    const before = state.sockets.length;
    while (state.sockets.length === before) await pass(100);
    await drop();
  }
  expect(Date.now()).toBe(deadline);
  // One last look without control, then the reason and a way back.
  expect(asked().control).toBe(false);
  await drop();
  expect(container.textContent).toContain("Could not reach the computer.");
  expect(button("Take Control")).toBeDefined();
  const attempts = state.sockets.length;
  await pass(COME_BACK_WITHIN_MS);
  expect(state.sockets.length).toBe(attempts);
  await click("Reconnect");
  expect(state.sockets.length).toBe(attempts + 1);
});

it("shows at once why a first connection failed, without retrying", async () => {
  await render();
  await drop();
  expect(container.textContent).toContain("Could not reach the computer.");
  await pass(COME_BACK_WITHIN_MS);
  expect(state.sockets.length).toBe(1);
});

it("handing back while reconnecting comes back as a watcher", async () => {
  await render();
  await connect();
  await click("Take Control");
  await connect();
  await drop();
  await click("Hand Back to the Agent");
  await connect();
  expect(asked()).toEqual({ control: false, back: false });
  expect(container.textContent).toContain("Watching.");
});

it("asks for control back, not anew, when the panel closed and reopened the view", async () => {
  await render();
  await connect();
  await click("Take Control");
  await connect();
  await render(<LiveView shown={false} />);
  await render(<LiveView />);
  expect(asked()).toEqual({ control: true, back: true });
});

it("lets go of control after a drop when the server is too old to decide", async () => {
  state.canReturnControl = false;
  await render();
  await connect();
  await click("Take Control");
  expect(asked().control).toBe(true);
  await connect();
  await drop();
  await pass(500);
  expect(asked()).toEqual({ control: false, back: false });
});

it("stops retrying when the view closes", async () => {
  await render();
  await connect();
  await drop();
  const tickets = state.tickets;
  await render(<LiveView shown={false} />);
  await pass(COME_BACK_WITHIN_MS);
  expect(state.tickets).toBe(tickets);
});
