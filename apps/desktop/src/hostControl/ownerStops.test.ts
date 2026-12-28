// @effect-diagnostics nodeBuiltinImport:off -- Writes the record to a real temporary folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  createOwnerStops,
  createStopStore,
  type OwnerStops,
  type StoppableRequest,
} from "./ownerStops.ts";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) NodeFS.rmSync(folder, { recursive: true, force: true });
});

const START = 1_000_000_000;
const HOUR = 3_600_000;

const NEVER_STOPPED = JSON.stringify({ before: 0, threads: [] });

/**
 * One computer whose clock is `ahead` of its server's, with a file that outlives each `open`.
 * `saved: null` is a computer that has no file.
 */
function setup({
  ahead = 0,
  saved = NEVER_STOPPED,
}: { ahead?: number; saved?: string | null } = {}) {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "owner-stops-"));
  folders.push(folder);
  const file = NodePath.join(folder, "host-control-stops");
  if (saved !== null) NodeFS.writeFileSync(file, saved);
  /** The time at the server, and how far this computer's clock was set forward (or back) since. */
  const time = { now: START, step: 0 };
  const open = (store = createStopStore(file)) =>
    createOwnerStops({
      now: () => time.now + ahead + time.step,
      monotonic: () => time.now - START,
      store,
    });
  /** A request sent now, for a message written at `wroteAt` by the server's clock. */
  const request = (wroteAt: number | null, thread = "one", environment = "home") => ({
    environmentId: EnvironmentId.make(environment),
    threadId: ThreadId.make(thread),
    ownerMessageAt: wroteAt,
    clockAhead: (ahead + time.step) as number | null,
  });
  return { file, time, open, request };
}

/** A request that arrives and is stopped at once. */
function stopAtOnce(stops: OwnerStops, request: StoppableRequest) {
  stops.arrived(request);
  stops.remember(request);
}

/** Whether what the owner wrote counts for a request that arrives now. */
function counts(stops: OwnerStops, request: StoppableRequest) {
  stops.arrived(request);
  return stops.wroteSince(request);
}

