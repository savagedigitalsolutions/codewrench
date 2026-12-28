import { describe, expect, it } from "vite-plus/test";

import {
  fitView,
  isZoomed,
  panBy,
  resizeStage,
  toggleZoom,
  zoomTo,
} from "./computer-screen-geometry";

const desktop = { width: 1280, height: 800 };
const stage = { width: 390, height: 600 };
const under = (view: ReturnType<typeof fitView>, x: number, y: number) => ({
  x: Math.round((x - view.left) / view.scale),
  y: Math.round((y - view.top) / view.scale),
});

describe("computer screen geometry", () => {
  it("shows the whole desktop, centered, to begin with", () => {
    const view = fitView(desktop, stage);
    expect(view.scale).toBeCloseTo(390 / 1280);
    expect(view.left).toBe(0);
    expect(view.top).toBeCloseTo((600 - 800 * view.scale) / 2);
    expect(isZoomed(view, desktop, stage)).toBe(false);
  });

  it("zooms in on the place that was tapped and back out again", () => {
    const whole = fitView(desktop, stage);
    const at = { x: 200, y: 300 };
    const close = toggleZoom(whole, desktop, stage, at);
    expect(isZoomed(close, desktop, stage)).toBe(true);
    expect(under(close, at.x, at.y)).toEqual(under(whole, at.x, at.y));
    expect(toggleZoom(close, desktop, stage, at)).toEqual(whole);
  });

  it("zooms in to the size the page was made for, so its small print can be read", () => {
    const wide = { width: 1440, height: 900 };
    const whole = fitView(wide, stage);
    expect(wide.width * whole.scale).toBeLessThanOrEqual(stage.width);
    expect(wide.height * whole.scale).toBeLessThanOrEqual(stage.height);
    expect(toggleZoom(whole, wide, stage, { x: 200, y: 300 }).scale).toBeGreaterThanOrEqual(1);
  });

  it("never pans past an edge or zooms past its limits", () => {
    const close = toggleZoom(fitView(desktop, stage), desktop, stage, { x: 0, y: 300 });
    expect(panBy(close, desktop, stage, 5_000, 0).left).toBe(0);
    expect(panBy(close, desktop, stage, -5_000, 0).left).toBeCloseTo(390 - 1280 * close.scale);
    expect(zoomTo(close, desktop, stage, { x: 0, y: 0 }, 50).scale).toBe(1.5);
    expect(zoomTo(close, desktop, stage, { x: 0, y: 0 }, 0)).toEqual(fitView(desktop, stage));
  });

  it("keeps the middle in place when the keyboard opens", () => {
    const close = zoomTo(fitView(desktop, stage), desktop, stage, { x: 195, y: 300 }, 1.5);
    const shorter = { width: 390, height: 300 };
    const after = resizeStage(close, desktop, stage, shorter);
    expect(under(after, 195, 150)).toEqual(under(close, 195, 300));
    expect(resizeStage(fitView(desktop, stage), desktop, stage, shorter)).toEqual(
      fitView(desktop, shorter),
    );
  });
});
