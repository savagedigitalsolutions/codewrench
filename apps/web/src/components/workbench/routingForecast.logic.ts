import type {
  ModelSelection,
  RoutingMode,
  RoutingPrediction,
  ServerProvider,
} from "@t3tools/contracts";
import { EFFORT_OPTION_IDS } from "@t3tools/shared/model";

/** Typing has to pause this long before the forecast asks the server again. */
export const FORECAST_DEBOUNCE_MS = 600;

const EFFORT_OPTION_ID_SET: ReadonlySet<string> = new Set(EFFORT_OPTION_IDS);

/** The effort set on a selection, when it sets one. */
export function selectionEffort(selection: ModelSelection): string | null {
  const value = selection.options?.find((option) => EFFORT_OPTION_ID_SET.has(option.id))?.value;
  return typeof value === "string" ? value : null;
}

/** A model's display name, falling back to its id when the account does not list it. */
export function modelLabel(
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "models">>,
  selection: Pick<ModelSelection, "instanceId" | "model">,
): string {
  const provider = providers.find((item) => item.instanceId === selection.instanceId);
  return provider?.models.find((model) => model.slug === selection.model)?.name ?? selection.model;
}

const withEffort = (name: string, effort: string | null) =>
  effort ? `${name} · ${effort} effort` : name;

/**
 * The quiet line next to the Auto control. With Auto chosen in the model menu it always names the
 * model and account the first message would start on, and why ("Auto: Opus 5.5 on Claude 2
 * (Claude at 84% this week)"). With a model picked by hand it speaks only when Auto is about to
 * change something: a new thread whose first message will run on a different model or effort
 * than the one showing in the picker. An existing thread stays quiet while it keeps its model and
 * account, and speaks only when Auto-Pilot will move the next turn somewhere else. Built-in rules
 * alone are a guess Jev may refine at send time, so they read "likely".
 */
export function forecastLine(input: {
  mode: RoutingMode;
  newThread: boolean;
  predicted: RoutingPrediction | null;
  current: { name: string; effort: string | null; account?: string } | null;
  auto?: boolean;
}): string | null {
  if (input.mode !== "automatic") return null;
  if (!input.newThread) {
    // The header already names this thread's account and model, so only a move is worth a line.
    const staying =
      input.predicted?.modelName === input.current?.name &&
      input.predicted?.accountName === input.current?.account;
    if (input.auto && input.predicted?.accountName && !staying) {
      const where = `${input.predicted.modelName} on ${input.predicted.accountName}`;
      return input.predicted.accountReason
        ? `Auto: ${where} (${input.predicted.accountReason})`
        : `Auto: ${where}`;
    }
    return null;
  }
  if (!input.predicted) return null;
  const { predicted, current } = input;
  if (input.auto && predicted.accountName) {
    const where = `${predicted.modelName} on ${predicted.accountName}`;
    return predicted.accountReason
      ? `Auto: ${where} (${predicted.accountReason})`
      : `Auto: ${where}`;
  }
  const sameEffort = !current?.effort || !predicted.effort || current.effort === predicted.effort;
  if (current && current.name === predicted.modelName && sameEffort) return null;
  const pick = withEffort(predicted.modelName, predicted.effort);
  return predicted.basis === "jev" ? `Auto will pick: ${pick}` : `Auto will likely pick: ${pick}`;
}

/**
 * Auto is chosen when the composer holds the environment's default model and routing is on: the
 * server treats that selection as nobody's pick (`pickedOnPurpose`) and routes it freely.
 */
export function isAutoSelection(input: {
  mode: RoutingMode;
  selection: Pick<ModelSelection, "instanceId" | "model"> | null | undefined;
  defaultSelection: Pick<ModelSelection, "instanceId" | "model"> | null | undefined;
}): boolean {
  const { selection, defaultSelection } = input;
  return (
    input.mode !== "manual" &&
    !!selection &&
    !!defaultSelection &&
    selection.instanceId === defaultSelection.instanceId &&
    selection.model === defaultSelection.model
  );
}

/** Runs `run` once typing has paused for `delayMs`; every `schedule` restarts the wait. */
export function createDebouncedRunner(run: () => void, delayMs = FORECAST_DEBOUNCE_MS) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const cancel = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  return {
    schedule: () => {
      cancel();
      timer = setTimeout(() => {
        timer = null;
        run();
      }, delayMs);
    },
    cancel,
  };
}
