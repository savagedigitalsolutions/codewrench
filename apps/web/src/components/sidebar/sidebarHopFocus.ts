/**
 * Arrow-key hopping through sidebar sessions opens each one while focus stays on the sidebar
 * row. The row is marked until it loses focus, so the conversation (composer autofocus) and the
 * split-pane focus request leave keyboard focus where the user is moving.
 */
export function markSidebarHopFocus(row: HTMLElement): void {
  row.dataset.hopFocus = "";
  row.addEventListener("blur", () => delete row.dataset.hopFocus, { once: true });
}

export function isSidebarHopFocus(element: Element | null): boolean {
  return element instanceof HTMLElement && element.dataset.hopFocus !== undefined;
}
