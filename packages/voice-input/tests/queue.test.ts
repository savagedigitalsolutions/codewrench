import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import { PcmReplayQueue, type PcmFrame } from "../src/pcm-queue.js";
const frame = (sequence: number): PcmFrame => ({
  sessionId: "s",
  sequence,
  sampleRate: 16000,
  channels: 1,
  durationMs: 100,
  pcm: new ArrayBuffer(3200),
});
NodeTest.test(
  "replays accepted but unprocessed PCM; only matching cumulative processed ack releases it",
  () => {
    const sent: number[] = [];
    const queue = new PcmReplayQueue("s", {
      send: (f) => sent.push(f.sequence),
      onOverflow: () => NodeAssert.fail(),
    });
    queue.push(frame(0));
    queue.push(frame(1));
    queue.push(frame(2));
    NodeAssert.equal(queue.acknowledge("old", 2), false);
    NodeAssert.equal(queue.acknowledge("s", 8), false);
    queue.replay(1);
    NodeAssert.deepEqual(sent, [0, 1, 2, 2]);
    NodeAssert.equal(queue.pending.length, 3);
    queue.acknowledge("s", 0);
    queue.replay();
    NodeAssert.deepEqual(sent, [0, 1, 2, 2, 1, 2]);
    NodeAssert.equal(queue.acknowledge("s", 0), false);
    NodeAssert.throws(() => queue.push(frame(4)), /sequence/);
  },
);
NodeTest.test(
  "queue stops at cap, preserves pending PCM, copies buffers and caps configuration at 30 seconds",
  () => {
    let stops = 0;
    const queue = new PcmReplayQueue("s", {
      maxBufferedMs: 200,
      send: (f) => {
        new Uint8Array(f.pcm)[0] = 9;
      },
      onOverflow: () => stops++,
    });
    const source = frame(0);
    queue.push(source);
    new Uint8Array(source.pcm)[0] = 5;
    NodeAssert.equal(new Uint8Array(queue.pending[0]!.pcm)[0], 0);
    NodeAssert.equal(queue.push(frame(1)), true);
    NodeAssert.equal(stops, 1);
    NodeAssert.equal(queue.push(frame(2)), false);
    NodeAssert.equal(queue.bufferedMs, 200);
    const large = new PcmReplayQueue("s", {
      maxBufferedMs: 90000,
      send: () => {},
      onOverflow: () => stops++,
    });
    for (let i = 0; i < 300; i++) NodeAssert.equal(large.push(frame(i)), true);
    NodeAssert.equal(stops, 2);
    NodeAssert.equal(large.push(frame(300)), false);
  },
);
NodeTest.test(
  "failed transport sends retain frames; lying duration cannot evade backlog cap",
  () => {
    const queue = new PcmReplayQueue("s", {
      send: () => {
        throw new Error("offline");
      },
      onOverflow: () => {},
    });
    NodeAssert.throws(() => queue.push(frame(0)), /offline/);
    NodeAssert.equal(queue.pending.length, 1);
    NodeAssert.throws(() => queue.push({ ...frame(1), durationMs: 1 }), /Invalid PCM/);
  },
);
