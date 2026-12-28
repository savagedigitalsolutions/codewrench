import { afterEach, expect, it, vi } from "vite-plus/test";
import { formatDirectorTimingReport, measureDirectorTurn } from "./directorTiming";

afterEach(() => {
  vi.useRealTimers();
});
it("records each stage once only after playback starts and bounds local history", () => {
  vi.useFakeTimers();
  vi.setSystemTime(1000);
  const timing = measureDirectorTurn(550, "interruption");
  vi.setSystemTime(1100);
  timing.recognized(true);
  vi.setSystemTime(1250);
  timing.replied();
  expect(formatDirectorTimingReport()).toBe("");
  vi.setSystemTime(1600);
  timing.playing("device");
  timing.playing("clip");
  const report = formatDirectorTimingReport();
  expect(report).toContain("First Playback 1050 ms (interruption, live result, device)");
  expect(report).toContain("Silence 450 ms, Recognition 100 ms, Director 150 ms, Playback 350 ms");
  expect(report).not.toContain("clip");
  for (let i = 0; i < 12; i++) measureDirectorTurn(900, "clip").playing("clip");
  expect(formatDirectorTimingReport().match(/First Playback/g)).toHaveLength(10);
  expect(formatDirectorTimingReport()).not.toContain("interruption");
});
