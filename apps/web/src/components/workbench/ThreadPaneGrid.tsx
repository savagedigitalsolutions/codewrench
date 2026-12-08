import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type ReactNode,
} from "react";
import { watchThreadContextDrag } from "../chat/threadContextDrag";
import { ThreadPaneChromeContext, type ThreadPaneChrome } from "./ThreadPaneChrome";
import {
  distributeRowWidths,
  equalizeGridPair,
  equalizeGridRowPair,
  moveGridPane,
  nudgeGridPane,
  resizeGridColumns,
  resizeGridRows,
  swapGridPanes,
  type GridEdge,
  type GridLayout,
} from "./workspaceLayout";

type Pane = {
  id: string;
  sessionKey: string | undefined;
  title: string;
  focused: boolean;
  content: ReactNode;
  onFocus: () => void;
  onClose?: (() => void) | undefined;
};
function edgeAt(rect: DOMRect, point: { x: number; y: number }): GridEdge | "center" {
  const x = (point.x - rect.left) / Math.max(1, rect.width);
  const y = (point.y - rect.top) / Math.max(1, rect.height);
  return y < 0.2 ? "top" : y > 0.8 ? "bottom" : x < 0.2 ? "left" : x > 0.8 ? "right" : "center";
}
const dropEdge = (event: DragEvent) =>
  edgeAt(event.currentTarget.getBoundingClientRect(), { x: event.clientX, y: event.clientY });

/** The pane edge under a pointer, for a session dragged in from the sidebar. Null in a pane's middle. */
export function paneEdgeAt(
  grid: Element,
  point: { x: number; y: number },
): { id: string; edge: GridEdge } | null {
  const pane = document
    .elementFromPoint?.(point.x, point.y)
    ?.closest<HTMLElement>("[data-wb-thread-pane]");
  const id = pane?.dataset.paneId;
  if (!pane || !id || !grid.contains(pane)) return null;
  // A composer takes a dropped session as context, so the pane's bottom edge sits above it.
  const box = pane.getBoundingClientRect();
  const composer = pane.querySelector("[data-thread-context-drop]")?.getBoundingClientRect();
  const bottom = composer && composer.top > box.top ? composer.top : box.bottom;
  const edge = edgeAt(new DOMRect(box.x, box.y, box.width, bottom - box.top), point);
  return edge === "center" ? null : { id, edge };
}

const EDGES = ["left", "right", "top", "bottom"] as const;

type PaneActions = {
  move: (id: string, edge: GridEdge) => void;
  split: (id: string, edge: "top" | "bottom") => void;
  close: (id: string) => void;
  dragStart: (id: string, event: DragEvent) => void;
  dragEnd: () => void;
};

/**
 * Hands one pane's controls to the session header inside it. Every prop is a primitive or
 * stable, so a header only re-renders when its own pane's controls change.
 */
function PaneChrome({
  id,
  title,
  moves,
  canSplit,
  closable,
  actions,
  children,
}: {
  id: string;
  title: string;
  /** Comma-joined edges, or "off" outside a split view. */
  moves: string;
  canSplit: boolean;
  closable: boolean;
  actions: PaneActions;
  children: ReactNode;
}) {
  const chrome = useMemo<ThreadPaneChrome | null>(
    () =>
      moves === "off"
        ? null
        : {
            title,
            moves: EDGES.filter((edge) => moves.split(",").includes(edge)),
            canSplit,
            move: (edge) => actions.move(id, edge),
            split: (edge) => actions.split(id, edge),
            close: closable ? () => actions.close(id) : null,
            dragStart: (event) => actions.dragStart(id, event),
            dragEnd: actions.dragEnd,
          },
    [actions, canSplit, closable, id, moves, title],
  );
  return <ThreadPaneChromeContext value={chrome}>{children}</ThreadPaneChromeContext>;
}

/** Narrower than this a chat pane gets crunched; every pane keeps at least this width and scrolls sideways instead. */
const MIN_PANE_WIDTH = 420;

