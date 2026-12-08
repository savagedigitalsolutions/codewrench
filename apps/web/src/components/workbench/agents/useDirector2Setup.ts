import type {
  DirectorBoard,
  Director2Settings,
  EnvironmentId,
  WorkspaceAgent,
} from "@t3tools/contracts";
import { useMemo, useRef } from "react";

import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import type { FirstRunChoices } from "./FirstRun";
import { outcomeSuggestions } from "./director2.logic";
import { useSaveDirector2Settings, type useDirectorCommand } from "./useDirector2";

/**
 * Turning the new Director on from the first run, and off again. Suggestions for what it should
 * own come from agents' goals and from schedules, which load only while setup is open.
 */
export function useDirector2Setup({
  environmentId,
  connected,
  settings,
  board,
  command,
  agents,
  setupOpen,
  onTurnedOn,
  onTurnedOff,
}: {
  environmentId: EnvironmentId | null;
  connected: boolean;
  settings: Director2Settings;
  board: DirectorBoard | null;
  command: ReturnType<typeof useDirectorCommand>;
  /** Active agents. */
  agents: ReadonlyArray<WorkspaceAgent>;
  setupOpen: boolean;
  onTurnedOn: () => void;
  onTurnedOff: () => void;
}) {
  const schedules = useEnvironmentQuery(
    setupOpen && environmentId && connected
      ? serverEnvironment.scheduledTasksLive({ environmentId, input: {} })
      : null,
  );
  const suggestions = useMemo(
    () =>
      outcomeSuggestions({
        goals: agents.flatMap((agent) => agent.goals ?? []),
        schedules: schedules.data?.tasks ?? [],
        existing: board?.initiatives.map((initiative) => initiative.title) ?? [],
      }),
    [agents, schedules.data, board],
  );
  const save = useSaveDirector2Settings(environmentId);
  const createdOutcomes = useRef(new Set<string>());

  // Saves the choices in order (the Director's agent and limits, the outcomes, then the switches)
  // and stops at the first failure, so trying again repeats only what is left.
  const turnOn = async (choices: FirstRunChoices): Promise<string | null> => {
    const updated = await command.run(
      {
        _tag: "board.update",
        directorAgentId: choices.directorAgentId,
        dailyBudgetUsd: choices.dailyBudgetUsd,
        globalConcurrency: choices.globalConcurrency,
      },
      { key: "first-run", failure: "Could not save the Director's settings" },
    );
    if (!updated) return "The Director's agent and limits were not saved. Try again.";
    const existing = new Set(updated.board.initiatives.map((i) => i.title.toLowerCase()));
    for (const title of choices.outcomes) {
      const key = title.toLowerCase();
      if (existing.has(key) || createdOutcomes.current.has(key)) continue;
      const created = await command.run(
        { _tag: "initiative.create", title },
        { key: "first-run", failure: `Could not add "${title}"` },
      );
      if (!created) return `"${title}" was not added. Try again; the outcomes before it are saved.`;
      createdOutcomes.current.add(key);
    }
    if (!(await save(settings, { enabled: true, shadow: choices.suggestOnly })))
      return "Everything is saved except the switch that turns it on. Try again.";
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: "The Director is on",
        description: choices.suggestOnly
          ? "It is in suggest mode: it records what it would do and starts nothing on its own."
          : undefined,
      }),
    );
    onTurnedOn();
    return null;
  };

  const turnOff = async () => {
    if (
      !window.confirm(
        "Turn off the new Director? The Agents tab goes back to the old layout and the Director stops planning. Its outcomes and history are kept.",
      )
    )
      return;
    const saved = await save(settings, { enabled: false, shadow: false });
    toastManager.add(
      stackedThreadToast(
        saved
          ? { type: "success", title: "The new Director is off" }
          : { type: "error", title: "Could not turn it off", description: "Try again." },
      ),
    );
    if (saved) onTurnedOff();
  };

  return { suggestions, turnOn, turnOff };
}
