import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { CompactComposerControlsMenu } from "./CompactComposerControlsMenu";

describe("CompactComposerControlsMenu", () => {
  it("shows a compact visible effort indicator when traits collapse into the menu", () => {
    const html = renderToStaticMarkup(
      <CompactComposerControlsMenu
        interactionMode="default"
        runtimeMode="full-access"
        runtimeModeOptions={[{ mode: "full-access", label: "Full access" }]}
        showInteractionModeToggle={false}
        traitsMenuContent={<div>Effort options</div>}
        effortLabel="High"
        onToggleInteractionMode={() => undefined}
        onRuntimeModeChange={() => undefined}
      />,
    );

    expect(html).toContain(`data-compact-effort-indicator="true"`);
    expect(html).toContain(">High<");
    expect(html).toContain("More composer controls (Effort: High)");
  });

  it("omits the effort indicator when traits remain visible inline", () => {
    const html = renderToStaticMarkup(
      <CompactComposerControlsMenu
        interactionMode="default"
        runtimeMode="full-access"
        runtimeModeOptions={[{ mode: "full-access", label: "Full access" }]}
        showInteractionModeToggle={true}
        effortLabel="High"
        onToggleInteractionMode={() => undefined}
        onRuntimeModeChange={() => undefined}
      />,
    );

    expect(html).not.toContain("data-compact-effort-indicator");
    expect(html).not.toContain(">High<");
  });
});
