import { describe, expect, it } from "vite-plus/test";
import { parseLinuxMeminfo, parseLinuxMemoryPressure } from "./HostResources.ts";

describe("parseLinuxMeminfo", () => {
  it("parses MemAvailable, SwapTotal, and SwapFree in bytes", () => {
    const sample = [
      "MemTotal:       131732480 kB",
      "MemFree:          4096000 kB",
      "MemAvailable:    62914560 kB",
      "SwapTotal:       61865984 kB",
      "SwapFree:        46137344 kB",
    ].join("\n");
    expect(parseLinuxMeminfo(sample)).toEqual({
      availableMemoryBytes: 62914560 * 1024,
      totalSwapBytes: 61865984 * 1024,
      availableSwapBytes: 46137344 * 1024,
    });
  });

  it("handles zero-swap hosts cleanly", () => {
    const sample = ["MemAvailable: 8388608 kB", "SwapTotal: 0 kB", "SwapFree: 0 kB"].join("\n");
    expect(parseLinuxMeminfo(sample)).toEqual({
      availableMemoryBytes: 8388608 * 1024,
      totalSwapBytes: 0,
      availableSwapBytes: 0,
    });
  });

  it("clamps SwapFree to SwapTotal and returns nulls when fields are absent", () => {
    expect(parseLinuxMeminfo("SwapTotal: 100 kB\nSwapFree: 250 kB")).toEqual({
      availableMemoryBytes: null,
      totalSwapBytes: 100 * 1024,
      availableSwapBytes: 100 * 1024,
    });
    expect(parseLinuxMeminfo("")).toEqual({
      availableMemoryBytes: null,
      totalSwapBytes: null,
      availableSwapBytes: null,
    });
  });
});

describe("parseLinuxMemoryPressure", () => {
  it("parses some avg60 from Linux /proc/pressure/memory", () => {
    const sample = [
      "some avg10=0.12 avg60=1.27 avg300=2.87 total=4497377414",
      "full avg10=18.50 avg60=22.40 avg300=12.10 total=3589242392",
    ].join("\n");
    expect(parseLinuxMemoryPressure(sample)).toBe(1.27);
  });

  it("accepts boundary 0 and 100 values and ignores missing or out-of-range input", () => {
    expect(parseLinuxMemoryPressure("some avg10=0.00 avg60=0.00 avg300=0.00 total=0")).toBe(0);
    expect(parseLinuxMemoryPressure("some avg10=100.00 avg60=100.00 avg300=100.00 total=9")).toBe(
      100,
    );
    expect(parseLinuxMemoryPressure("full avg10=0.00 avg60=1.00 avg300=2.00 total=0")).toBeNull();
    expect(parseLinuxMemoryPressure("some avg10=0.00 avg60=101.50 avg300=0.00 total=0")).toBeNull();
    expect(parseLinuxMemoryPressure("")).toBeNull();
  });
});
