import type {
  ProviderInstanceId,
  RoutingDecision,
  RoutingPrediction,
  RoutingSavings,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { isRoutingEffortStepDown } from "@t3tools/shared/routingPresentation";
import { create } from "zustand";
import { AutoPilotIcon } from "./AutoPilotIcon";
import { useComposerDraftStore } from "../../composerDraftStore";

interface RoutingPicksState {
  picks: Record<string, RoutingDecision>;
  addPicks: (decisions: ReadonlyArray<RoutingDecision>) => void;
}
/** The router's pick per sent message, filled by the Routing control for the open thread. */
export const useRoutingPicks = create<RoutingPicksState>()((set) => ({
  picks: {},
  addPicks: (decisions) =>
    set((state) => {
      const fresh = decisions.filter(
        (decision) => decision.messageId && !state.picks[decision.messageId],
      );
      if (fresh.length === 0) return state;
      return {
        picks: {
          ...state.picks,
          ...Object.fromEntries(fresh.map((decision) => [decision.messageId!, decision])),
        },
      };
    }),
}));

/** How the pick was made, in the words a person would use. */
export const judgedBy = (decision: Pick<RoutingDecision, "judge" | "split">) =>
  decision.split
    ? "Judged by a model you allowed"
    : decision.judge === "jev"
      ? "Judged by Jev"
      : decision.judge === "reused"
        ? "Same as the last message"
        : "Local rules";

/** The attached skills' names, most relevant first; empty when none were attached. */
export const attachedSkills = (decision: Pick<RoutingDecision, "skillName" | "skillNames">) =>
  (decision.skillNames?.length
    ? decision.skillNames
    : decision.skillName
      ? [decision.skillName]
      : []
  ).map((name) => name.replace(/^managed:/, ""));

/** Stable IDs drive controls; display names are only labels. */
export const attachedSkillChoices = (decision: RoutingDecision) =>
  attachedSkills(decision).map((name, index) => ({
    id: (decision.skillIds?.[index] ?? name).replace(/^managed:/, ""),
    name,
  }));

const currency = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 6,
});
/** Dollars for a micro-dollar amount, keeping sub-cent charges visible. */
export const usd = (microUsd: number) => currency.format(microUsd / 1_000_000);

