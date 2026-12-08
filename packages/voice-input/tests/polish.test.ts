import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import { createPolishController, type PolishResult } from "../src/polish.js";
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
NodeTest.test(
  "protected suggestions require acceptance; undo restores raw and rate limit persists",
  async () => {
    let now = 0;
    let calls = 0;
    const controller = createPolishController({
      now: () => now,
      request: async () => {
        calls++;
        return { suggestion: "Hello.", requiresAcceptance: true };
      },
    });
    controller.setRaw("hello", 0);
    NodeAssert.equal(await controller.polish(), false);
    controller.setMode("cleanup");
    NodeAssert.equal(await controller.polish(), true);
    NodeAssert.equal(controller.getSnapshot().text, "hello");
    NodeAssert.equal(controller.getSnapshot().suggestion, "Hello.");
    NodeAssert.equal(controller.accept(), true);
    NodeAssert.equal(controller.getSnapshot().text, "Hello.");
    controller.undo();
    NodeAssert.equal(controller.getSnapshot().text, "hello");
    NodeAssert.equal(await controller.polish(), false);
    NodeAssert.equal(calls, 1);
    now = 5000;
    NodeAssert.equal(await controller.polish(), true);
    NodeAssert.equal(calls, 2);
    controller.dispose();
  },
);
NodeTest.test("single flight, revision and manual-edit guards discard stale results", async () => {
  const result = deferred<PolishResult>();
  const controller = createPolishController({ request: () => result.promise });
  controller.setRaw("hello", 0);
  controller.setMode("polished");
  const work = controller.polish();
  NodeAssert.equal(await controller.polish(), false);
  controller.manualEdit("my words");
  result.resolve({ suggestion: "bad overwrite", requiresAcceptance: false });
  NodeAssert.equal(await work, false);
  NodeAssert.equal(controller.getSnapshot().text, "my words");
  controller.setRaw("older", 0);
  NodeAssert.equal(controller.getSnapshot().text, "my words");
  controller.dispose();
});
NodeTest.test(
  "safe results may apply directly; mismatched server identity and guarded results cannot",
  async () => {
    let result: PolishResult = { suggestion: "Hello.", requiresAcceptance: false };
    let now = 0;
    const controller = createPolishController({
      sessionId: "s",
      now: () => now,
      request: async () => result,
    });
    controller.setRaw("hello", 0);
    controller.setMode("cleanup");
    await controller.polish();
    NodeAssert.equal(controller.getSnapshot().text, "Hello.");
    now += 5000;
    result = { suggestion: "other session", requiresAcceptance: false, sessionId: "wrong" };
    NodeAssert.equal(await controller.polish(), false);
    now += 5000;
    result = {
      suggestion: "$200",
      requiresAcceptance: false,
      status: "guarded",
      guardReasons: ["number_changed"],
    };
    NodeAssert.equal(await controller.polish(), true);
    NodeAssert.equal(controller.getSnapshot().text, "Hello.");
    NodeAssert.equal(controller.getSnapshot().suggestion, "$200");
    NodeAssert.equal(controller.getSnapshot().requiresAcceptance, true);
    controller.accept();
    NodeAssert.equal(controller.getSnapshot().text, "$200");
    controller.dispose();
  },
);
NodeTest.test(
  "five-second deadline clears logical flight, aborts request, preserves raw",
  async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let signal: AbortSignal | undefined;
    const controller = createPolishController({
      request: async (request) => {
        signal = request.signal;
        return new Promise(() => {});
      },
    });
    controller.setRaw("hello", 0);
    controller.setMode("cleanup");
    const work = controller.polish();
    await Promise.resolve();
    t.mock.timers.tick(5000);
    NodeAssert.equal(await work, false);
    NodeAssert.equal(signal?.aborted, true);
    NodeAssert.equal(controller.getSnapshot().busy, false);
    NodeAssert.match(controller.getSnapshot().error!.message, /timed out/);
    controller.dispose();
  },
);
