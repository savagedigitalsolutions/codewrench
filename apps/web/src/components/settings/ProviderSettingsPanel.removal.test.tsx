import {
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceMutation,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

vi.hoisted(async () => {
  const { JSDOM } = await import("jsdom");
  const { window } = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "http://localhost",
    pretendToBeVisual: true,
  });
  window.Element.prototype.getAnimations = () => [];
  for (const key of [
    "window",
    "document",
    "navigator",
    "HTMLElement",
    "Element",
    "Node",
    "MouseEvent",
    "KeyboardEvent",
    "Event",
    "HTMLInputElement",
    "MutationObserver",
    "getComputedStyle",
    "requestAnimationFrame",
    "cancelAnimationFrame",
  ] as const) {
    vi.stubGlobal(key, key === "window" ? window : window[key]);
  }
});

const state = vi.hoisted(() => ({
  settings: null as UnifiedSettings | null,
  remove: vi.fn(),
  toast: vi.fn(),
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => [] }));
vi.mock("../../hooks/useSettings", () => ({
  useEnvironmentSettings: () => state.settings,
  usePrimarySettingsAvailable: () => true,
  useUpdateEnvironmentSettings: () => vi.fn(),
  useUpdateClientSettings: () => vi.fn(),
  usePersistEnvironmentProviderInstanceMutation: () => state.remove,
}));
vi.mock("../../state/server", () => ({
  EMPTY_SERVER_PROVIDERS: [],
  serverEnvironment: { providersValueAtom: () => null },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../state/entities", () => ({ useProjects: () => [] }));
vi.mock("./UsageProviderSettings", () => ({ UsageProviderSettings: () => null }));
vi.mock("./AddProviderInstanceDialog", () => ({ AddProviderInstanceDialog: () => null }));
vi.mock("../ProviderUpdatesAction", () => ({ ProviderUpdatesAction: () => null }));
vi.mock("./CodexSetupSection", () => ({
  CodexSetupSection: () => null,
  CodexManagedRuntimeFields: () => null,
}));
vi.mock("./ProviderAuthenticationSection", () => ({ ProviderAuthenticationSection: () => null }));
vi.mock("./ProviderModelsSection", () => ({ ProviderModelsSection: () => null }));
vi.mock("./ProviderAccentColorPicker", () => ({ ProviderAccentColorPicker: () => null }));
vi.mock("../ui/toast", () => ({ toastManager: { add: state.toast }, stackedThreadToast: vi.fn() }));
vi.mock("./settingsLayout", async (original) => ({
  ...(await original<typeof import("./settingsLayout")>()),
  useSettingsSearchTargetId: () => null,
  useRelativeTimeTick: () => {},
  SettingsSection: ({
    children,
    headerAction,
    title,
  }: {
    children?: ReactNode;
    headerAction?: ReactNode;
    title?: ReactNode;
  }) => (
    <section>
      {title}
      {headerAction}
      {children}
    </section>
  ),
}));
import { EnvironmentProviderSettings } from "./ProviderSettingsPanel";

const customId = ProviderInstanceId.make("custom_work");
const otherId = ProviderInstanceId.make("custom_personal");
let root: Root;
let container: HTMLDivElement;
const environmentId = EnvironmentId.make("test-remote");
const render = async () => {
  await act(async () =>
    root.render(
      <EnvironmentProviderSettings environmentId={environmentId} environmentLabel="Test remote" />,
    ),
  );
};
function button(label: string, scope: ParentNode = document): HTMLButtonElement {
  const match = [...scope.querySelectorAll("button")].find(
    (node) => node.getAttribute("aria-label") === label || node.textContent?.trim() === label,
  );
  if (!match) throw new Error(`Missing button: ${label}`);
  return match;
}
async function click(label: string, scope: ParentNode = document) {
  await act(async () => button(label, scope).click());
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  state.settings = {
    ...DEFAULT_UNIFIED_SETTINGS,
    providerInstances: {
      [customId]: { driver: ProviderDriverKind.make("custom"), displayName: "Work" },
      [otherId]: {
        driver: ProviderDriverKind.make("custom"),
        displayName: "Personal",
        environment: [{ name: "API_KEY", value: "keep-me", sensitive: true }],
      },
    },
  };
  state.remove.mockReset().mockImplementation(async (mutation: ProviderInstanceMutation) => {
    const providerInstances = { ...state.settings!.providerInstances };
    if (mutation.operation === "upsert") {
      providerInstances[mutation.instanceId] = mutation.instance;
    } else if (mutation.instanceId === "codex") {
      providerInstances[mutation.instanceId] = {
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        removed: true,
      };
    } else {
      delete providerInstances[mutation.instanceId];
    }
    state.settings = { ...state.settings!, providerInstances };
    return { _tag: "Success", value: state.settings };
  });
  state.toast.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});
it.each(["list", "details"])(
  "confirms removal from %s, preserves other providers, and stays removed after reload",
  async (entry) => {
    await render();
    if (entry === "details") await click("Select Work");
    const removers = [
      ...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Remove provider Work"]'),
    ];
    expect(removers.length).toBe(entry === "details" ? 2 : 1);
    await act(async () => removers.at(-1)!.click());
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("Remove Work?");
    expect(state.remove).not.toHaveBeenCalled();
    await click("Cancel", document.querySelector('[role="alertdialog"]')!);
    expect(state.remove).not.toHaveBeenCalled();
    await act(async () => removers.at(-1)!.click());
    await click("Remove provider", document.querySelector('[role="alertdialog"]')!);
    await render();
    expect(state.remove).toHaveBeenCalledExactlyOnceWith({
      operation: "remove",
      instanceId: customId,
    });
    expect(container.querySelector('[aria-label="Select Work"]')).toBeNull();
    expect(container.querySelector('[aria-label="Select Personal"]')).not.toBeNull();
    expect(state.settings!.providerInstances[otherId]?.environment?.[0]?.value).toBe("keep-me");
    await act(async () => root.unmount());
    root = createRoot(container);
    await render();
    expect(container.querySelector('[aria-label="Select Work"]')).toBeNull();
  },
);

it("keeps a failed removal available for retry", async () => {
  state.remove.mockRejectedValueOnce(new Error("Connection lost"));
  await render();
  await click("Remove provider Work");
  await click("Remove provider", document.querySelector('[role="alertdialog"]')!);
  expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
  expect(container.querySelector('[aria-label="Select Work"]')).not.toBeNull();
  expect(state.toast).toHaveBeenCalledWith(
    expect.objectContaining({ type: "error", description: "Connection lost" }),
  );
  expect(button("Remove provider", document.querySelector('[role="alertdialog"]')!).disabled).toBe(
    false,
  );
  await click("Remove provider", document.querySelector('[role="alertdialog"]')!);
  await render();
  expect(container.querySelector('[aria-label="Select Work"]')).toBeNull();
});

it("removes a synthesized built-in and restores it explicitly from settings", async () => {
  await render();
  await click("Remove provider Codex");
  await click("Remove provider", document.querySelector('[role="alertdialog"]')!);
  await render();
  expect(container.querySelector('[aria-label="Select Codex"]')).toBeNull();
  await act(async () => root.unmount());
  root = createRoot(container);
  await render();
  expect(container.querySelector('[aria-label="Select Codex"]')).toBeNull();
  await click("Restore Codex");
  await render();
  expect(container.querySelector('[aria-label="Select Codex"]')).not.toBeNull();
  expect(state.settings!.providerInstances[ProviderInstanceId.make("codex")]?.removed).toBe(false);
});