const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const whole = new Intl.NumberFormat("en-US");
// Savings are estimates at list prices; cents are as fine as they can honestly be read.
const dollars = (microUsd: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(
    microUsd / 1_000_000,
  );
const threads = (count: number) => `${count} thread${count === 1 ? "" : "s"}`;

/**
 * What Auto-Pilot's picks have been worth, as one headline and the lines behind it. Null until a pick
 * that changed a thread's model has been kept. The net takes off what stronger picks and Jev's
 * own judging cost, so it can be below zero, and says so.
 */
export function savingsSummary(savings: RoutingSavings | undefined) {
  if (!savings) return null;
  const { lighter, stronger, unpricedThreads, jevMicroUsd, since } = savings;
  if (lighter.threads + stronger.threads + unpricedThreads === 0) return null;
  const net = lighter.microUsd - stronger.microUsd - jevMicroUsd;
  const lines = [
    ...(lighter.threads > 0
      ? [
          `${threads(lighter.threads)} moved to a lighter model: ${whole.format(lighter.tokens)} tokens, ${dollars(lighter.microUsd)} less at list prices.`,
        ]
      : []),
    ...(stronger.threads > 0
      ? [
          `${threads(stronger.threads)} moved to a stronger model: ${whole.format(stronger.tokens)} tokens, ${dollars(stronger.microUsd)} more.`,
        ]
      : []),
    `Jev’s judging has cost ${dollars(jevMicroUsd)}.`,
    ...(unpricedThreads > 0
      ? [`${threads(unpricedThreads)} left out: one of the models has no known price.`]
      : []),
  ];
  return {
    headline: `${compact.format(lighter.tokens)} tokens on a lighter model · estimated API-equivalent difference ${net < 0 ? "−" : ""}${dollars(Math.abs(net))}`,
    lines,
    note: `Counted from picks you kept${since ? ` since ${new Date(since).toLocaleDateString()}` : ""}. Token counts are a floor, and prices are list prices, not what a subscription charges.`,
  };
}

/**
 * What Trial Run's picks would have been worth: the tokens each thread ran where it was, priced
 * on the model it was on and on the one Auto-Pilot would have picked.
 */
export function trialSummary(savings: RoutingSavings | undefined): string | null {
  if (!savings) return null;
  const { lighter, stronger, unpricedThreads } = savings;
  if (lighter.threads + stronger.threads === 0) return null;
  const net = lighter.microUsd - stronger.microUsd;
  return `Trial Run estimates ${dollars(Math.abs(net))} ${net >= 0 ? "less" : "more"} in API-equivalent cost across ${threads(
    lighter.threads + stronger.threads,
  )}${unpricedThreads > 0 ? ` (${threads(unpricedThreads)} unpriced)` : ""}.`;
}

export interface RoutingAccountSummary {
  readonly instanceId: ProviderInstanceId;
  readonly name: string;
  readonly models?: ReadonlyArray<{ readonly slug: string; readonly name: string }> | undefined;
}

export const pickSummary = (
  decision: RoutingDecision,
  accounts?: ReadonlyArray<RoutingAccountSummary>,
) => {
  if (decision.split) {
    return `Split into ${decision.split.children.length} threads`;
  }
  const account = accounts?.find((item) => item.instanceId === decision.toInstanceId);
  const modelLabel =
    decision.toModelName ??
    account?.models?.find((model) => model.slug === decision.toModel)?.name ??
    decision.toModel;
  const effort = decision.toEffort ?? decision.fromEffort;
  const accountSuffix = account?.name ? ` on ${account.name}` : "";
  return `${modelLabel}${effort ? ` · ${effort} effort` : ""}${accountSuffix}`;
};

export const predictionSummary = (
  predicted: RoutingPrediction,
  accounts?: ReadonlyArray<RoutingAccountSummary>,
) => {
  const accountName =
    predicted.accountName ??
    accounts?.find((item) => item.instanceId === predicted.instanceId)?.name;
  const accountSuffix = accountName ? ` on ${accountName}` : "";
  return `${predicted.modelName}${predicted.effort ? ` · ${predicted.effort} effort` : ""}${accountSuffix}`;
};

/**
 * A pick worth offering a stronger model for: Auto-Pilot sent the message somewhere other than the
 * account it arrived on, or down to a smaller model, and the person may want it redone.
 */
export const isEffortStepDown = isRoutingEffortStepDown;

const canTryStronger = (decision: RoutingDecision) =>
  decision.applied &&
  !decision.overridden &&
  (decision.toInstanceId !== decision.fromInstanceId ||
    (decision.capability === "basic" && decision.toModel !== decision.fromModel) ||
    isEffortStepDown(decision.fromEffort, decision.toEffort));

const TRY_STRONGER_PROMPT = "That didn't work. Please try that again.";

/** One quiet line under a sent message saying what Auto-Pilot chose for it. */
export function RoutedPickLine({
  messageId,
  threadRef,
  isLatestMessage = false,
}: {
  messageId: string;
  /** With a thread, a cheaper pick offers to set the composer up for a retry on the original model. */
  threadRef?: ScopedThreadRef | null;
  /** Taken from the timeline, including messages with manually selected models. */
  isLatestMessage?: boolean;
}) {
  const decision = useRoutingPicks((state) => state.picks[messageId]);
  const latestForThread = useRoutingPicks((state) => {
    const current = state.picks[messageId];
    if (!current) return false;
    return !Object.values(state.picks).some(
      (pick) =>
        pick.threadId === current.threadId &&
        pick.messageId !== messageId &&
        pick.decidedAt >= current.decidedAt,
    );
  });
  const setModelSelection = useComposerDraftStore((store) => store.setModelSelection);
  const setPrompt = useComposerDraftStore((store) => store.setPrompt);
  // The pick and its reasons live in the Auto-Pilot popover; the timeline only keeps the one
  // thing that needs a hand here: going back to a stronger model after a cheaper pick.
  if (!decision || !threadRef || !isLatestMessage || !latestForThread || !canTryStronger(decision))
    return null;
  const effortChange =
    decision.fromEffort && decision.toEffort && decision.fromEffort !== decision.toEffort
      ? ` (${decision.fromEffort} -> ${decision.toEffort})`
      : "";
  return (
    <div data-wb-routed-pick="">
      <AutoPilotIcon size={12} /> Auto-Pilot used {pickSummary(decision)}
      {effortChange} for this message.{" "}
      <button
        type="button"
        data-wb-try-stronger=""
        aria-label={`Try a stronger model: puts ${decision.fromModel} back in the composer with a request to try again. Nothing is sent until you press Send.`}
        onClick={() => {
          setModelSelection(
            threadRef,
            {
              instanceId: decision.fromInstanceId,
              model: decision.fromModel,
              ...(decision.fromEffort
                ? { options: [{ id: "effort", value: decision.fromEffort }] }
                : {}),
            },
            { explicit: true },
          );
          setPrompt(threadRef, TRY_STRONGER_PROMPT);
        }}
      >
        Try a stronger model
      </button>
    </div>
  );
}
