import type * as Electron from "electron";
import { describe, expect, it, vi } from "vite-plus/test";
import { editorBannerUrl, readEditorStream } from "./editorMicrophone.ts";

function fakeBanner(
  steps: unknown[],
  overrides?: { visible?: boolean; destroyed?: boolean; url?: string },
) {
  const calls: string[] = [];
  let index = 0;
  const banner = {
    isDestroyed: () => overrides?.destroyed ?? false,
    isVisible: () => overrides?.visible ?? true,
    webContents: {
      getURL: () => overrides?.url ?? editorBannerUrl,
      executeJavaScript: vi.fn(async (script: string) => {
        calls.push(script);
        if (index >= steps.length) throw Error("No more steps");
        return steps[index++];
      }),
    },
  };
  return { banner: banner as unknown as Electron.BrowserWindow, calls };
}

describe("readEditorStream", () => {
  it("streams validated frames and rearms on subsequent turns for the same banner", async () => {
    const f1 = new Float32Array(3200).fill(0.1);
    const f2 = new Float32Array(1600).fill(0.2);
    const f3 = new Float32Array(3200).fill(0.3);
    const { banner, calls } = fakeBanner([
      { kind: "frame", frame: f1 },
      { kind: "end", frame: f2 },
      { kind: "end", frame: f3 },
    ]);

    const turn1: Float32Array[] = [];
    for await (const frame of readEditorStream(banner)) {
      turn1.push(frame);
    }
    expect(turn1).toEqual([f1, f2]);
    expect(calls[0]).toMatch(/\(false\)$/);
    expect(calls[1]).toMatch(/\(false\)$/);

    const turn2: Float32Array[] = [];
    for await (const frame of readEditorStream(banner)) {
      turn2.push(frame);
    }
    expect(turn2).toEqual([f3]);
    expect(calls[2]).toMatch(/\(true\)$/);
  });

  it("rejects frames exceeding per-frame or 15-second turn caps", async () => {
    const { banner: oversizedFrameBanner } = fakeBanner([
      { kind: "frame", frame: new Float32Array(32_001) },
    ]);
    await expect(async () => {
      for await (const _ of readEditorStream(oversizedFrameBanner)) {
        // consume
      }
    }).rejects.toThrow("Invalid audio");

    const { banner: oversizedTurnBanner } = fakeBanner(
      Array.from({ length: 10 }, () => ({ kind: "frame", frame: new Float32Array(30_000) })),
    );
    await expect(async () => {
      for await (const _ of readEditorStream(oversizedTurnBanner)) {
        // consume
      }
    }).rejects.toThrow("Invalid audio");
  });

  it("fails closed when the banner is hidden, destroyed, or on another origin", async () => {
    const { banner: hidden } = fakeBanner([{ kind: "end" }], { visible: false });
    await expect(async () => {
      for await (const _ of readEditorStream(hidden)) {
        // consume
      }
    }).rejects.toThrow("No active banner");

    const { banner: wrongUrl } = fakeBanner([{ kind: "end" }], { url: "https://example.com/" });
    await expect(async () => {
      for await (const _ of readEditorStream(wrongUrl)) {
        // consume
      }
    }).rejects.toThrow("No active banner");
  });
});
