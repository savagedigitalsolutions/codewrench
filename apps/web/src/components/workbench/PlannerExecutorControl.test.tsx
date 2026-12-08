import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import {
  DEFAULT_PLANNER_EXECUTOR_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type PlannerExecutorSettings,
  type ServerProvider,
} from "@t3tools/contracts";

import { PlannerExecutorControl } from "./PlannerExecutorControl";

const { updateSettings } = vi.hoisted(() => ({
  updateSettings: vi.fn(),
}));

let currentSettings: PlannerExecutorSettings = DEFAULT_PLANNER_EXECUTOR_SETTINGS;

const mockProviders: ReadonlyArray<ServerProvider> = [
  {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    models: [
      { slug: "claude-opus-4-6", name: "Claude Opus 4.6", isCustom: false },
      { slug: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", isCustom: false },
    ],
  } as unknown as ServerProvider,
  {
    instanceId: ProviderInstanceId.make("antigravity"),
    driver: ProviderDriverKind.make("antigravity"),
    displayName: "Antigravity",
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    models: [
      { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false },
      { slug: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", isCustom: false },
    ],
  } as unknown as ServerProvider,
];

vi.mock("../../state/server", () => ({
  serverEnvironment: {
    updateSettings: "updateSettings",
    providersValueAtom: () => "providers",
  },
}));
vi.mock("../../hooks/useSettings", () => ({
  useEnvironmentSettings: (
    _env: EnvironmentId,
    selector?: (settings: { plannerExecutor: PlannerExecutorSettings }) => unknown,
  ) =>
    selector
      ? selector({ plannerExecutor: currentSettings })
      : { plannerExecutor: currentSettings },
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => mockProviders,
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => updateSettings,
}));

const env = EnvironmentId.make("env:test");
let renderer: ReactTestRenderer;

beforeEach(() => {
  currentSettings = DEFAULT_PLANNER_EXECUTOR_SETTINGS;
  updateSettings.mockReset();
  updateSettings.mockResolvedValue(undefined);
});

afterEach(() => {
  renderer?.unmount();
});

it("enables Planner–Executor with a default Executor candidate and updates cross-provider selections", async () => {
  act(() => {
    renderer = create(<PlannerExecutorControl environmentId={env} />);
  });

  const checkbox = renderer.root.findByProps({ type: "checkbox" });
  await act(async () => {
    checkbox.props.onChange({ target: { checked: true } });
  });
  expect(updateSettings).toHaveBeenCalledWith({
    environmentId: env,
    input: {
      patch: {
        plannerExecutor: {
          enabled: true,
          planner: null,
          executor: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus-4-6",
          },
          maxRoundsPerTurn: DEFAULT_PLANNER_EXECUTOR_SETTINGS.maxRoundsPerTurn,
        },
      },
    },
  });

  // Update cross-provider Executor to Antigravity Gemini 4 Hydrogen
  currentSettings = {
    enabled: true,
    planner: null,
    executor: {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus-4-6",
    },
    maxRoundsPerTurn: 8,
  };
  act(() => {
    renderer.update(<PlannerExecutorControl environmentId={env} />);
  });

  const executorSelect = renderer.root.findByProps({ "aria-label": "Executor model" });
  await act(async () => {
    executorSelect.props.onChange({ target: { value: "antigravity::gemini-4-hydrogen" } });
  });
  expect(updateSettings).toHaveBeenLastCalledWith({
    environmentId: env,
    input: {
      patch: {
        plannerExecutor: {
          enabled: true,
          planner: null,
          executor: {
            instanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-hydrogen",
          },
          maxRoundsPerTurn: 8,
        },
      },
    },
  });

  // Pin Planner model to Claude Opus 4.6
  const plannerSelect = renderer.root.findByProps({ "aria-label": "Planner model" });
  await act(async () => {
    plannerSelect.props.onChange({ target: { value: "claudeAgent::claude-opus-4-6" } });
  });
  expect(updateSettings).toHaveBeenLastCalledWith({
    environmentId: env,
    input: {
      patch: {
        plannerExecutor: {
          enabled: true,
          planner: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus-4-6",
          },
          executor: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus-4-6",
          },
          maxRoundsPerTurn: 8,
        },
      },
    },
  });
});

it("displays the active pairing and clamps max rounds per turn", async () => {
  currentSettings = {
    enabled: true,
    planner: {
      instanceId: ProviderInstanceId.make("antigravity"),
      model: "gemini-4-neon",
    },
    executor: {
      instanceId: ProviderInstanceId.make("antigravity"),
      model: "gemini-4-hydrogen",
    },
    maxRoundsPerTurn: 8,
  };
  act(() => {
    renderer = create(<PlannerExecutorControl environmentId={env} />);
  });

  const strongs = renderer.root.findAllByType("strong");
  const texts = strongs.map((node) => node.children.join(""));
  expect(texts.some((t) => t.includes("gemini-4-neon") && t.includes("gemini-4-hydrogen"))).toBe(
    true,
  );

  const roundsInput = renderer.root.findByProps({ "aria-label": "Max Executor rounds per turn" });
  await act(async () => {
    roundsInput.props.onChange({ target: { value: "99" } });
  });
  expect(updateSettings).toHaveBeenCalledWith({
    environmentId: env,
    input: {
      patch: {
        plannerExecutor: {
          ...currentSettings,
          maxRoundsPerTurn: 20,
        },
      },
    },
  });
});
