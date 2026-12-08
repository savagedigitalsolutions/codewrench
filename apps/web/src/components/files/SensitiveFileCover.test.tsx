import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { SensitiveFileCover } from "./SensitiveFileCover";

describe("SensitiveFileCover", () => {
  let renderer: ReactTestRenderer;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  });

  afterEach(() => {
    act(() => renderer.unmount());
    vi.unstubAllGlobals();
  });

  it("puts none of the file's text on the page until Show", () => {
    const onShow = vi.fn();
    act(() => {
      renderer = create(
        <SensitiveFileCover
          contents={"OPENAI_API_KEY=sk-live-123\nDB=postgres://u:p@h"}
          onShow={onShow}
        />,
      );
    });

    const rendered = JSON.stringify(renderer.toJSON());
    expect(rendered).not.toContain("sk-live-123");
    expect(rendered).not.toContain("OPENAI_API_KEY");
    expect(rendered).not.toContain("postgres://");

    const show = renderer.root.find(
      (node) => node.type === "button" && JSON.stringify(node.props.children) === '"Show"',
    );
    act(() => show.props.onClick());
    expect(onShow).toHaveBeenCalledOnce();
  });
});
