/**
 * Which of the server's computer containers to remove. Pure, so the "never a running or busy one"
 * rule is pinned by tests rather than by a real podman.
 *
 * A container stuck in "stopping" (its podman process was killed mid-stop, so nothing will ever
 * finish the stop) can neither be started nor stopped again, and an exited one is only a cached
 * copy: the next start recreates it, and its home and browser profile live on the host.
 *
 * @module staleContainers
 */
import * as Duration from "effect/Duration";

import { CONTAINER_LABEL, containerNameFor } from "./computerLayout.ts";
import type { PodmanContainer } from "./Podman.ts";

const STUCK_STOPPING_AFTER = Duration.minutes(10);
const UNUSED_AFTER = Duration.hours(1);

const NAME_PREFIX = containerNameFor("");
/** States podman leaves a container in when nothing runs in it. Everything else is kept. */
const IDLE_STATES = new Set(["exited", "created", "configured", "stopped"]);

export interface StaleContainer {
  readonly name: string;
  readonly computerId: string;
  readonly state: string;
  /** Time since podman or the server last saw the container change or be used. */
  readonly ageMs: number;
}

export interface StaleContainerInput {
  readonly now: number;
  /** Computer ids the server is using right now: watched, controlled or held for a sign-in. */
  readonly busy: ReadonlySet<string>;
  /** When the server last used each computer, by computer id. */
  readonly lastUsedAt: ReadonlyMap<string, number>;
}

/** podman's unix-second timestamps; zero and Go's zero time mean "never". */
const toMillis = (seconds: number | undefined) =>
  seconds !== undefined && seconds > 0 ? seconds * 1000 : undefined;

export const staleContainers = (
  containers: ReadonlyArray<PodmanContainer>,
  input: StaleContainerInput,
): ReadonlyArray<StaleContainer> =>
  containers.flatMap((container) => {
    if (container.Labels?.[CONTAINER_LABEL] !== "1") return [];
    const name = container.Names.find((candidate) => candidate.startsWith(NAME_PREFIX));
    if (name === undefined) return [];
    const computerId = name.slice(NAME_PREFIX.length);
    if (computerId.length === 0 || input.busy.has(computerId)) return [];
    const state = container.State.toLowerCase();
    const limit =
      state === "stopping" ? STUCK_STOPPING_AFTER : IDLE_STATES.has(state) ? UNUSED_AFTER : null;
    if (limit === null) return [];
    const times = [
      toMillis(container.Created),
      toMillis(container.StartedAt),
      toMillis(container.ExitedAt),
      input.lastUsedAt.get(computerId),
    ].filter((time) => time !== undefined);
    // Without any timestamp its age is unknown, so it stays.
    if (times.length === 0) return [];
    const ageMs = input.now - Math.max(...times);
    return ageMs >= Duration.toMillis(limit) ? [{ name, computerId, state, ageMs }] : [];
  });
