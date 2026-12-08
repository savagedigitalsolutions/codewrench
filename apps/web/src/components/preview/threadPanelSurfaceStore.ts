import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";

import type { PanelSurface, PanelSurfaceChoice } from "./threadPanelSurface.logic";

interface ThreadPanelSurfaceState {
  /** The owner's own pick per thread. Never saved: after a restart the computer leads again. */
  readonly choices: Readonly<Record<string, PanelSurfaceChoice>>;
  /** Threads whose browser panel is showing the agent's computer right now. */
  readonly computerShown: Readonly<Record<string, true>>;
  readonly choose: (
    threadRef: ScopedThreadRef,
    surface: PanelSurface,
    knownCardIds?: ReadonlyArray<string>,
  ) => void;
  readonly setComputerShown: (threadRef: ScopedThreadRef, shown: boolean) => void;
}

export const useThreadPanelSurfaceStore = create<ThreadPanelSurfaceState>((set) => ({
  choices: {},
  computerShown: {},
  choose: (threadRef, surface, knownCardIds = []) =>
    set((state) => ({
      choices: { ...state.choices, [scopedThreadKey(threadRef)]: { surface, knownCardIds } },
    })),
  setComputerShown: (threadRef, shown) =>
    set((state) => {
      const key = scopedThreadKey(threadRef);
      if (shown === (state.computerShown[key] === true)) return state;
      if (shown) return { computerShown: { ...state.computerShown, [key]: true } };
      const { [key]: _hidden, ...rest } = state.computerShown;
      return { computerShown: rest };
    }),
}));
