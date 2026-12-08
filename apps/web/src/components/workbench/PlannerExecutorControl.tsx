import { useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_PLANNER_EXECUTOR_SETTINGS,
  MAX_PLANNER_EXECUTOR_ROUNDS,
  MIN_PLANNER_EXECUTOR_ROUNDS,
  ProviderInstanceId,
  type EnvironmentId,
  type ModelSelection,
  type PlannerExecutorSettings,
  type ServerProvider,
} from "@t3tools/contracts";
import { useMemo, useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

const ACTIVE_THREAD_PLANNER_VALUE = "__active__";
const UNSET_EXECUTOR_VALUE = "__unset__";

function encodeModelSelection(selection: ModelSelection | null | undefined): string {
  if (selection == null) return "";
  return `${selection.instanceId}::${selection.model}`;
}

function decodeModelSelection(raw: string): ModelSelection | null {
  const separator = raw.indexOf("::");
  if (separator <= 0 || separator >= raw.length - 2) return null;
  const instanceId = raw.slice(0, separator);
  const model = raw.slice(separator + 2);
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    model,
  };
}

interface ProviderModelOptionGroup {
  readonly instanceId: ProviderInstanceId;
  readonly label: string;
  readonly models: ReadonlyArray<{ readonly slug: string; readonly name: string }>;
}

function buildProviderModelGroups(
  providers: ReadonlyArray<ServerProvider> | null | undefined,
): ReadonlyArray<ProviderModelOptionGroup> {
  if (!providers || providers.length === 0) return [];
  return providers
    .filter((provider) => provider.enabled && provider.models.length > 0)
    .map((provider) => ({
      instanceId: provider.instanceId,
      label: provider.displayName?.trim() || provider.instanceId,
      models: provider.models.map((model) => ({
        slug: model.slug,
        name: model.name || model.slug,
      })),
    }));
}

function defaultExecutorCandidate(
  groups: ReadonlyArray<ProviderModelOptionGroup>,
): ModelSelection | null {
  const firstGroup = groups[0];
  const firstModel = firstGroup?.models[0];
  if (!firstGroup || !firstModel) return null;
  return {
    instanceId: firstGroup.instanceId,
    model: firstModel.slug,
  };
}

export function PlannerExecutorControl({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const raw = useEnvironmentSettings(environmentId, (all) => all.plannerExecutor) as
    | Partial<PlannerExecutorSettings>
    | undefined;
  const current: PlannerExecutorSettings = {
    enabled: raw?.enabled ?? DEFAULT_PLANNER_EXECUTOR_SETTINGS.enabled,
    planner: raw?.planner ?? DEFAULT_PLANNER_EXECUTOR_SETTINGS.planner,
    executor: raw?.executor ?? DEFAULT_PLANNER_EXECUTOR_SETTINGS.executor,
    maxRoundsPerTurn: raw?.maxRoundsPerTurn ?? DEFAULT_PLANNER_EXECUTOR_SETTINGS.maxRoundsPerTurn,
  };
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const groups = useMemo(() => buildProviderModelGroups(providers), [providers]);

  const save = async (next: PlannerExecutorSettings) => {
    setBusy(true);
    setError(null);
    try {
      await updateSettings({ environmentId, input: { patch: { plannerExecutor: next } } });
    } catch {
      setError("Could not save Planner–Executor settings.");
    } finally {
      setBusy(false);
    }
  };

  const handleToggle = (checked: boolean) => {
    const executor = checked
      ? (current.executor ?? defaultExecutorCandidate(groups))
      : current.executor;
    void save({
      ...current,
      enabled: checked,
      executor,
    });
  };

  const handlePlannerChange = (raw: string) => {
    const planner = raw === ACTIVE_THREAD_PLANNER_VALUE ? null : decodeModelSelection(raw);
    void save({
      ...current,
      planner,
    });
  };

  const handleExecutorChange = (raw: string) => {
    const executor = raw === UNSET_EXECUTOR_VALUE ? null : decodeModelSelection(raw);
    void save({
      ...current,
      executor,
      enabled: executor === null ? false : current.enabled,
    });
  };

  const handleMaxRoundsChange = (raw: string) => {
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed)) return;
    const clamped = Math.min(
      MAX_PLANNER_EXECUTOR_ROUNDS,
      Math.max(MIN_PLANNER_EXECUTOR_ROUNDS, parsed),
    );
    void save({
      ...current,
      maxRoundsPerTurn: clamped,
    });
  };

  const plannerValue =
    current.planner === null ? ACTIVE_THREAD_PLANNER_VALUE : encodeModelSelection(current.planner);
  const executorValue =
    current.executor === null ? UNSET_EXECUTOR_VALUE : encodeModelSelection(current.executor);

  const isActive = current.enabled && current.executor !== null;

  return (
    <section data-wb-auto-row="" aria-label="Planner–Executor Orchestrator">
      <label data-wb-routing-check="">
        <input
          type="checkbox"
          checked={current.enabled}
          disabled={busy || (groups.length === 0 && current.executor === null)}
          onChange={(event) => handleToggle(event.target.checked)}
        />
        <strong>Planner–Executor Orchestrator</strong>
      </label>
      <small>
        Mid-turn bidirectional handoff: the Planner reasons and calls a warm persistent Executor
        session (any provider/model) in the same workspace, with automatic NEEDS_REPLAN handback.
      </small>

      {isActive && current.executor && (
        <p data-wb-route-last="">
          <span>Pairing</span>
          <strong>
            {current.planner ? current.planner.model : "Active thread model"} →{" "}
            {current.executor.model}
          </strong>
        </p>
      )}

      <div>
        <label>
          <span>Planner model</span>
          <select
            aria-label="Planner model"
            value={plannerValue}
            disabled={busy}
            onChange={(event) => handlePlannerChange(event.target.value)}
          >
            <option value={ACTIVE_THREAD_PLANNER_VALUE}>Active thread model</option>
            {groups.map((group) => (
              <optgroup key={`planner:${group.instanceId}`} label={group.label}>
                {group.models.map((model) => {
                  const val = `${group.instanceId}::${model.slug}`;
                  return (
                    <option key={`planner:${val}`} value={val}>
                      {model.name}
                    </option>
                  );
                })}
              </optgroup>
            ))}
          </select>
        </label>

        <label>
          <span>Executor model</span>
          <select
            aria-label="Executor model"
            value={executorValue}
            disabled={busy}
            onChange={(event) => handleExecutorChange(event.target.value)}
          >
            <option value={UNSET_EXECUTOR_VALUE}>Select executor model…</option>
            {groups.map((group) => (
              <optgroup key={`executor:${group.instanceId}`} label={group.label}>
                {group.models.map((model) => {
                  const val = `${group.instanceId}::${model.slug}`;
                  return (
                    <option key={`executor:${val}`} value={val}>
                      {model.name}
                    </option>
                  );
                })}
              </optgroup>
            ))}
          </select>
        </label>

        <label>
          <span>Max Executor rounds / turn</span>
          <input
            type="number"
            aria-label="Max Executor rounds per turn"
            min={MIN_PLANNER_EXECUTOR_ROUNDS}
            max={MAX_PLANNER_EXECUTOR_ROUNDS}
            value={current.maxRoundsPerTurn}
            disabled={busy}
            onChange={(event) => handleMaxRoundsChange(event.target.value)}
          />
        </label>
      </div>

      {error && <p role="alert">{error}</p>}
    </section>
  );
}
