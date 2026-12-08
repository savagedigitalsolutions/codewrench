import { describe, expect, it } from "@effect/vitest";

import { AGENT_LABEL, CONTAINER_LABEL } from "./computerLayout.ts";
import type { PodmanContainer } from "./Podman.ts";
import { staleContainers } from "./staleContainers.ts";

const MINUTE = 60_000;
const NOW = 1_794_290_000_000;
const secondsAgo = (minutes: number) => Math.floor((NOW - minutes * MINUTE) / 1000);

const container = (
  id: string,
  State: string,
  times: { started?: number; exited?: number; created?: number } = {},
  overrides: Partial<PodmanContainer> = {},
): PodmanContainer => ({
  Names: [`codewrench-computer-${id}`],
  State,
  Labels: { [CONTAINER_LABEL]: "1", [AGENT_LABEL]: id },
  Created: times.created ?? secondsAgo(7 * 24 * 60),
  // podman reports a never-exited container with Go's zero time.
  ExitedAt: times.exited ?? -62_135_596_800,
  StartedAt: times.started ?? secondsAgo(6 * 24 * 60),
  ...overrides,
});

const idle = { now: NOW, busy: new Set<string>(), lastUsedAt: new Map<string, number>() };
const names = (containers: ReadonlyArray<{ readonly name: string }>) =>
  containers.map((item) => item.name);

describe("staleContainers", () => {
  it("removes one stuck stopping for days and an exited one unused for hours", () => {
    const result = staleContainers(
      [
        container("stuck", "stopping"),
        container("old", "exited", { exited: secondsAgo(5 * 24 * 60) }),
      ],
      idle,
    );
    expect(result).toEqual([
      {
        name: "codewrench-computer-stuck",
        computerId: "stuck",
        state: "stopping",
        ageMs: 6 * 24 * 60 * MINUTE,
      },
      {
        name: "codewrench-computer-old",
        computerId: "old",
        state: "exited",
        ageMs: 5 * 24 * 60 * MINUTE,
      },
    ]);
  });

  it("never removes a running, paused or restarting container, however old", () => {
    const result = staleContainers(
      [
        container("up", "running"),
        container("paused", "paused"),
        container("again", "restarting"),
        container("odd", "unknown"),
      ],
      idle,
    );
    expect(result).toEqual([]);
  });

  it("waits ten minutes for a stop and an hour for an exited or created container", () => {
    const result = staleContainers(
      [
        container("stopping-now", "stopping", { started: secondsAgo(9) }),
        container("stopping-long", "stopping", { started: secondsAgo(11) }),
        container("exited-recently", "exited", { exited: secondsAgo(59) }),
        container("exited-long", "exited", { exited: secondsAgo(61) }),
        container("created-recently", "created", { created: secondsAgo(30), started: 0 }),
        container("created-long", "created", { created: secondsAgo(90), started: 0 }),
      ],
      idle,
    );
    expect(names(result)).toEqual([
      "codewrench-computer-stopping-long",
      "codewrench-computer-exited-long",
      "codewrench-computer-created-long",
    ]);
  });

  it("keeps a computer the server is using, and counts its last use as activity", () => {
    const result = staleContainers(
      [
        container("watched", "stopping"),
        container("used-recently", "exited", { exited: secondsAgo(3 * 60) }),
        container("used-long-ago", "exited", { exited: secondsAgo(3 * 60) }),
      ],
      {
        now: NOW,
        busy: new Set(["watched"]),
        lastUsedAt: new Map([
          ["used-recently", NOW - 20 * MINUTE],
          ["used-long-ago", NOW - 2 * 60 * MINUTE],
        ]),
      },
    );
    expect(names(result)).toEqual(["codewrench-computer-used-long-ago"]);
  });

  it("only touches containers this server made, and keeps one whose age is unknown", () => {
    const result = staleContainers(
      [
        container("unlabelled", "exited", {}, { Labels: {} }),
        container("foreign", "exited", {}, { Names: ["someone-elses-container"] }),
        container("no-times", "exited", {}, { Created: 0, StartedAt: 0, ExitedAt: 0 }),
        container("mine", "Exited"),
      ],
      idle,
    );
    expect(names(result)).toEqual(["codewrench-computer-mine"]);
  });
});
