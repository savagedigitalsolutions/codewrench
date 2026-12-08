import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { useEffect, useState, type ComponentProps, type PropsWithChildren } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { ProviderModelsSection } from "./ProviderModelsSection";

vi.mock("../ui/tooltip", () => ({
  Tooltip: ({ children }: PropsWithChildren) => children,
  TooltipTrigger: ({ children }: PropsWithChildren) => children,
  TooltipPopup: () => null,
}));
vi.mock("../ui/button", () => ({
  Button: (props: ComponentProps<"button">) => <button {...props} />,
}));
let renderer: ReactTestRenderer;
afterEach(() => act(() => renderer?.unmount()));
function setup() {
  let saved: Pick<
    ComponentProps<typeof ProviderModelsSection>,
    "customModels" | "hiddenModels" | "favoriteModels" | "modelOrder"
  >;
  function Harness() {
    const [customModels, setCustomModels] = useState([
      { slug: "custom", name: "Custom", capabilities: null },
      { slug: "keep", name: "Keep", capabilities: null },
    ] as ComponentProps<typeof ProviderModelsSection>["customModels"]);
    const [hiddenModels, setHiddenModels] = useState<ReadonlyArray<string>>([]);
    const [favoriteModels, setFavoriteModels] = useState<ReadonlyArray<string>>(["custom", "keep"]);
    const [modelOrder, setModelOrder] = useState<ReadonlyArray<string>>([
      "custom",
      "keep",
      "built-in",
    ]);
    useEffect(() => {
      saved = { customModels, hiddenModels, favoriteModels, modelOrder };
    }, [customModels, hiddenModels, favoriteModels, modelOrder]);
    const models: ServerProviderModel[] = [
      { slug: "built-in", name: "Built in", isCustom: false, capabilities: null },
      ...customModels.map((entry) => ({ ...entry, isCustom: true })),
    ];
    return (
      <ProviderModelsSection
        instanceId={ProviderInstanceId.make("codex")}
        driverKind={ProviderDriverKind.make("codex")}
        models={models}
        customModels={customModels}
        hiddenModels={hiddenModels}
        favoriteModels={favoriteModels}
        modelOrder={modelOrder}
        onChange={setCustomModels}
        onHiddenModelsChange={setHiddenModels}
        onFavoriteModelsChange={setFavoriteModels}
        onModelOrderChange={setModelOrder}
      />
    );
  }
  act(() => {
    renderer = create(<Harness />);
  });
  return {
    saved: () => saved!,
    click: (label: string) =>
      act(() => {
        renderer.root
          .findAllByType("button")
          .find((button) => button.props["aria-label"] === label)!
          .props.onClick();
      }),
  };
}
describe("model removal", () => {
  it("removes a configured model and its favorites/order without removing other models", () => {
    const ui = setup();
    ui.click("Remove custom model custom");
    expect(ui.saved().customModels.map((entry) => entry.slug)).toEqual(["keep"]);
    expect(ui.saved().favoriteModels).toEqual(["keep"]);
    expect(ui.saved().modelOrder).toEqual(["keep", "built-in"]);
    expect(ui.saved().hiddenModels).toEqual([]);
    expect(renderer.root.findAllByProps({ "data-model-slug": "custom" })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ "data-model-slug": "built-in" })).toHaveLength(1);
  });
  it("hides and restores discovered models without changing saved custom models", () => {
    const ui = setup();
    const before = ui.saved().customModels;
    ui.click("Hide Built in in the model picker");
    expect(ui.saved().hiddenModels).toEqual(["built-in"]);
    expect(ui.saved().customModels).toBe(before);
    expect(renderer.root.findAllByProps({ "data-model-slug": "built-in" })).toHaveLength(1);
    ui.click("Show Built in in the model picker");
    expect(ui.saved().hiddenModels).toEqual([]);
    expect(ui.saved().customModels).toBe(before);
  });
});
