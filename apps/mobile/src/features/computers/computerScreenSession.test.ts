import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("../../lib/uuid", () => ({ uuidv4: () => "this-phone" }));

import { createComputerScreenSession, type ComputerScreenState } from "./computerScreenSession";

function setup(returnsControl = false) {
  const seen: ComputerScreenState[] = [];
  const deps = {
    prepare: vi.fn(async (): Promise<string | null> => null),
    address: vi.fn(async (control: boolean) => `wss://computer/${control ? "control" : "watch"}`),
    connect: vi.fn(),
    disconnect: vi.fn(),
    returnsControl: () => returnsControl,
    onState: (state: ComputerScreenState) => void seen.push(state),
  };
  return { session: createComputerScreenSession(deps), deps, now: () => seen.at(-1)! };
}
const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("computer screen session", () => {
  it("wakes the computer, then watches without control", async () => {
    const { session, deps, now } = setup();
    void session.open();
    expect(now().phase).toBe("starting");
    await settle();
    expect(deps.connect).toHaveBeenCalledExactlyOnceWith({
      url: "wss://computer/watch",
      control: false,
    });
    session.status("connected");
    expect(now()).toEqual({
      phase: "live",
      problem: null,
      control: false,
      controlEnded: false,
    });
  });

  it("says why a computer cannot start and tries again only when asked", async () => {
    const { session, deps, now } = setup();
    deps.prepare.mockResolvedValueOnce("Six computers are already running.");
    void session.open();
    await settle(60_000);
    expect(now()).toMatchObject({
      phase: "problem",
      problem: "Six computers are already running.",
    });
    expect(deps.connect).not.toHaveBeenCalled();
    void session.open();
    await settle();
    expect(deps.connect).toHaveBeenCalledOnce();
  });

  it("dials again for control and to give it back, with a fresh address each time", async () => {
    const { session, deps, now } = setup();
    void session.open();
    await settle();
    session.status("connected");
    session.setControl(true);
    await settle();
    session.status("connected");
    expect(now()).toMatchObject({ phase: "live", control: true });
    session.setControl(false);
    await settle();
    expect(deps.address.mock.calls).toEqual([[false], [true], [false]]);
  });

  it("redials after a drop, still in control", async () => {
    const { session, deps, now } = setup();
    void session.open();
    await settle();
    session.setControl(true);
    await settle();
    session.status("connected");
    session.status("disconnected");
    await settle();
    expect(deps.connect).toHaveBeenLastCalledWith({
      url: "wss://computer/control",
      control: true,
    });
    expect(now().phase).toBe("connecting");
  });

  it("gives control back at once, without waiting for the next address", async () => {
    const { session, deps } = setup();
    void session.open();
    await settle();
    session.setControl(true);
    await settle();
    session.status("connected");
    deps.address.mockReturnValueOnce(new Promise(() => {}));
    session.setControl(false);
    expect(deps.disconnect).toHaveBeenCalledOnce();
  });

  it("ignores what the page says about the connection being replaced", async () => {
    const { session, deps, now } = setup();
    void session.open();
    await settle();
    let answer = (_url: string) => {};
    deps.address.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    session.setControl(true);
    session.status("connected");
    session.status("disconnected");
    expect(now()).toMatchObject({ phase: "connecting", control: true });
    answer("wss://computer/control");
    await settle();
    expect(deps.connect).toHaveBeenCalledTimes(2);
    session.status("connected");
    expect(now()).toMatchObject({ phase: "live", control: true });
  });

  it("goes back to watching when control cannot be had", async () => {
    const { session, deps, now } = setup();
    deps.address.mockImplementation(async (control) => {
      if (control) throw new Error("refused");
      return "wss://computer/watch";
    });
    void session.open();
    await settle();
    session.status("connected");
    session.setControl(true);
    await settle(60_000 / 10);
    session.status("connected");
    expect(now()).toEqual({
      phase: "live",
      problem: null,
      control: false,
      controlEnded: false,
    });
  });

  it("gives up on a connection that keeps dropping right after it connects", async () => {
    const { session, deps, now } = setup();
    void session.open();
    for (let drop = 0; drop < 4; drop++) {
      await settle(3_000);
      session.status("connected");
      session.status("disconnected");
    }
    await settle(60_000);
    expect(now()).toMatchObject({ phase: "problem", control: false });
    expect(deps.connect).toHaveBeenCalledTimes(4);
  });

  it("forgets old drops once a connection holds", async () => {
    const { session, now } = setup();
    void session.open();
    for (let drop = 0; drop < 8; drop++) {
      await settle(3_000);
      session.status("connected");
      await settle(11_000);
      session.status("disconnected");
    }
    await settle();
    expect(now().phase).toBe("connecting");
  });

  it("gives up on a page or server that never answers", async () => {
    const { session, deps, now } = setup();
    void session.open();
    await settle(90_000);
    expect(now().phase).toBe("problem");
    expect(deps.disconnect).toHaveBeenCalled();
  });

  it("does nothing more once closed, even when an answer is on its way", async () => {
    const { session, deps } = setup();
    void session.open();
    session.close();
    await settle(60_000);
    session.status("disconnected");
    await settle(60_000);
    expect(deps.connect).not.toHaveBeenCalled();
    expect(deps.disconnect).toHaveBeenCalledOnce();
  });
});