describe("owner stops", () => {
  it("counts any message while nothing was ever stopped", () => {
    const t = setup();
    expect(counts(t.open(), t.request(START - HOUR))).toBe(true);
  });

  it.each([
    ["the same time", 0],
    ["a clock two hours ahead", 2 * HOUR],
    ["a clock two hours behind", -2 * HOUR],
  ])("holds a Stop until the owner writes again, across a restart, with %s", (_name, ahead) => {
    const t = setup({ ahead });
    const running = t.open();
    // Started on an old message; stopped a minute later.
    const started = t.request(START - 5_000);
    running.arrived(started);
    t.time.now += 60_000;
    running.remember(started);
    const stoppedAt = t.time.now;
    t.time.now += 10_000;
    for (const stops of [running, t.open()]) {
      expect(counts(stops, started)).toBe(false);
      // Written while the session ran, so before the Stop.
      expect(counts(stops, t.request(stoppedAt - 1_000))).toBe(false);
      expect(counts(stops, t.request(stoppedAt))).toBe(false);
      expect(counts(stops, t.request(stoppedAt + 1))).toBe(true);
      // Another thread, and the same thread id on another server, were not stopped.
      expect(counts(stops, t.request(START - 5_000, "two"))).toBe(true);
      expect(counts(stops, t.request(START - 5_000, "one", "elsewhere"))).toBe(true);
    }
  });

  it("uses up the message it started on even when this clock was set back", () => {
    const t = setup();
    const stops = t.open();
    const started = t.request(START);
    stops.arrived(started);
    t.time.step = -HOUR;
    stops.remember(started);
    expect(counts(stops, started)).toBe(false);
    expect(counts(stops, t.request(START + 1))).toBe(true);
  });

  it.each([
    ["back", -HOUR],
    ["forward", HOUR],
  ])("asks when this clock was set %s since the last request", (_name, step) => {
    const t = setup();
    const stops = t.open();
    const started = t.request(START);
    stops.arrived(started);
    t.time.step = step;
    t.time.now += 60_000;
    stops.remember(started);
    for (const now of [stops, t.open()]) {
      // Written while the session ran, so before the Stop.
      expect(counts(now, t.request(START + 30_000))).toBe(false);
      expect(counts(now, t.request(START + 60_001))).toBe(true);
    }
  });

  it.each([
    ["back", -HOUR],
    ["forward", HOUR],
  ])("measures the server again once this clock was set %s", (_name, step) => {
    const t = setup();
    const stops = t.open();
    stops.arrived(t.request(START));
    t.time.step = step;
    t.time.now += 60_000;
    stopAtOnce(stops, t.request(START));
    expect(counts(stops, t.request(START + 60_000))).toBe(false);
    expect(counts(stops, t.request(START + 60_001))).toBe(true);
    expect(counts(stops, t.request(START - 5_000, "two"))).toBe(true);
  });

  it("is not misled by a request that arrived late", () => {
    const t = setup({ ahead: HOUR });
    const stops = t.open();
    stops.arrived(t.request(START - HOUR, "two"));
    stops.arrived(t.request(START - HOUR, "one", "elsewhere"));
    // Two minutes on the way, so this computer looks two minutes further ahead than it is.
    const late = { ...t.request(START - HOUR), clockAhead: HOUR + 120_000 };
    stops.arrived(late);
    stops.remember(late);
    for (const now of [stops, t.open()]) {
      expect(counts(now, t.request(START - 1_000))).toBe(false);
      expect(counts(now, t.request(START + 1))).toBe(true);
    }
  });

  it("measures each server by its own clock", () => {
    const t = setup({ ahead: HOUR });
    const stops = t.open();
    stops.arrived({ ...t.request(START, "one", "elsewhere"), clockAhead: -HOUR });
    stopAtOnce(stops, t.request(START - HOUR));
    expect(counts(stops, t.request(START))).toBe(false);
    expect(counts(stops, t.request(START + 1))).toBe(true);
  });

  it("asks after a restart when the Stop could not be written", () => {
    const t = setup();
    const stops = t.open();
    // An earlier, good record that can no longer be written to.
    NodeFS.chmodSync(t.file, 0o400);
    stopAtOnce(stops, t.request(START - 1_000));
    expect(counts(t.open(), t.request(START - 1_000))).toBe(false);
  });

  it("asks while the app runs when the Stop could be neither written nor the old record removed", () => {
    const t = setup();
    const store = createStopStore(t.file);
    const stops = t.open(store);
    const folder = NodePath.dirname(t.file);
    NodeFS.chmodSync(t.file, 0o400);
    NodeFS.chmodSync(folder, 0o500);
    try {
      stopAtOnce(stops, t.request(START - 1_000));
      expect(NodeFS.readFileSync(t.file, "utf8")).toBe(NEVER_STOPPED);
      expect(counts(t.open(store), t.request(START - 1_000))).toBe(false);
    } finally {
      NodeFS.chmodSync(folder, 0o700);
    }
    // Once it can be written again, the record counts again.
    NodeFS.chmodSync(t.file, 0o600);
    stopAtOnce(stops, t.request(START - 1_000));
    expect(counts(t.open(store), t.request(START - 1_000, "two"))).toBe(true);
  });

  it("asks when the server leaves out either time", () => {
    const t = setup();
    expect(counts(t.open(), t.request(null))).toBe(false);
    expect(counts(t.open(), { ...t.request(START), clockAhead: null })).toBe(false);
  });

  it.each([
    ["gone", null],
    ["empty", ""],
    ["cut short", '{"before":0,"threads":[["a'],
    ["not a record", "null"],
    ["missing its threads", '{"before":0}'],
    ["holding a time that is none", '{"before":0,"threads":[["a","soon"]]}'],
    ["holding a broken refusal", '{"before":0,"threads":[],"declined":[["a","soon"]]}'],
  ])("asks in every thread when the saved file is %s, until the owner writes", (_name, saved) => {
    const t = setup({ saved, ahead: HOUR });
    for (const stops of [t.open(), t.open()]) {
      expect(counts(stops, t.request(START - 1))).toBe(false);
      expect(counts(stops, t.request(START))).toBe(false);
      expect(counts(stops, t.request(START + 1))).toBe(true);
    }
  });

  it("asks when the saved file cannot be opened, and still holds a Stop it cannot save", () => {
    const t = setup({ saved: null });
    NodeFS.mkdirSync(t.file);
    const stops = t.open();
    expect(counts(stops, t.request(START))).toBe(false);
    t.time.now += 1_000;
    stopAtOnce(stops, t.request(START + 1));
    expect(counts(stops, t.request(START + 1_000))).toBe(false);
    expect(counts(stops, t.request(START + 1_001))).toBe(true);
  });

  it("does not wait for a time this clock no longer reaches", () => {
    const t = setup({ saved: JSON.stringify({ before: START + 24 * HOUR, threads: [] }) });
    const stops = t.open();
    expect(counts(stops, t.request(START))).toBe(false);
    expect(counts(stops, t.request(START + 1))).toBe(true);
  });

  it("holds every thread once it has more than it keeps apart", () => {
    const t = setup();
    const stops = t.open();
    for (let index = 0; index <= 256; index++)
      stopAtOnce(stops, t.request(START - 1, `thread-${index}`));
    for (const now of [stops, t.open()]) {
      expect(counts(now, t.request(START - 1, "thread-0"))).toBe(false);
      expect(counts(now, t.request(START, "never stopped"))).toBe(false);
      expect(counts(now, t.request(START + 1, "thread-0"))).toBe(true);
    }
    expect(NodeFS.statSync(t.file).size).toBeLessThan(200);
  });

  it("saves ids and times only, for this user alone", () => {
    const t = setup({ saved: null });
    stopAtOnce(t.open(), t.request(START));
    expect(NodeFS.readFileSync(t.file, "utf8")).toBe(
      JSON.stringify({ before: START, threads: [['["home","one"]', START]], declined: [] }),
    );
    expect(NodeFS.statSync(t.file).mode & 0o777).toBe(0o600);
  });
});

