import { describe, expect, it, vi } from "vite-plus/test";
import {
  createPlanSpeechController,
  planSpeechChunks,
  planSpeechText,
  type PlanSpeechDriver,
} from "./planSpeech.js";

describe("plan speech text", () => {
  it("reads headings, prose, links, lists and code without markdown markers", () => {
    expect(
      planSpeechText(
        "# Delivery Plan\n\n- [ ] Read **all** [instructions](https://example.com).\n\n```ts\nconst file_name = 'ready';\n```\n\n> Keep `file_name` intact.",
      ),
    ).toBe(
      "Delivery Plan\n\nRead all instructions.\n\nconst file_name = 'ready';\n\nKeep file_name intact.",
    );
  });
  it("includes the entire long plan in order", () => {
    const text = Array.from({ length: 400 }, (_, i) => `Step ${i}: Check the result.`).join(" ");
    const chunks = planSpeechChunks(text);
    expect(chunks.length).toBeGreaterThan(10);
    expect(chunks.every((chunk) => chunk.length <= 600)).toBe(true);
    expect(chunks.join(" ")).toBe(text);
  });
  it("does not split Unicode characters in a long unbroken passage", () => {
    const chunks = planSpeechChunks("😀".repeat(700), 599);
    expect(chunks.join("")).toBe("😀".repeat(700));
    expect(chunks.every((chunk) => !/[\uD800-\uDBFF]$/.test(chunk))).toBe(true);
  });
});

function harness() {
  const pending: Parameters<PlanSpeechDriver["speak"]>[1][] = [];
  const speak = vi.fn<PlanSpeechDriver["speak"]>((_text, callbacks) => {
    pending.push(callbacks);
  });
  const stop = vi.fn();
  return { pending, speak, stop, reader: createPlanSpeechController({ speak, stop }) };
}

describe("plan speech playback", () => {
  it("waits for native cancellation before starting a replacement", async () => {
    let canceled: (() => void) | undefined;
    const speak = vi.fn<PlanSpeechDriver["speak"]>();
    const reader = createPlanSpeechController({
      speak,
      stop: () =>
        new Promise<void>((resolve) => {
          canceled = resolve;
        }),
    });
    reader.start("first", "First plan.");
    reader.start("second", "Second plan.");
    expect(speak).not.toHaveBeenCalled();
    canceled?.();
    await Promise.resolve();
    expect(speak).toHaveBeenCalledWith("Second plan.", expect.any(Object));
  });
  it("reads all chunks and returns to idle after the last one", () => {
    const h = harness();
    h.reader.start("plan", "Read this. ".repeat(150));
    for (let i = 0; i < h.pending.length; i++) h.pending[i]?.onDone();
    expect(h.speak.mock.calls.length).toBeGreaterThan(1);
    expect(h.reader.getSnapshot().status).toBe("idle");
  });
  it("stops immediately and ignores a completion from canceled playback", () => {
    const h = harness();
    h.reader.start("plan", "Read this. ".repeat(150));
    h.reader.stop("plan");
    h.pending[0]?.onDone();
    expect(h.speak).toHaveBeenCalledTimes(1);
    expect(h.reader.getSnapshot().status).toBe("idle");
  });
  it("replaces another plan and ignores its late errors and cleanup", () => {
    const h = harness();
    h.reader.start("first", "First plan.");
    h.reader.start("second", "Second plan.");
    h.pending[0]?.onError(new Error("Old cancellation"));
    h.reader.stop("first");
    expect(h.reader.getSnapshot()).toMatchObject({ ownerId: "second", status: "speaking" });
    h.pending[1]?.onDone();
    expect(h.reader.getSnapshot().status).toBe("idle");
  });
  it("reports a playback failure without starting the next chunk", () => {
    const h = harness();
    h.reader.start("plan", "Read this. ".repeat(150));
    h.pending[0]?.onError(new Error("No voice available"));
    h.pending[0]?.onDone();
    expect(h.speak).toHaveBeenCalledTimes(1);
    expect(h.reader.getSnapshot()).toMatchObject({ status: "error", error: "No voice available" });
  });
});
