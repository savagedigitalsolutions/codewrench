import * as NodeOS from "node:os";
import type { HostResourcesSnapshot } from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

export class HostResources extends Context.Service<
  HostResources,
  { readonly read: Effect.Effect<HostResourcesSnapshot> }
>()("t3/resourceTelemetry/HostResources") {}

function readCpu() {
  const cpus = NodeOS.cpus();
  const cpu = cpus.reduce(
    (sum, { times }) => ({
      idle: sum.idle + times.idle,
      total: sum.total + times.user + times.nice + times.sys + times.idle + times.irq,
    }),
    { idle: 0, total: 0 },
  );
  return { ...cpu, count: cpus.length };
}

export function parseLinuxMeminfo(meminfo: string): {
  readonly availableMemoryBytes: number | null;
  readonly totalSwapBytes: number | null;
  readonly availableSwapBytes: number | null;
} {
  const available = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo)?.[1];
  const swapTotal = /^SwapTotal:\s+(\d+)\s+kB$/m.exec(meminfo)?.[1];
  const swapFree = /^SwapFree:\s+(\d+)\s+kB$/m.exec(meminfo)?.[1];
  const totalSwapBytes = swapTotal !== undefined ? Number(swapTotal) * 1024 : null;
  const availableSwapBytes =
    totalSwapBytes !== null && swapFree !== undefined
      ? Math.min(totalSwapBytes, Math.max(0, Number(swapFree) * 1024))
      : null;
  return {
    availableMemoryBytes: available !== undefined ? Number(available) * 1024 : null,
    totalSwapBytes,
    availableSwapBytes,
  };
}

export function parseLinuxMemoryPressure(pressure: string): number | null {
  const match = /^some\b[^\n]*\bavg60=(\d+(?:\.\d+)?)\b/m.exec(pressure)?.[1];
  if (match === undefined) return null;
  const parsed = Number(match);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 100 ? parsed : null;
}

function darwinAvailableMemory(output: string): number | null {
  const pageSize = /page size of (\d+) bytes/.exec(output)?.[1];
  const free = /^Pages free:\s+(\d+)\./m.exec(output)?.[1];
  const inactive = /^Pages inactive:\s+(\d+)\./m.exec(output)?.[1];
  const speculative = /^Pages speculative:\s+(\d+)\./m.exec(output)?.[1];
  if (!pageSize || !free || !inactive || !speculative) return null;
  // vm_stat subtracts speculative pages from its printed "Pages free" count.
  // Adding them here counts each reclaimable page once; purgeable pages overlap.
  const available = (Number(free) + Number(inactive) + Number(speculative)) * Number(pageSize);
  return Number.isSafeInteger(available) && Number(pageSize) > 0 ? available : null;
}

const make = Effect.fn("makeHostResources")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcessPlatform;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const sample = Effect.fn("HostResources.sample")(function* () {
    const previousCpu = readCpu();
    // CPU counters need two readings; idle servers do no polling or process scans.
    yield* Effect.sleep("200 millis");
    const cpu = readCpu();
    const totalDelta = cpu.total - previousCpu.total;
    const idleDelta = cpu.idle - previousCpu.idle;
    const cpuUtilization =
      previousCpu.count === cpu.count && totalDelta > 0 && idleDelta >= 0
        ? Math.min(1, Math.max(0, 1 - idleDelta / totalDelta))
        : null;
    const totalMemoryBytes = NodeOS.totalmem();
    // On Windows libuv returns GlobalMemoryStatusEx.ullAvailPhys, including standby memory.
    let availableMemoryBytes = NodeOS.freemem();
    let totalSwapBytes: number | null = null;
    let availableSwapBytes: number | null = null;
    let memoryPressureSomeAvg60: number | null = null;
    if (platform === "linux") {
      const [meminfo, pressure] = yield* Effect.all([
        fs.readFileString("/proc/meminfo").pipe(Effect.orElseSucceed(() => "")),
        fs.readFileString("/proc/pressure/memory").pipe(Effect.orElseSucceed(() => "")),
      ]);
      const parsed = parseLinuxMeminfo(meminfo);
      if (parsed.availableMemoryBytes !== null) availableMemoryBytes = parsed.availableMemoryBytes;
      totalSwapBytes = parsed.totalSwapBytes;
      availableSwapBytes = parsed.availableSwapBytes;
      memoryPressureSomeAvg60 = parseLinuxMemoryPressure(pressure);
    } else if (platform === "darwin") {
      const output = yield* spawner
        .string(ChildProcess.make("/usr/bin/vm_stat", [], { stdin: "ignore", stderr: "ignore" }))
        .pipe(
          Effect.timeout("1 second"),
          Effect.orElseSucceed(() => ""),
        );
      availableMemoryBytes = darwinAvailableMemory(output) ?? availableMemoryBytes;
    }
    return {
      sampledAt: DateTime.toEpochMillis(yield* DateTime.now),
      cpuUtilization,
      cpuCount: cpu.count,
      availableMemoryBytes: Math.min(totalMemoryBytes, Math.max(0, availableMemoryBytes)),
      totalMemoryBytes,
      ...(totalSwapBytes !== null && availableSwapBytes !== null
        ? { availableSwapBytes, totalSwapBytes }
        : {}),
      ...(memoryPressureSomeAvg60 !== null ? { memoryPressureSomeAvg60 } : {}),
    };
  });

  // One server-lifetime cache deduplicates simultaneous requests from all sockets.
  const cache = yield* Cache.make({
    capacity: 1,
    lookup: (_key: "host") => sample(),
    timeToLive: "5 seconds",
  });
  return HostResources.of({ read: Cache.get(cache, "host") });
});

export const layer = Layer.effect(HostResources, make());
