import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import { discoverMediaDuration } from "../src/media-duration.js";

class ProbeAudio extends EventTarget {
  src = "";
  preload = "";
  muted = false;
  duration = Infinity;
  readyState = 0;
  position = 0;
  seeks: number[] = [];
  loads = 0;
  pauses = 0;
  plays = 0;
  rejectSeek = false;
  get currentTime() {
    return this.position;
  }
  set currentTime(value: number) {
    if (this.rejectSeek) throw new DOMException("Not seekable", "InvalidStateError");
    this.position = value;
    this.seeks.push(value);
  }
  load() {
    this.loads++;
  }
  pause() {
    this.pauses++;
  }
  play() {
    this.plays++;
    return Promise.resolve();
  }
  removeAttribute(name: string) {
    if (name === "src") this.src = "";
  }
  emit(type: string) {
    this.dispatchEvent(new Event(type));
  }
  metadata() {
    this.readyState = 1;
    this.emit("loadedmetadata");
  }
}

NodeTest.test(
  "MediaRecorder WebM Infinity resolves after one end seek without changing visible playback intent",
  async () => {
    const probe = new ProbeAudio();
    // This is the visible player; discovery gets only its URL, never its media element.
    const visible = new ProbeAudio();
    visible.src = "blob:recording";
    visible.position = 2;
    await visible.play();
    const result = discoverMediaDuration(visible.src, { createAudio: () => probe });
    NodeAssert.equal(probe.src, visible.src);
    NodeAssert.equal(probe.preload, "metadata");
    NodeAssert.equal(probe.muted, true);
    NodeAssert.deepEqual(probe.seeks, []);
    probe.metadata();
    probe.emit("durationchange");
    NodeAssert.equal(probe.seeks.length, 1);
    NodeAssert.ok(probe.seeks[0]! > 1e20);
    // The user can keep playing and seek while the detached decoder scans its tail.
    visible.currentTime = 4;
    probe.duration = 6.25;
    probe.position = 6.25;
    probe.emit("timeupdate");
    NodeAssert.equal(await result, 6.25);
    NodeAssert.equal(visible.currentTime, 4);
    NodeAssert.equal(visible.pauses, 0);
    NodeAssert.equal(visible.plays, 1);
    NodeAssert.equal(probe.plays, 0);
    NodeAssert.equal(probe.src, "");
    NodeAssert.equal(probe.pauses, 1);
    NodeAssert.equal(probe.loads, 2);
    probe.duration = 9;
    probe.emit("durationchange");
    NodeAssert.equal(probe.seeks.length, 1);
  },
);

NodeTest.test("a clamped buffered seek is not mistaken for the complete duration", async () => {
  const probe = new ProbeAudio();
  let settled = false;
  const result = discoverMediaDuration("blob:recording", { createAudio: () => probe });
  void result.then(() => {
    settled = true;
  });
  probe.metadata();
  probe.emit("timeupdate");
  probe.position = 2;
  probe.emit("seeked");
  await Promise.resolve();
  NodeAssert.equal(settled, false);
  probe.duration = 12.5;
  probe.emit("durationchange");
  NodeAssert.equal(await result, 12.5);
  NodeAssert.equal(probe.src, "");
});

NodeTest.test("finite metadata avoids the end seek", async () => {
  const probe = new ProbeAudio();
  probe.duration = 8;
  const result = discoverMediaDuration("blob:recording", { createAudio: () => probe });
  NodeAssert.equal(await result, 8);
  NodeAssert.deepEqual(probe.seeks, []);
  NodeAssert.equal(probe.src, "");
});

NodeTest.test(
  "discovery times out within five seconds, releases media, and does not retry",
  async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const probe = new ProbeAudio();
    const result = discoverMediaDuration("blob:recording", {
      createAudio: () => probe,
      timeoutMs: 60_000,
    });
    const rejection = NodeAssert.rejects(result, /duration is unavailable/);
    probe.metadata();
    t.mock.timers.tick(5000);
    await rejection;
    NodeAssert.equal(probe.src, "");
    NodeAssert.equal(probe.pauses, 1);
    probe.metadata();
    NodeAssert.equal(probe.seeks.length, 1);
  },
);

NodeTest.test(
  "unmount abort releases decoder and ignores late metadata without autoplay",
  async () => {
    const probe = new ProbeAudio();
    const controller = new AbortController();
    const result = discoverMediaDuration("blob:recording", {
      createAudio: () => probe,
      signal: controller.signal,
    });
    const rejection = NodeAssert.rejects(result, { name: "AbortError" });
    controller.abort();
    await rejection;
    probe.metadata();
    NodeAssert.deepEqual(probe.seeks, []);
    NodeAssert.equal(probe.src, "");
    NodeAssert.equal(probe.plays, 0);
  },
);

NodeTest.test("decode errors and rejected seeks surface failure and release decoder", async () => {
  for (const failure of ["decode", "seek"] as const) {
    const probe = new ProbeAudio();
    probe.rejectSeek = failure === "seek";
    const result = discoverMediaDuration("blob:recording", { createAudio: () => probe });
    const rejection = NodeAssert.rejects(
      result,
      failure === "seek" ? /Not seekable/ : /could not be read/,
    );
    if (failure === "decode") probe.emit("error");
    else probe.metadata();
    await rejection;
    NodeAssert.equal(probe.src, "");
    NodeAssert.equal(probe.pauses, 1);
  }
});