describe("Don't Allow", () => {
  it("holds in its own thread and server until the owner writes there again, and stops nothing", () => {
    const t = setup({ ahead: HOUR });
    const stops = t.open();
    stops.arrived(t.request(START - 1_000));
    stops.decline(t.request(START - 1_000));
    for (const now of [stops, t.open()]) {
      expect(now.wroteSinceDecline(t.request(START - 1_000))).toBe(false);
      expect(now.wroteSinceDecline(t.request(START))).toBe(false);
      expect(now.wroteSinceDecline(t.request(null))).toBe(false);
      expect(now.wroteSinceDecline(t.request(START + 1))).toBe(true);
      expect(now.wroteSinceDecline(t.request(START - 1_000, "two"))).toBe(true);
      expect(now.wroteSinceDecline(t.request(START - 1_000, "one", "elsewhere"))).toBe(true);
      expect(counts(now, t.request(START - 1_000))).toBe(true);
    }
  });

  it("uses up the message it answered when the server's clock is not known", () => {
    const t = setup();
    const stops = t.open();
    stops.decline({ ...t.request(START + 5_000), clockAhead: null });
    expect(stops.wroteSinceDecline(t.request(START + 5_000))).toBe(false);
    expect(stops.wroteSinceDecline(t.request(START + 5_001))).toBe(true);
  });

  it("keeps the latest 256 threads", () => {
    const t = setup();
    const stops = t.open();
    const refuse = (index: number) => {
      const request = t.request(START - 1, `thread-${index}`);
      stops.arrived(request);
      stops.decline(request);
    };
    for (let index = 0; index < 256; index++) refuse(index);
    // Refused once more, so no longer the oldest.
    refuse(0);
    refuse(256);
    for (const now of [stops, t.open()]) {
      expect(now.wroteSinceDecline(t.request(START - 1, "thread-0"))).toBe(false);
      expect(now.wroteSinceDecline(t.request(START - 1, "thread-1"))).toBe(true);
      expect(now.wroteSinceDecline(t.request(START - 1, "thread-256"))).toBe(false);
    }
  });
});
