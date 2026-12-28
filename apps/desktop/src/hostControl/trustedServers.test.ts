import { describe, expect, it, vi } from "vite-plus/test";

import type { ServerBinding } from "./serverBinding.ts";
import { createTrustedServers } from "./trustedServers.ts";

const at = (address: string): ServerBinding => ({
  environmentId: "home",
  kind: "direct",
  address,
  token: null,
});

function setup() {
  const trust = {
    state: vi.fn((server: ServerBinding | null) =>
      server === null
        ? ("unavailable" as const)
        : server.address === "home"
          ? ("on" as const)
          : ("off" as const),
    ),
    follow: vi.fn(),
  };
  const onChanged = vi.fn();
  /** What the servers' own second look finds. */
  const lookUp = vi.fn(async (): Promise<ServerBinding | null> => null);
  let now = 0;
  let timers: Array<{ at: number; run: () => void }> = [];
  const servers = createTrustedServers({
    trust,
    onChanged,
    lookUp,
    clock: {
      now: () => now,
      setTimeout: (run, ms) => {
        const timer = { at: now + ms, run };
        timers.push(timer);
        return timer;
      },
      clearTimeout: (timer) => {
        timers = timers.filter((other) => other !== timer);
      },
    },
  });
  /** Moves the clock and lets every look it started finish. */
  const advance = async (ms: number) => {
    now += ms;
    const due = timers.filter((timer) => timer.at <= now);
    timers = timers.filter((timer) => timer.at > now);
    for (const timer of due) timer.run();
    await Promise.allSettled(lookUp.mock.results.map((result) => result.value));
    await Promise.resolve();
  };
  return { trust, onChanged, lookUp, servers, advance, waiting: () => timers.length };
}

describe("trusted servers", () => {
  it("covers nothing before the first lookup, or when that finds nothing", () => {
    const { servers } = setup();
    expect([servers.covers("home", "start"), servers.covers("home", "running")]).toEqual([
      false,
      false,
    ]);
    servers.lookedUp("home", null);
    expect([servers.covers("home", "start"), servers.covers("home", "running")]).toEqual([
      false,
      false,
    ]);
  });

  it("leaves a running session alone when a lookup finds nothing, but starts none on it", () => {
    const { servers, onChanged, trust } = setup();
    servers.lookedUp("home", at("home"));
    servers.lookedUp("home", null);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(trust.follow).toHaveBeenCalledTimes(1);
    expect(servers.covers("home", "running")).toBe(true);
    expect(servers.covers("home", "start")).toBe(false);
    servers.lookedUp("home", at("home"));
    expect(servers.covers("home", "start")).toBe(true);
  });

  it("ends a running session when another server has the id, also after an empty lookup", () => {
    const { servers, onChanged } = setup();
    servers.lookedUp("home", at("home"));
    servers.lookedUp("home", null);
    onChanged.mockImplementation(() => expect(servers.covers("home", "running")).toBe(false));
    servers.lookedUp("home", at("impostor"));
    expect(onChanged).toHaveBeenCalledTimes(2);
    // Losing sight of the other server does not bring the first one back.
    servers.lookedUp("home", null);
    expect(servers.covers("home", "running")).toBe(false);
  });

  it("ends a running session once its server has been missing for 30 seconds", async () => {
    const { servers, onChanged, lookUp, advance, waiting } = setup();
    servers.lookedUp("home", at("home"));
    servers.lookedUp("home", null);
    await advance(29_000);
    servers.lookedUp("home", null);
    expect(servers.covers("home", "running")).toBe(true);
    expect(onChanged).toHaveBeenCalledTimes(1);
    onChanged.mockImplementation(() => expect(servers.covers("home", "running")).toBe(false));
    await advance(1_000);
    expect(lookUp.mock.calls).toEqual([["home"]]);
    expect(onChanged).toHaveBeenCalledTimes(2);
    expect(waiting()).toBe(0);
  });

  it("ends it as well when the second look fails", async () => {
    const { servers, onChanged, lookUp, advance } = setup();
    lookUp.mockRejectedValue(new Error("no answer"));
    servers.lookedUp("home", at("home"));
    servers.lookedUp("home", null);
    await advance(30_000);
    expect(onChanged).toHaveBeenCalledTimes(2);
    expect(servers.covers("home", "running")).toBe(false);
  });

  it("starts the 30 seconds again whenever the server is found", async () => {
    const { servers, lookUp, advance, waiting } = setup();
    servers.lookedUp("home", at("home"));
    servers.lookedUp("home", null);
    await advance(29_000);
    servers.lookedUp("home", at("home"));
    expect(waiting()).toBe(0);
    servers.lookedUp("home", null);
    await advance(29_000);
    expect(servers.covers("home", "running")).toBe(true);
    // One lookup found nothing, but the server is there when looked for again.
    lookUp.mockResolvedValue(at("home"));
    await advance(1_000);
    expect(servers.covers("home", "running")).toBe(true);
    expect(servers.covers("home", "start")).toBe(true);
    expect(waiting()).toBe(0);
  });

  it("does not outlast trust that was turned off while the server could not be looked up", () => {
    const { servers, trust } = setup();
    servers.lookedUp("home", at("home"));
    servers.lookedUp("home", null);
    trust.state.mockReturnValue("off");
    expect(servers.covers("home", "running")).toBe(false);
  });
});
