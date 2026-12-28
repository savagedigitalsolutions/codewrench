import * as NodeEvents from "node:events";
import * as NodeStream from "node:stream";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createNativeCallSpeech } from "./NativeCallSpeech.ts";

function fakeChild() {
  const stdout = new NodeStream.PassThrough();
  return Object.assign(new NodeEvents.EventEmitter(), {
    stdin: new NodeStream.PassThrough(),
    stdout,
    kill: vi.fn(() => true),
    emitLine: (event: object) => stdout.write(JSON.stringify(event) + "\n"),
  });
}

function setup() {
  const owner = new NodeEvents.EventEmitter();
  const children: ReturnType<typeof fakeChild>[] = [];
  const spawn = vi.fn(() => {
    const child = fakeChild();
    children.push(child);
    return child;
  });
  const speech = createNativeCallSpeech(spawn);
  const open = async () => {
    const started = speech.start(owner, "/helper");
    const child = children.at(-1)!;
    child.emitLine({ type: "ready" });
    const id = await started;
    if (!id) throw new Error("Failed to start test session");
    return { id, child };
  };
  return { owner, children, spawn, speech, open };
}

afterEach(() => vi.useRealTimers());

describe("native call speech", () => {
  it("streams raw PCM before EOF, returns changing hypotheses, and waits for a final", async () => {
    const { open, speech, owner, spawn } = setup();
    const { id, child } = await open();
    expect(spawn).toHaveBeenCalledWith("/helper", ["--probe", "--stdin-pcm16"]);
    const first = new Uint8Array([0, 128, 10, 0]);
    expect(speech.append(owner, id, first)).toBe("");
    expect([...child.stdin.read()]).toEqual([...first]);
    child.stdout.write('{"type":"partial","te');
    child.stdout.write('xt":"turn"}\n{"type":"partial","text":"turn on"}\n');
    expect(speech.append(owner, id, first.subarray(2))).toBe("turn on");
    expect([...child.stdin.read()]).toEqual([10, 0]);
    const result = speech.finish(owner, id);
    expect(child.stdin.writableEnded).toBe(true);
    child.emitLine({ type: "partial", text: "turn on the" });
    child.emitLine({ type: "final", text: "  Turn on the lights. " });
    expect(await result).toBe("Turn on the lights.");
    expect(speech.append(owner, id, first)).toBeNull();
    expect(owner.listenerCount("destroyed")).toBe(0);
  });

  it("allows a second turn while finishing, isolating owners, cancellation and stale output", async () => {
    const { open, speech, owner, spawn } = setup();
    const first = await open();
    speech.append(owner, first.id, new Uint8Array(4));
    const result = speech.finish(owner, first.id);
    const second = await open();
    expect(await speech.start(owner, "/helper")).toBeNull();
    expect(spawn).toHaveBeenCalledTimes(2);
    const stranger = new NodeEvents.EventEmitter();
    speech.cancel(stranger, first.id);
    expect(await speech.finish(stranger, first.id)).toBeNull();
    expect(speech.append(stranger, second.id, new Uint8Array(4))).toBeNull();
    expect(first.child.kill).not.toHaveBeenCalled();
    speech.cancel(owner, first.id);
    speech.cancel(owner, first.id);
    expect(await result).toBeNull();
    first.child.emitLine({ type: "final", text: "stale" });
    expect(first.child.kill).toHaveBeenCalledTimes(1);
    expect(speech.append(owner, second.id, new Uint8Array(4))).toBe("");
    owner.emit("destroyed");
    expect(second.child.kill).toHaveBeenCalledOnce();
  });

  it.each([
    { type: "error", code: "permission_denied" },
    { type: "error", code: "on_device_unavailable" },
    { supported: true, onDevice: true },
  ])("falls back before streaming for %o", async (event) => {
    const { speech, owner, children } = setup();
    const result = speech.start(owner, "/helper");
    const child = children[0]!;
    child.emitLine(event);
    expect(await result).toBeNull();
    expect(child.stdin.readableLength).toBe(0);
    expect(child.kill).toHaveBeenCalledOnce();
  });

  it.each([0, 1, 65_538])("rejects a %i-byte chunk and closes the session", async (length) => {
    const { open, speech, owner } = setup();
    const { id, child } = await open();
    expect(speech.append(owner, id, new Uint8Array(length))).toBeNull();
    expect(child.kill).toHaveBeenCalledOnce();
    expect(await speech.finish(owner, id)).toBeNull();
  });

  it("bounds the utterance even when stdin drains immediately", async () => {
    const { open, speech, owner } = setup();
    const { id, child } = await open();
    const second = new Uint8Array(32_000);
    for (let i = 0; i < 30; i++) {
      expect(speech.append(owner, id, second)).toBe("");
      child.stdin.read();
    }
    expect(speech.append(owner, id, new Uint8Array(2))).toBeNull();
    expect(child.kill).toHaveBeenCalledOnce();
  });

  it("falls back on a stalled pipe without queuing unlimited writes", async () => {
    const { open, speech, owner } = setup();
    const { id, child } = await open();
    child.stdin.cork();
    const chunk = new Uint8Array(65_536);
    expect(speech.append(owner, id, chunk)).toBe("");
    expect(speech.append(owner, id, chunk)).toBe("");
    expect(speech.append(owner, id, chunk)).toBeNull();
    expect(child.kill).toHaveBeenCalledOnce();
  });

  it("never promotes partial results on broken pipes, helper exit or early final", async () => {
    const { open, speech, owner } = setup();
    for (const failure of ["pipe", "exit", "early"]) {
      const { id, child } = await open();
      speech.append(owner, id, new Uint8Array(4));
      child.emitLine({ type: "partial", text: "incomplete" });
      if (failure === "early") child.emitLine({ type: "final", text: "too soon" });
      const result = speech.finish(owner, id);
      if (failure === "pipe") child.stdin.emit("error", new Error("EPIPE"));
      if (failure === "exit") child.emit("close");
      expect(await result).toBeNull();
    }
  });

  it("bounds startup, capture and finalization and cancels pending starts on teardown", async () => {
    vi.useFakeTimers();
    const { open, speech, owner } = setup();
    const start = speech.start(owner, "/helper");
    vi.runAllTimers();
    expect(await start).toBeNull();
    const first = await open();
    vi.runAllTimers();
    expect(first.child.kill).toHaveBeenCalledOnce();
    const second = await open();
    speech.append(owner, second.id, new Uint8Array(2));
    const result = speech.finish(owner, second.id);
    vi.runAllTimers();
    expect(await result).toBeNull();
    const last = speech.start(owner, "/helper");
    speech.dispose();
    expect(await last).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
});
