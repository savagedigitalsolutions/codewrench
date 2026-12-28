// @effect-diagnostics globalDate:off globalTimers:off - Plain promises under fake timers, outside an Effect runtime.
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { VOICE_TURN_AGAIN_MAX_MS } from "@t3tools/contracts";

import { keepTrying } from "./keepTrying.ts";

const lost = new Error("The connection was lost.");
const refusal = new Error("Sign in again.");

function setup<A>(attempt: Parameters<typeof keepTrying<A>>[0]) {
  const hangUp = new AbortController();
  const onWaiting = vi.fn();
  const tried = vi.fn(attempt);
  const result = keepTrying(tried, {
    signal: hangUp.signal,
    refused: (error) => error === refusal,
    onWaiting,
  });
  result.catch(() => {});
  return { hangUp, onWaiting, tried, result };
}

describe("keepTrying", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("gets through a drop of less than half a minute", async () => {
    const back = Date.now() + 20_000;
    const t = setup(async () => {
      if (Date.now() < back) throw lost;
      return "heard";
    });
    await vi.advanceTimersByTimeAsync(19_000);
    expect(t.onWaiting.mock.calls).toEqual([[true]]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await t.result).toBe("heard");
    expect(t.onWaiting.mock.calls).toEqual([[true], [false]]);
  });

  it("gives up with the last error after half a minute", async () => {
    const t = setup(() => Promise.reject(lost));
    let failed = false;
    t.result.catch(() => (failed = true));
    await vi.advanceTimersByTimeAsync(24_000);
    expect(failed).toBe(false);
    await vi.advanceTimersByTimeAsync(6000);
    await expect(t.result).rejects.toBe(lost);
    expect(t.onWaiting).toHaveBeenLastCalledWith(false);
  });

  it("cuts off a try that hangs once the time is up", async () => {
    let tries = 0;
    const t = setup(() => (tries++ ? new Promise<never>(() => {}) : Promise.reject(lost)));
    await vi.advanceTimersByTimeAsync(31_000);
    await expect(t.result).rejects.toThrow();
    expect(tries).toBe(2);
  });

  it("lets a try that is being answered take its time", async () => {
    let tries = 0;
    const t = setup(({ answering }) => {
      if (!tries++) return Promise.reject(lost);
      answering();
      return new Promise<string>((resolve) => setTimeout(() => resolve("heard"), 50_000));
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.onWaiting.mock.calls).toEqual([[true], [false]]);
    await vi.advanceTimersByTimeAsync(50_000);
    expect(await t.result).toBe("heard");
  });

  it.each(["between tries", "during one"])("stops at once when the call ends %s", async (when) => {
    let tries = 0;
    const t = setup(() => (tries++ ? new Promise<never>(() => {}) : Promise.reject(lost)));
    await vi.advanceTimersByTimeAsync(when === "during one" ? 600 : 0);
    const before = t.tried.mock.calls.length;
    t.hangUp.abort();
    await expect(t.result).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.tried).toHaveBeenCalledTimes(before);
    expect(t.onWaiting).toHaveBeenLastCalledWith(false);
  });

  it.each([
    ["a moment later", 500, 500],
    ["after a long sleep", 20 * 60_000, VOICE_TURN_AGAIN_MAX_MS],
    ["by a clock that was set back", -60_000, VOICE_TURN_AGAIN_MAX_MS],
  ])("says how old the words are, %s", async (_, passes, says) => {
    const began = Date.now();
    let tries = 0;
    const t = setup(async (now) => {
      if (tries++) return now.againAfterMs;
      vi.setSystemTime(began + passes - 500);
      throw lost;
    });
    await vi.advanceTimersByTimeAsync(600);
    await expect(t.result).resolves.toBe(says);
  });

  it("does not repeat what was refused for good", async () => {
    const t = setup(() => Promise.reject(refusal));
    await expect(t.result).rejects.toBe(refusal);
    expect(t.tried).toHaveBeenCalledOnce();
    expect(t.onWaiting).not.toHaveBeenCalled();
  });
});
