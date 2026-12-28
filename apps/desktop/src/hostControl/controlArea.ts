const BANNER_WIDTH = 520;
const BANNER_HEIGHT = 56;
export const BORDER = 4;

export function bannerBounds(area: Electron.Rectangle): Electron.Rectangle {
  const maxWidth = Math.max(1, area.width - BORDER * 2 - 8);
  const width = Math.min(BANNER_WIDTH, maxWidth);
  return {
    x: Math.round(area.x + (area.width - width) / 2),
    y: area.y + BORDER + 2,
    width,
    height: BANNER_HEIGHT,
  };
}

// Auto-hidden menu bars can leave the Mac camera housing inside the reported work area.
export function controlArea(display: Pick<Electron.Display, "bounds" | "workArea">, mac: boolean) {
  const { bounds, workArea } = display;
  const y = mac ? Math.max(bounds.y + 38, workArea.y) : workArea.y;
  return { ...workArea, y, height: workArea.height - (y - workArea.y) };
}
