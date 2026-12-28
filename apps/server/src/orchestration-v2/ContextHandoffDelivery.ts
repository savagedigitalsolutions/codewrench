import type {
  OrchestrationV2ContextHandoff,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import type { ProviderAdapterV2HistoricalContext } from "./ProviderAdapter.ts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { historyCost, renderHistory, selectHistory } from "./ContextHandoffBudget.ts";
import { boundOmittedItemIds } from "./EventPayloadBounds.ts";

type PlanContextHandoffInput = Pick<
  OrchestrationV2ContextHandoff,
  "strategy" | "threadId" | "coveredRunOrdinals" | "history" | "summaryText"
>;

export function pendingContextHandoffs(
  handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>,
  nativeThreadId: string | undefined,
): ReadonlyArray<OrchestrationV2ContextHandoff> {
  return handoffs.filter(
    (handoff) =>
      nativeThreadId === undefined ||
      handoff.delivery?.nativeThreadId !== nativeThreadId ||
      handoff.delivery.status === "pending",
  );
}

export function planContextHandoffDelivery(input: {
  readonly pending: ReadonlyArray<PlanContextHandoffInput>;
  readonly appThreadId: string | null | undefined;
  readonly budget: number;
  readonly alreadyDeliveredItemIds: ReadonlySet<string>;
}) {
  let coverage = input.pending
    .map(
      (handoff) =>
        `Context handoff (${handoff.strategy === "fork_delta_summary" ? "merge_back / fork_delta_summary" : handoff.strategy}):\n${
          handoff.history?.coverage ??
          `From thread ${handoff.threadId}, runs ${handoff.coveredRunOrdinals.from}-${handoff.coveredRunOrdinals.to}. Recover history with t3_thread_read, view=activity; paginate with afterPosition, and use itemId/textOffset for long items.`
        }`,
    )
    .join("\n");
  // Repeated failures can accumulate many recovery markers. Keep a single
  // thread-level entry point when detailed coverage would crowd out history;
  // its activity includes the original handoff/fork source references.
  if (historyCost([], coverage) > Math.min(4_000, input.budget / 2)) {
    const strategies = Array.from(new Set(input.pending.map((handoff) => handoff.strategy)));
    coverage = `Context handoff (${strategies.join(", ")}). ${input.pending.length} handoff records; detailed coverage references omitted. Recover history with t3_thread_read({threadId:"${input.appThreadId ?? input.pending[0]!.threadId}",view:"activity",limit:20,maxCharsPerItem:4000}); paginate with afterPosition=nextPosition. Follow fork/handoff source references in activity. For long items use itemId and textOffset=nextTextOffset until null.`;
  }
  const seen = new Set(input.alreadyDeliveredItemIds);
  const messages = input.pending
    .flatMap((handoff) => handoff.history?.messages ?? [])
    .filter((message) => {
      if (seen.has(message.itemId)) return false;
      seen.add(message.itemId);
      return true;
    });
  // Old preview handoffs remain readable. Their preformatted context is included
  // as a whole when it fits, otherwise the coverage marker points to retrieval.
  const oldContext = input.pending
    .filter((handoff) => handoff.history === undefined)
    .map((handoff) => handoff.summaryText)
    .join("\n\n");
  const fullCoverage =
    oldContext && historyCost([], `${coverage}\n${oldContext}`) + 512 <= input.budget
      ? `${coverage}\n${oldContext}`
      : coverage;
  const selected = selectHistory({
    messages,
    coverage: fullCoverage,
    omittedItems: input.pending.reduce(
      (sum, handoff) => sum + (handoff.history?.omittedItems ?? 0),
      0,
    ),
    budget: input.budget,
  });
  return {
    selected,
    exceedsBudget: historyCost(selected.messages, selected.context) > input.budget,
  };
}

/** Persist before/after injection: an ambiguous pending delivery requires a fresh native thread. */
export const deliverContextHandoffs = Effect.fn("orchestrationV2.deliverContextHandoffs")(
  function* <InjectError = never, PersistError = never, BudgetError = never>(input: {
    readonly handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>;
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly budget: number | Effect.Effect<number, BudgetError>;
    readonly deferInline?: boolean;
    readonly alreadyDeliveredItemIds: ReadonlySet<string>;
    readonly inject?: (
      history: ProviderAdapterV2HistoricalContext,
    ) => Effect.Effect<boolean, InjectError>;
    readonly persist: (handoff: OrchestrationV2ContextHandoff) => Effect.Effect<void, PersistError>;
  }) {
    const nativeThreadId = input.providerThread.nativeThreadRef?.nativeId ?? undefined;
    const pending = pendingContextHandoffs(input.handoffs, nativeThreadId);
    if (pending.length === 0 || (input.deferInline && input.inject === undefined))
      return { context: "", delivered: Effect.void };
    const budget = typeof input.budget === "number" ? input.budget : yield* input.budget;
    const { selected, exceedsBudget } = planContextHandoffDelivery({
      pending,
      appThreadId: input.providerThread.appThreadId,
      budget,
      alreadyDeliveredItemIds: input.alreadyDeliveredItemIds,
    });
    if (exceedsBudget) {
      if (input.deferInline) return { context: "", delivered: Effect.void };
      return yield* new ContextHandoffBudgetError();
    }
    const omittedItemIds = new Set(selected.omittedItemIds);
    const persist = (status: "pending" | "injected" | "inline") =>
      Effect.forEach(
        pending,
        (handoff) =>
          input.persist({
            ...handoff,
            ...(nativeThreadId === undefined
              ? {}
              : {
                  delivery: {
                    nativeThreadId,
                    status,
                    omittedItemIds:
                      boundOmittedItemIds([
                        ...(handoff.history?.omittedItemIds ?? []),
                        ...(handoff.history?.messages ?? [])
                          .filter((message) => omittedItemIds.has(message.itemId))
                          .map((message) => message.itemId),
                      ]) ?? [],
                    itemIds: selected.messages
                      .filter((message) =>
                        handoff.history?.messages.some(
                          (candidate) => candidate.itemId === message.itemId,
                        ),
                      )
                      .map((message) => message.itemId),
                  },
                }),
          }),
        { discard: true },
      );
    if (input.inject !== undefined && nativeThreadId !== undefined) {
      if (
        pending.some(
          (handoff) =>
            handoff.delivery?.nativeThreadId === nativeThreadId &&
            handoff.delivery.status === "pending",
        )
      ) {
        return yield* new ContextHandoffDeliveryUncertainError();
      }
      yield* persist("pending");
      const injected = yield* input.inject({
        messages: selected.messages,
        context: selected.context,
      });
      if (injected) {
        yield* persist("injected");
        return { context: "", delivered: Effect.void };
      }
    } else {
      // Text-only delivery can also be accepted before a connection drops.
      yield* persist("pending");
    }
    if (input.deferInline) {
      // Compaction APIs cannot accept an inline transcript. Keep it available
      // for the next ordinary turn when native injection is unsupported.
      yield* Effect.forEach(pending, input.persist, { discard: true });
      return { context: "", delivered: Effect.void };
    }
    return {
      context: renderHistory(selected.messages, selected.context),
      delivered: persist("inline"),
    };
  },
);

export class ContextHandoffBudgetError extends Schema.TaggedError<ContextHandoffBudgetError>()(
  "ContextHandoffBudgetError",
  {},
) {
  override get message() {
    return "Insufficient context allowance for the provider handoff. Compact the target conversation or use a larger-context model; the current request has not been truncated.";
  }
}
export class ContextHandoffDeliveryUncertainError extends Schema.TaggedError<ContextHandoffDeliveryUncertainError>()(
  "ContextHandoffDeliveryUncertainError",
  {},
) {
  override get message() {
    return "Historical context delivery is uncertain; replace the native thread before retrying.";
  }
}
