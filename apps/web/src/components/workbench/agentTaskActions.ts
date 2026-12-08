import type { AgentTaskItem } from "@t3tools/contracts";
import { create } from "zustand";

/**
 * What the owner just did to task cards. Handled cards keep showing their result ("Approved",
 * "Answered") for this session, where they were, after the work itself moves on. What was put
 * off with Not now is kept on the server instead (`useNotNow`).
 */

const HANDLED_LIMIT = 30;

export interface HandledTask {
  readonly environmentId: string;
  readonly item: AgentTaskItem;
  readonly result: string;
  readonly at: string;
}

interface AgentTaskActionsState {
  readonly handled: ReadonlyArray<HandledTask>;
  readonly recordHandled: (entry: HandledTask) => void;
}

export const useAgentTaskActions = create<AgentTaskActionsState>()((set) => ({
  handled: [],
  recordHandled: (entry) =>
    set((state) => ({
      handled: [
        ...state.handled.filter(
          (held) => held.environmentId !== entry.environmentId || held.item.key !== entry.item.key,
        ),
        entry,
      ].slice(-HANDLED_LIMIT),
    })),
}));
