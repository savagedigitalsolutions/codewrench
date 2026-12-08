import { XIcon } from "lucide-react";
import { createContext, useContext, type DragEvent } from "react";
import { Button } from "../ui/button";
import { MenuItem, MenuSeparator } from "../ui/menu";
import type { GridEdge } from "./workspaceLayout";

/**
 * What a split pane lets its session header do: be dragged to another pane, move within the
 * grid, and close. Null outside a split view, so a lone session shows none of it.
 */
export type ThreadPaneChrome = {
  title: string;
  /** Directions the pane can still move in. */
  moves: readonly GridEdge[];
  /** False when the pane already has a row to itself. */
  canSplit: boolean;
  move: (edge: GridEdge) => void;
  split: (edge: "top" | "bottom") => void;
  /** The first session follows the route and has no close. */
  close: (() => void) | null;
  dragStart: (event: DragEvent) => void;
  dragEnd: () => void;
};

export const ThreadPaneChromeContext = createContext<ThreadPaneChrome | null>(null);

export const useThreadPaneChrome = () => useContext(ThreadPaneChromeContext);

const MOVES = [
  ["left", "Move left"],
  ["right", "Move right"],
  ["top", "Move up"],
  ["bottom", "Move down"],
] as const;
const SPLITS = [
  ["top", "Split above"],
  ["bottom", "Split below"],
] as const;

/** Menu items for a session header's own menu; renders nothing outside a split view. */
export function ThreadPaneMenuItems() {
  const pane = useThreadPaneChrome();
  if (!pane) return null;
  return (
    <>
      <MenuSeparator />
      {MOVES.map(([edge, label]) => (
        <MenuItem key={label} disabled={!pane.moves.includes(edge)} onClick={() => pane.move(edge)}>
          {label}
        </MenuItem>
      ))}
      {SPLITS.map(([edge, label]) => (
        <MenuItem key={label} disabled={!pane.canSplit} onClick={() => pane.split(edge)}>
          {label}
        </MenuItem>
      ))}
      {pane.close ? (
        <>
          <MenuSeparator />
          <MenuItem onClick={pane.close}>Close pane</MenuItem>
        </>
      ) : null}
    </>
  );
}

export function ThreadPaneCloseButton() {
  const pane = useThreadPaneChrome();
  if (!pane?.close) return null;
  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label={`Close pane for ${pane.title}`}
      title="Close pane"
      onClick={pane.close}
    >
      <XIcon className="size-4" />
    </Button>
  );
}