describe("on a server that gives control back", () => {
  async function inControl() {
    const screen = setup(true);
    void screen.session.open();
    await settle();
    screen.session.status("connected");
    screen.session.setControl(true);
    await settle();
    screen.session.status("connected");
    return screen;
  }

  it("asks for new control by name, and for control it had after a drop", async () => {
    const { session, deps, now } = await inControl();
    expect(deps.connect.mock.calls.map(([{ url }]) => url)).toEqual([
      "wss://computer/watch",
      "wss://computer/control?view=this-phone",
    ]);
    session.status("disconnected");
    expect(now()).toMatchObject({ phase: "reconnecting", control: true });
    await settle(500);
    expect(deps.connect).toHaveBeenLastCalledWith({
      url: "wss://computer/control?view=this-phone&back=1",
      control: true,
    });
    session.status("connected");
    expect(now()).toMatchObject({ phase: "live", control: true, controlEnded: false });
  });

  it("only watches, and says why, once control is someone else's", async () => {
    const { session, deps, now } = await inControl();
    session.status("disconnected");
    await settle(500);
    session.status("disconnected", 4409);
    await settle();
    expect(deps.connect).toHaveBeenLastCalledWith({ url: "wss://computer/watch", control: false });
    session.status("connected");
    expect(now()).toMatchObject({ phase: "live", control: false, controlEnded: true });

    // Taking it again is a new request, never a claim on the control that ended.
    session.setControl(true);
    await settle();
    expect(deps.connect).toHaveBeenLastCalledWith({
      url: "wss://computer/control?view=this-phone",
      control: true,
    });
    session.status("connected");
    expect(now()).toMatchObject({ control: true, controlEnded: false });
  });

  it("waits out a restart by itself, then stops after two minutes", async () => {
    const { session, deps, now } = await inControl();
    deps.address.mockRejectedValue(new Error("offline"));
    session.status("disconnected");
    await settle(110_000);
    expect(now()).toMatchObject({ phase: "reconnecting", control: true });
    await settle(20_000);
    expect(now()).toMatchObject({ phase: "problem", control: false, controlEnded: true });
    const tries = deps.address.mock.calls.length;
    await settle(60_000);
    expect(deps.address).toHaveBeenCalledTimes(tries);
  });

  it("does not wait for a screen that never came up", async () => {
    const { session, deps, now } = setup(true);
    deps.address.mockRejectedValue(new Error("offline"));
    void session.open();
    await settle(10_000);
    expect(now()).toMatchObject({ phase: "problem", controlEnded: false });
  });

  it("stops coming back once closed", async () => {
    const { session, deps } = await inControl();
    session.status("disconnected");
    session.close();
    await settle(60_000);
    expect(deps.connect).toHaveBeenCalledTimes(2);
  });
});
