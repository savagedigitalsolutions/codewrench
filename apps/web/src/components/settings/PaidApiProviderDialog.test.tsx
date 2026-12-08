import { EnvironmentId } from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { visitElements } from "../../test/reactElementTree";
import { reactHookHarness as hooks } from "../../test/reactHookHarness";

const settingsHooks = vi.hoisted(() => ({ mutate: vi.fn(), useMutation: vi.fn() }));
const SECRET = "sk-or-test-secret-value";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { reactHookHarness } = await import("../../test/reactHookHarness");
  return { ...actual, useMemo: reactHookHarness.useMemo, useState: reactHookHarness.useState };
});
vi.mock("react/compiler-runtime", async () => {
  const { reactHookHarness } = await import("../../test/reactHookHarness");
  return { c: reactHookHarness.useMemoCache };
});
vi.mock("@t3tools/client-runtime/state/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/runtime")>()),
  squashAtomCommandFailure: () => new Error("The settings update failed."),
}));
vi.mock("../../hooks/useSettings", () => ({
  usePersistEnvironmentProviderInstanceMutation: settingsHooks.useMutation,
}));

import { PaidApiProviderDialog, PaidApiProviderFields } from "./PaidApiProviderDialog";
import { initialPaidApiDraft } from "./PaidApiProvider.logic";

const environmentId = EnvironmentId.make("local");

function render(onOpenChange = vi.fn()) {
  hooks.beginRender();
  return PaidApiProviderDialog({
    open: true,
    environmentId,
    existingIds: new Set(["codex", "claudeAgent"]),
    onOpenChange,
    onBack: vi.fn(),
  });
}

function fields(tree: ReturnType<typeof render>) {
  const found = visitElements(
    tree,
    (element) => typeof element.type === "function" && element.type === PaidApiProviderFields,
  );
  expect(found).not.toBeNull();
  return found!.props as {
    draft: ReturnType<typeof initialPaidApiDraft>;
    errors: Record<string, string>;
    onChange: (update: Record<string, string>) => void;
    onServiceChange: (service: string) => void;
  };
}

function findButton(tree: ReturnType<typeof render>, text: string) {
  const found = visitElements(tree, (element) => element.props.children === text);
  expect(found).not.toBeNull();
  return found!;
}

describe("PaidApiProviderDialog", () => {
  beforeEach(() => {
    hooks.reset();
    settingsHooks.mutate.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
    settingsHooks.useMutation.mockReset().mockReturnValue(settingsHooks.mutate);
  });

  it("starts on OpenRouter and switches the preset to CheaperInference", () => {
    expect(fields(render()).draft).toMatchObject({ baseUrl: "https://openrouter.ai/api" });
    fields(render()).onServiceChange("cheaperinference");
    expect(fields(render()).draft).toMatchObject({
      baseUrl: "https://api.cheaperinference.com",
      modelsText: "deepseek-v4.1-flash",
    });
  });

  it("shows field errors only after a failed submit and does not save", async () => {
    expect(fields(render()).errors).toEqual({});
    (findButton(render(), "Add API").props.onClick as () => void)();
    await Promise.resolve();
    expect(fields(render()).errors.apiKey).toBeDefined();
    expect(settingsHooks.mutate).not.toHaveBeenCalled();
  });

  it("Other needs a valid address and a model before it saves", async () => {
    fields(render()).onServiceChange("other");
    fields(render()).onChange({ displayName: "Gateway", apiKey: SECRET, baseUrl: "http://x.com" });
    (findButton(render(), "Add API").props.onClick as () => void)();
    await Promise.resolve();
    expect(Object.keys(fields(render()).errors).sort()).toEqual(["baseUrl", "models"]);
    expect(settingsHooks.mutate).not.toHaveBeenCalled();
  });

  it("saves a claudeAgent instance with the sensitive token, then forgets the key", async () => {
    const onOpenChange = vi.fn();
    fields(render(onOpenChange)).onChange({ apiKey: SECRET });
    (findButton(render(onOpenChange), "Add API").props.onClick as () => void)();
    await Promise.resolve();
    await Promise.resolve();
    expect(settingsHooks.mutate).toHaveBeenCalledWith({
      operation: "create",
      instanceId: "claudeAgent_openrouter",
      instance: {
        driver: "claudeAgent",
        enabled: true,
        displayName: "OpenRouter",
        environment: [
          { name: "ANTHROPIC_BASE_URL", value: "https://openrouter.ai/api", sensitive: false },
          { name: "ANTHROPIC_AUTH_TOKEN", value: SECRET, sensitive: true },
        ],
        config: { customModels: ["deepseek/deepseek-v4.1-flash-1017"] },
      },
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(JSON.stringify(fields(render()).draft)).not.toContain(SECRET);
  });
});

describe("PaidApiProviderFields markup", () => {
  const noop = () => undefined;

  it("labels every field, masks the key and puts errors next to fields", () => {
    const html = renderToStaticMarkup(
      <PaidApiProviderFields
        draft={{ ...initialPaidApiDraft("other"), apiKey: SECRET }}
        errors={{ baseUrl: "Enter the endpoint address.", models: "Add at least one model." }}
        onChange={noop}
        onServiceChange={noop}
      />,
    );
    expect(html).toContain('for="paid-api-key"');
    expect(html).toContain('type="password"');
    expect(html).toContain('role="alert"');
    expect(html).toContain("Enter the endpoint address.");
    expect(html).toContain("billed by it and goes to that company");
  });
});
