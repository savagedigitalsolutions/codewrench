import type { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { pickThreadsToWarm, warmThreadKey, type WarmCandidate } from "./warm-recent-threads-logic";

const MAC = "env-mac" as EnvironmentId;
const SERVER = "env-server" as EnvironmentId;

const thread = (id: string, visitedMinute: number | null, extra: Partial<WarmCandidate> = {}) => ({
  environmentId: MAC,
  id,
  updatedAt: "2026-10-25T10:00:00.000Z",
  lastVisitedAt:
    visitedMinute === null
      ? null
      : `2026-10-25T09:${String(visitedMinute).padStart(2, "0")}:00.000Z`,
  archivedAt: null,
  ...extra,
});

const connected = new Set<string>([MAC]);

describe("pickThreadsToWarm", () => {
  it("takes the most recently opened conversations first, up to the limit", () => {
    const picked = pickThreadsToWarm({
      threads: [thread("old", 1), thread("newest", 30), thread("middle", 15)],
      connectedEnvironmentIds: connected,
      warmedAt: new Map(),
      limit: 2,
    });
    expect(picked.map((t) => t.id)).toEqual(["newest", "middle"]);
  });

  it("skips conversations never opened, archived, or on a disconnected computer", () => {
    const picked = pickThreadsToWarm({
      threads: [
        thread("never", null),
        thread("archived", 10, { archivedAt: "2026-10-25T09:50:00.000Z" }),
        thread("offline", 20, { environmentId: SERVER }),
        thread("kept", 5),
      ],
      connectedEnvironmentIds: connected,
      warmedAt: new Map(),
    });
    expect(picked.map((t) => t.id)).toEqual(["kept"]);
  });

  it("does not catch up a conversation again until it changes", () => {
    const quiet = thread("quiet", 10);
    const changed = thread("changed", 9, { updatedAt: "2026-10-25T10:05:00.000Z" });
    const picked = pickThreadsToWarm({
      threads: [quiet, changed],
      connectedEnvironmentIds: connected,
      warmedAt: new Map([
        [warmThreadKey(quiet), quiet.updatedAt],
        [warmThreadKey(changed), "2026-10-25T10:00:00.000Z"],
      ]),
    });
    expect(picked.map((t) => t.id)).toEqual(["changed"]);
  });

  it("keeps stable order on ties, ignores invalid dates and compares offsets by instant", () => {
    const rows = [
      thread("first", 4),
      thread("invalid", 1, { lastVisitedAt: "bad" }),
      thread("second", 4),
      thread("newest", 3, { lastVisitedAt: "2026-10-25T08:12:00-01:00" }),
      thread("old", 1),
    ];
    const pick = (limit: number) =>
      pickThreadsToWarm({
        threads: rows,
        connectedEnvironmentIds: connected,
        warmedAt: new Map(),
        limit,
      });
    expect(pick(3).map((t) => t.id)).toEqual(["newest", "first", "second"]);
    expect(pick(0)).toEqual([]);
  });

  it("keeps a conversation that dropped out of the recent ones out of the work", () => {
    const picked = pickThreadsToWarm({
      threads: [thread("a", 3), thread("b", 2), thread("c", 1)],
      connectedEnvironmentIds: connected,
      warmedAt: new Map([[warmThreadKey(thread("a", 3)), "2026-10-25T10:00:00.000Z"]]),
      limit: 2,
    });
    expect(picked.map((t) => t.id)).toEqual(["b"]);
  });
});
