import { act } from "react";
import { create, type ReactTestRenderer, type TestRendererOptions } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { BrowserSurfaceSlot, requestBrowserSurfaceRelayout } from "./BrowserSurfaceSlot";
import { useBrowserSurfaceStore } from "./browserSurfaceStore";

let renderer: ReactTestRenderer | undefined;
const panelRect = { x: 0, y: 0, width: 900, height: 600 };
const floatingRect = { x: 600, y: 400, width: 300, height: 200 };

beforeEach(() => {
  useBrowserSurfaceStore.setState({ activityByTabId: {}, byTabId: {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});

afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
});

const nodeOptions: TestRendererOptions = {
  createNodeMock: (element) => ({
    getBoundingClientRect: () =>
      (element.props as { className?: string }).className === "fixed" ? floatingRect : panelRect,
    closest: () => null,
  }),
};

describe("browser surface handoff", () => {
  it("settles layout subscribers instead of recursively reclaiming the browser", async () => {
    function Views() {
      const rect = useBrowserSurfaceStore((state) => state.byTabId.shared?.rect);
      const layoutVersion = `${rect?.x}:${rect?.width}`;
      return (
        <>
          <BrowserSurfaceSlot
            tabId="shared"
            visible
            className="relative"
            layoutVersion={layoutVersion}
          />
          <BrowserSurfaceSlot
            tabId="shared"
            visible
            fitSourceContent
            className="fixed"
            layoutVersion={layoutVersion}
          />
        </>
      );
    }
    await act(() => {
      renderer = create(<Views />, nodeOptions);
    });
    expect(useBrowserSurfaceStore.getState().byTabId.shared).toMatchObject({
      rect: floatingRect,
      visible: true,
      fitSourceContent: true,
    });
  });

  it("keeps the floating owner during repeated layout notifications", async () => {
    await act(() => {
      renderer = create(
        <>
          <BrowserSurfaceSlot tabId="shared" visible className="relative" />
          <BrowserSurfaceSlot tabId="shared" visible fitSourceContent className="fixed" />
        </>,
        nodeOptions,
      );
    });
    const owner = useBrowserSurfaceStore.getState().byTabId.shared?.owner;
    const notify = vi.fn();
    const unsubscribe = useBrowserSurfaceStore.subscribe(notify);
    try {
      await act(() => {
        requestBrowserSurfaceRelayout();
        requestBrowserSurfaceRelayout();
      });
      expect(notify).not.toHaveBeenCalled();
      expect(useBrowserSurfaceStore.getState().byTabId.shared).toMatchObject({
        owner,
        rect: floatingRect,
        fitSourceContent: true,
        visible: true,
      });
    } finally {
      unsubscribe();
    }
  });

  it("does not let a hidden panel displace the floating browser", async () => {
    await act(() => {
      renderer = create(
        <>
          <BrowserSurfaceSlot tabId="shared" visible fitSourceContent className="fixed" />
          <BrowserSurfaceSlot tabId="shared" visible={false} className="relative" />
        </>,
        nodeOptions,
      );
    });
    expect(useBrowserSurfaceStore.getState().byTabId.shared).toMatchObject({
      rect: floatingRect,
      visible: true,
      fitSourceContent: true,
    });
  });

  it("returns the browser to the panel after the floating view closes", async () => {
    const views = (floating: boolean) => (
      <>
        <BrowserSurfaceSlot tabId="shared" visible className="relative" />
        {floating && (
          <BrowserSurfaceSlot tabId="shared" visible fitSourceContent className="fixed" />
        )}
      </>
    );
    await act(() => {
      renderer = create(views(true), nodeOptions);
    });
    await act(() => {
      renderer?.update(views(false));
    });
    await act(() => {
      requestBrowserSurfaceRelayout();
    });
    expect(useBrowserSurfaceStore.getState().byTabId.shared).toMatchObject({
      rect: panelRect,
      visible: true,
      fitSourceContent: false,
    });
  });
});
