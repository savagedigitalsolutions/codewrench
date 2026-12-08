import type { DirectorBoard } from "@t3tools/contracts";
import { useId, useState } from "react";

import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { formatUsd } from "./director2.logic";
import type { useDirectorCommand } from "./useDirector2";

/**
 * The spending limit for all the Director's work in a day, with what is spent and what the agents'
 * own limits add up to, so the whole budget is set where the agents are.
 */
export function BoardSpending({
  board,
  command,
}: {
  board: DirectorBoard;
  command: ReturnType<typeof useDirectorCommand>;
}) {
  const id = useId();
  const current = board.limits.dailyBudgetUsd;
  const [limit, setLimit] = useState(current === null ? "" : String(current));
  const key = "board:budget";
  const busy = command.pending === key;
  const value = limit.trim() === "" ? null : Number(limit);
  const valid = value === null || (Number.isFinite(value) && value >= 0);
  const capped = board.lanes.filter((lane) => lane.dailyCapUsd !== null);
  const shares = capped.reduce((sum, lane) => sum + (lane.dailyCapUsd ?? 0), 0);
  return (
    <section data-wb-d2-board-spending="" aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`}>Daily Spending</h3>
      <p>
        {formatUsd(board.spentTodayUsd)} spent today
        {current === null ? ", with no limit for all agents." : ` of ${formatUsd(current)}.`}
        {capped.length > 0 &&
          ` ${capped.length} ${capped.length === 1 ? "agent has its" : "agents have their"} own limit, ${formatUsd(shares)} together.`}
      </p>
      <form
        data-wb-d2-field=""
        onSubmit={(event) => {
          event.preventDefault();
          if (!valid) return;
          void command.run(
            { _tag: "board.update", dailyBudgetUsd: value },
            {
              key,
              success:
                value === null
                  ? "The Director's work has no daily limit now"
                  : `The daily limit for all agents is ${formatUsd(value)}`,
              failure: "Could not save the daily limit",
            },
          );
        }}
      >
        <label htmlFor={`${id}-limit`}>Daily Limit for All Agents (US Dollars)</label>
        <span data-wb-d2-inline="">
          <Input
            id={`${id}-limit`}
            type="number"
            inputMode="decimal"
            min={0}
            placeholder="No limit"
            value={limit}
            aria-invalid={!valid || undefined}
            onChange={(event) => setLimit(event.target.value)}
          />
          <Button type="submit" size="sm" variant="outline" disabled={busy || !valid}>
            {busy ? "Saving…" : "Save"}
          </Button>
        </span>
      </form>
    </section>
  );
}
