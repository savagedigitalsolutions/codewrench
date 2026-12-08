import { act, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  View: "div",
  Text: "span",
  Pressable: (props: {
    children: ReactNode;
    onPress: () => void;
    accessibilityLabel: string;
    accessibilityState: { expanded: boolean };
  }) => (
    <button
      aria-label={props.accessibilityLabel}
      aria-expanded={props.accessibilityState.expanded}
      onClick={props.onPress}
    >
      {props.children}
    </button>
  ),
}));

import { AgentCoordinationDetails } from "./AgentCoordinationDetails";

describe("AgentCoordinationDetails", () => {
  it("keeps details collapsed on remount and reveals the full content on demand", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let renderer: ReactTestRenderer | undefined;
    try {
      for (let reload = 0; reload < 2; reload++) {
        const content = (
          <AgentCoordinationDetails key={reload}>
            Internal update with attachment and sender
          </AgentCoordinationDetails>
        );
        await act(() => {
          if (renderer) renderer.update(content);
          else renderer = create(content);
        });
        const toggle = () => renderer!.root.findByType("button");
        const text = () => JSON.stringify(renderer!.toJSON());
        expect(text()).not.toContain("Internal update");
        expect(toggle().props["aria-expanded"]).toBe(false);
        await act(() => toggle().props.onClick());
        expect(text()).toContain("Internal update with attachment and sender");
        expect(toggle().props["aria-expanded"]).toBe(true);
        await act(() => toggle().props.onClick());
        expect(text()).not.toContain("Internal update");
      }
    } finally {
      await act(() => renderer?.unmount());
      vi.unstubAllGlobals();
    }
  });
});