/** Flat keyed sections preserve each mounted composer when it moves between rows. */
export function ThreadPaneGrid({
  layout,
  panes,
  active,
  onLayout,
}: {
  layout: GridLayout;
  panes: Pane[];
  active: boolean;
  onLayout: (layout: GridLayout) => void;
}) {
  const grid = useRef<HTMLDivElement>(null);
  const dragging = useRef<string | null>(null);
  const [drop, setDrop] = useState<{ id: string; edge: GridEdge | "center" } | null>(null);
  const [viewportWidth, setViewportWidth] = useState(0);
  const resize = useRef<{ layout: GridLayout; start: number; span: number } | null>(null);
  const split = panes.length > 1;
  useEffect(() => {
    const scrollport = grid.current?.parentElement;
    if (!scrollport) return;
    const measure = () => {
      const next = Math.round(scrollport.clientWidth);
      setViewportWidth((current) => (current === next ? current : next));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(scrollport);
    return () => observer.disconnect();
  }, []);
  const latest = useRef({ layout, panes, onLayout });
  useEffect(() => {
    latest.current = { layout, panes, onLayout };
  });
  // A session dragged from the sidebar marks the pane edge it would snap to. Over a composer
  // the drop attaches the session there instead, so no edge is marked.
  useEffect(
    () =>
      watchThreadContextDrag((drag) => {
        const element = grid.current;
        const next =
          drag && element && drag.target?.contains(element) ? paneEdgeAt(element, drag) : null;
        setDrop((current) =>
          current?.id === next?.id && current?.edge === next?.edge ? current : next,
        );
      }),
    [],
  );
  const actions = useMemo<PaneActions>(
    () => ({
      move: (id, edge) => {
        const current = latest.current;
        current.onLayout(nudgeGridPane(current.layout, id, edge));
      },
      split: (id, edge) => {
        const current = latest.current;
        const target = current.layout.rows
          .find((row) => row.includes(id))
          ?.find((other) => other !== id);
        if (target) current.onLayout(moveGridPane(current.layout, id, target, edge));
      },
      close: (id) => latest.current.panes.find((pane) => pane.id === id)?.onClose?.(),
      dragStart: (id, event) => {
        dragging.current = id;
        event.dataTransfer.setData("text/plain", id);
        event.dataTransfer.effectAllowed = "move";
      },
      dragEnd: () => {
        dragging.current = null;
        setDrop(null);
      },
    }),
    [],
  );
  const maxCols = Math.max(1, ...layout.rows.map((row) => row.length));
  const floorPx = maxCols * MIN_PANE_WIDTH;
  const snapPercentTotal =
    active && split && layout.paneWidthPercent ? maxCols * layout.paneWidthPercent : null;
  const effectiveGridWidth =
    active && split && viewportWidth > 0
      ? Math.max(
          viewportWidth,
          floorPx,
          snapPercentTotal ? (viewportWidth * snapPercentTotal) / 100 : 0,
        )
      : 0;
  const minRowFraction = effectiveGridWidth > 0 ? MIN_PANE_WIDTH / effectiveGridWidth : 0;
  const rowTotal = layout.rowWeights.reduce((sum, weight) => sum + weight, 0) || 1;
  let top = 0;
  const positions = new Map<
    string,
    { style: CSSProperties; row: number; column: number; left: number; top: number; height: number }
  >();
  layout.rows.forEach((row, rowIndex) => {
    const height = ((layout.rowWeights[rowIndex] ?? 1) / rowTotal) * 100;
    const rawWeights = row.map((id) => layout.weights[id] ?? 1);
    const total = rawWeights.reduce((sum, weight) => sum + weight, 0) || 1;
    const widthsPct =
      effectiveGridWidth > 0
        ? distributeRowWidths(rawWeights, effectiveGridWidth, MIN_PANE_WIDTH).map(
            (px) => (px / effectiveGridWidth) * 100,
          )
        : rawWeights.map((weight) => (weight / total) * 100);
    let left = 0;
    row.forEach((id, column) => {
      const width = widthsPct[column]!;
      positions.set(id, {
        row: rowIndex,
        column,
        left,
        top,
        height,
        style: {
          position: "absolute",
          left: `calc(${left}% + ${column ? 3 : 0}px)`,
          top: `calc(${top}% + ${rowIndex ? 3 : 0}px)`,
          width: `calc(${width}% - ${(column ? 3 : 0) + (column < row.length - 1 ? 3 : 0)}px)`,
          height: `calc(${height}% - ${(rowIndex ? 3 : 0) + (rowIndex < layout.rows.length - 1 ? 3 : 0)}px)`,
        },
      });
      left += width;
    });
    top += height;
  });
  const separator = (
    key: string,
    orientation: "horizontal" | "vertical",
    style: CSSProperties,
    apply: (base: GridLayout, delta: number) => GridLayout,
    onReset: () => void,
  ) => (
    <div
      key={key}
      role="separator"
      tabIndex={0}
      aria-label={key}
      aria-orientation={orientation}
      data-wb-thread-divider=""
      style={{ position: "absolute", ...style }}
      onDoubleClick={(event) => {
        event.preventDefault();
        onReset();
      }}
      onPointerDown={(event) => {
        const bounds = grid.current?.getBoundingClientRect();
        if (event.button !== 0 || !bounds) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        resize.current = {
          layout,
          start: orientation === "vertical" ? event.clientX : event.clientY,
          span: Math.max(1, orientation === "vertical" ? bounds.width : bounds.height),
        };
      }}
      onPointerMove={(event) => {
        const current = resize.current;
        if (!current || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
        onLayout(
          apply(
            current.layout,
            ((orientation === "vertical" ? event.clientX : event.clientY) - current.start) /
              current.span,
          ),
        );
      }}
      onPointerUp={(event) => {
        resize.current = null;
        if (event.currentTarget.hasPointerCapture(event.pointerId))
          event.currentTarget.releasePointerCapture(event.pointerId);
      }}
      onPointerCancel={() => {
        resize.current = null;
      }}
      onLostPointerCapture={() => {
        resize.current = null;
      }}
      onKeyDown={(event) => {
        const [negative, positive] =
          orientation === "vertical" ? ["ArrowLeft", "ArrowRight"] : ["ArrowUp", "ArrowDown"];
        if (event.key !== negative && event.key !== positive) return;
        event.preventDefault();
        onLayout(apply(layout, (event.key === negative ? -1 : 1) * (event.shiftKey ? 0.1 : 0.025)));
      }}
    />
  );
  return (
    <div
      ref={grid}
      data-wb-session-grid=""
      data-split={active && split ? "true" : undefined}
      style={{
        position: "relative",
        flex: 1,
        minWidth:
          active && split
            ? snapPercentTotal
              ? `max(${floorPx}px, ${snapPercentTotal}%)`
              : floorPx
            : 0,
        minHeight: active && split ? layout.rows.length * 260 : 0,
      }}
    >
      {panes.map((pane) => {
        const position = positions.get(pane.id);
        if (!position) return null;
        const row = layout.rows[position.row]!;
        return (
          <section
            key={pane.id}
            data-wb-thread-pane=""
            data-pane-id={pane.id}
            data-session-key={pane.sessionKey}
            data-focused={pane.focused ? "true" : undefined}
            data-drop-edge={drop?.id === pane.id ? drop.edge : undefined}
            hidden={!active && pane.id !== "primary"}
            inert={!active && pane.id !== "primary"}
            tabIndex={-1}
            aria-label={pane.title}
            style={
              !active && pane.id === "primary" ? { position: "absolute", inset: 0 } : position.style
            }
            onFocusCapture={pane.onFocus}
            onPointerDown={pane.onFocus}
            onDragOver={(event) => {
              if (!dragging.current || dragging.current === pane.id) return;
              event.preventDefault();
              setDrop({ id: pane.id, edge: dropEdge(event) });
            }}
            onDragLeave={() => setDrop(null)}
            onDrop={(event) => {
              const source = dragging.current;
              dragging.current = null;
              setDrop(null);
              if (!source || source === pane.id) return;
              event.preventDefault();
              event.stopPropagation();
              const edge = dropEdge(event);
              onLayout(
                edge === "center"
                  ? swapGridPanes(layout, source, pane.id)
                  : moveGridPane(layout, source, pane.id, edge),
              );
            }}
          >
            <PaneChrome
              id={pane.id}
              title={pane.title}
              moves={
                active && split
                  ? EDGES.filter((edge) => nudgeGridPane(layout, pane.id, edge) !== layout).join(
                      ",",
                    )
                  : "off"
              }
              canSplit={row.length > 1}
              closable={pane.onClose !== undefined}
              actions={actions}
            >
              <div data-wb-thread-pane-content="">{pane.content}</div>
            </PaneChrome>
          </section>
        );
      })}
      {active &&
        split &&
        layout.rows.flatMap((row, rowIndex) =>
          row.flatMap((id, column) => {
            const p = positions.get(id)!;
            const controls: ReactNode[] = [];
            if (column)
              controls.push(
                separator(
                  `Resize before ${panes.find((pane) => pane.id === id)?.title ?? id}`,
                  "vertical",
                  {
                    left: `calc(${p.left}% - 3px)`,
                    top: `${p.top}%`,
                    width: 6,
                    height: `${p.height}%`,
                  },
                  (base, delta) =>
                    resizeGridColumns(base, row[column - 1]!, id, delta, minRowFraction),
                  () => onLayout(equalizeGridPair(layout, row[column - 1]!, id)),
                ),
              );
            if (!column && rowIndex)
              controls.push(
                separator(
                  `Resize row ${rowIndex + 1}`,
                  "horizontal",
                  {
                    top: `calc(${p.top}% - 3px)`,
                    left: 0,
                    height: 6,
                    width: "100%",
                    cursor: "row-resize",
                  },
                  (base, delta) => resizeGridRows(base, rowIndex - 1, delta),
                  () => onLayout(equalizeGridRowPair(layout, rowIndex - 1)),
                ),
              );
            return controls;
          }),
        )}
    </div>
  );
}
