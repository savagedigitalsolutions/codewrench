import { ThreadId } from "@t3tools/contracts";
import TestRenderer, { act } from "react-test-renderer";
import { describe, expect, it, vi } from "vite-plus/test";
import { SwarmBoardPanelView } from "./SwarmBoardPanel";

describe("SwarmBoardPanelView", () => {
  it("renders Board, Members, and Graph tabs and handles Verifier CTA", () => {
    const onOpenThread = vi.fn();
    const onSpawnVerifier = vi.fn();
    const rootId = ThreadId.make("swarm-root");
    const workerId = ThreadId.make("swarm-worker");
    const verifierId = ThreadId.make("swarm-verifier");

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(
        <SwarmBoardPanelView
          onOpenThread={onOpenThread}
          onSpawnVerifier={onSpawnVerifier}
          nodes={[
            {
              id: rootId,
              threadId: rootId,
              parentId: null,
              title: "Lead Orchestrator",
              status: "running",
              isRoot: true,
            },
            {
              id: workerId,
              threadId: workerId,
              parentId: rootId,
              title: "[Implementer] Add billing endpoint",
              status: "running",
            },
            {
              id: verifierId,
              threadId: verifierId,
              parentId: workerId,
              title: "[Verifier] Audit billing endpoint",
              status: "waiting",
            },
          ]}
        />,
      );
    });

    expect(renderer.root.findByProps({ "data-testid": "swarm-board-columns" })).toBeDefined();

    // Switch to Members tab
    act(() => {
      renderer.root.findByProps({ "aria-label": "Swarm Members tab" }).props.onClick();
    });
    expect(renderer.root.findByProps({ "data-testid": "swarm-members-list" })).toBeDefined();

    // Switch to Graph tab
    act(() => {
      renderer.root.findByProps({ "aria-label": "Swarm Graph tab" }).props.onClick();
    });
    expect(renderer.root.findByProps({ "data-testid": "swarm-execution-graph" })).toBeDefined();

    // Spawn Verifier CTA
    act(() => {
      renderer.root.findByProps({ "aria-label": "Spawn Verifier agent" }).props.onClick();
    });
    expect(onSpawnVerifier).toHaveBeenCalledTimes(1);

    act(() => {
      renderer.unmount();
    });
  });
});
