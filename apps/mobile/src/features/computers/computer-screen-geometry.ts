/** Where an agent computer's desktop sits on the phone. `scale` is phone points per desktop pixel. */
export interface ScreenView {
  readonly scale: number;
  readonly left: number;
  readonly top: number;
}

export interface Size {
  readonly width: number;
  readonly height: number;
}

export interface Point {
  readonly x: number;
  readonly y: number;
}

const fitScale = (desktop: Size, stage: Size) =>
  Math.min(stage.width / desktop.width, stage.height / desktop.height);

/** Close enough to read a dense page, whatever the size of the phone. */
const maxScale = (desktop: Size, stage: Size) => Math.max(fitScale(desktop, stage) * 3, 1.5);

/** Centers the desktop when it is smaller than the stage; otherwise keeps its edges outside it. */
const place = (offset: number, content: number, stage: number) =>
  content <= stage ? (stage - content) / 2 : Math.min(0, Math.max(stage - content, offset));

function settle(view: ScreenView, desktop: Size, stage: Size): ScreenView {
  const scale = Math.min(maxScale(desktop, stage), Math.max(fitScale(desktop, stage), view.scale));
  return {
    scale,
    left: place(view.left, desktop.width * scale, stage.width),
    top: place(view.top, desktop.height * scale, stage.height),
  };
}

export const fitView = (desktop: Size, stage: Size) =>
  settle({ scale: 0, left: 0, top: 0 }, desktop, stage);

export const isZoomed = (view: ScreenView, desktop: Size, stage: Size) =>
  view.scale > fitScale(desktop, stage) * 1.01;

export const panBy = (view: ScreenView, desktop: Size, stage: Size, dx: number, dy: number) =>
  settle({ ...view, left: view.left + dx, top: view.top + dy }, desktop, stage);

/** Changes the scale and keeps the part of the desktop under `at` where it is. */
export function zoomTo(
  view: ScreenView,
  desktop: Size,
  stage: Size,
  at: Point,
  scale: number,
): ScreenView {
  const next = settle({ ...view, scale }, desktop, stage).scale;
  const ratio = next / view.scale;
  return settle(
    { scale: next, left: at.x - (at.x - view.left) * ratio, top: at.y - (at.y - view.top) * ratio },
    desktop,
    stage,
  );
}

/** One step in, to where the page is at its own size and can be read, or all the way back out. */
export const toggleZoom = (view: ScreenView, desktop: Size, stage: Size, at: Point) =>
  isZoomed(view, desktop, stage)
    ? fitView(desktop, stage)
    : zoomTo(
        view,
        desktop,
        stage,
        at,
        Math.max(1, stage.height / desktop.height, fitScale(desktop, stage) * 2),
      );

/** The view after the stage changes size, as it does when the keyboard opens. */
export function resizeStage(
  view: ScreenView,
  desktop: Size,
  previous: Size,
  stage: Size,
): ScreenView {
  if (!isZoomed(view, desktop, previous)) return fitView(desktop, stage);
  return panBy(
    view,
    desktop,
    stage,
    (stage.width - previous.width) / 2,
    (stage.height - previous.height) / 2,
  );
}
