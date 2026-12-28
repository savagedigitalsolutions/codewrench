import {
  DIRECTOR_GLOBAL_CONCURRENCY_MAX,
  type DirectorBoard,
  type WorkspaceAgent,
} from "@t3tools/contracts";
import { useEffect, useId, useMemo, useState } from "react";

import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import type { useDirectorCommand } from "./useDirector2";

const RAM_MIN = 50;
const RAM_MAX = 99;

/**
 * Live fleet concurrency, host memory admission gate, and provider-account spread across active
 * team agents. Lets the owner raise or lower global parallelism and RAM threshold directly from
 * the Team view.
 */
export function BoardCapacity({
  board,
  agents,
  command,
}: {
  board: DirectorBoard;
  agents: ReadonlyArray<WorkspaceAgent>;
  command: ReturnType<typeof useDirectorCommand>;
}) {
  const id = useId();
  const currentRam = board.limits.hostMemoryAdmissionPercent;
  const [ramText, setRamText] = useState(String(currentRam));
  useEffect(() => {
    setRamText(String(currentRam));
  }, [currentRam]);

  const activeSlots = useMemo(
    () =>
      board.items.filter((item) => item.state === "running" || item.state === "verifying").length,
    [board.items],
  );
  const queuedCount = useMemo(
    () => board.items.filter((item) => item.state === "queued").length,
    [board.items],
  );
  const providerSpread = useMemo(() => {
    const counts = new Map<string, number>();
    for (const agent of agents) {
      const instanceId = agent.profile.modelSelection?.instanceId;
      if (!instanceId) continue;
      counts.set(instanceId, (counts.get(instanceId) ?? 0) + 1);
    }
    return [...counts.entries()].toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [agents]);

  const parsedRam = ramText.trim() === "" ? NaN : Number(ramText);
  const ramValid = Number.isInteger(parsedRam) && parsedRam >= RAM_MIN && parsedRam <= RAM_MAX;
  const ramChanged = ramValid && parsedRam !== currentRam;
  const key = "board:capacity";
  const busy = command.pending === key;

  return (
    <section data-wb-d2-board-capacity="" aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`}>Fleet Capacity</h3>
      <p>
        {activeSlots} of {board.limits.globalConcurrency} slots active
        {queuedCount > 0 ? ` · ${queuedCount} queued` : ""}
        {` · RAM gate ${currentRam}%`}
      </p>
      {providerSpread.length > 0 && (
        <ul data-wb-d2-provider-spread="" aria-label="Agent provider spread">
          {providerSpread.map(([instanceId, count]) => (
            <li key={instanceId}>
              <span>{instanceId}</span>
              <strong>{count}</strong>
            </li>
          ))}
        </ul>
      )}
      <div data-wb-d2-capacity-fields="">
        <div data-wb-d2-field="">
          <label htmlFor={`${id}-concurrency`}>Parallel Limit</label>
          <select
            id={`${id}-concurrency`}
            value={board.limits.globalConcurrency}
            disabled={busy}
            onChange={(event) => {
              const next = Number(event.target.value);
              void command.run(
                { _tag: "board.update", globalConcurrency: next },
                {
                  key,
                  success: `Parallel limit set to ${next}`,
                  failure: "Could not save the parallel limit",
                },
              );
            }}
          >
            {Array.from({ length: DIRECTOR_GLOBAL_CONCURRENCY_MAX }, (_, index) => index + 1).map(
              (n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ),
            )}
          </select>
        </div>
        <form
          data-wb-d2-field=""
          onSubmit={(event) => {
            event.preventDefault();
            if (!ramValid || !ramChanged) return;
            void command.run(
              { _tag: "board.update", hostMemoryAdmissionPercent: parsedRam },
              {
                key,
                success: `RAM gate set to ${parsedRam}%`,
                failure: "Could not save the RAM admission threshold",
              },
            );
          }}
        >
          <label htmlFor={`${id}-ram`}>RAM Admission (%)</label>
          <span data-wb-d2-inline="">
            <Input
              id={`${id}-ram`}
              type="number"
              min={RAM_MIN}
              max={RAM_MAX}
              step={1}
              value={ramText}
              disabled={busy}
              onChange={(event) => setRamText(event.target.value)}
            />
            <Button type="submit" size="sm" variant="outline" disabled={busy || !ramChanged}>
              Save
            </Button>
          </span>
          {!ramValid && (
            <small>
              Enter a whole percentage between {RAM_MIN} and {RAM_MAX}.
            </small>
          )}
        </form>
      </div>
    </section>
  );
}
