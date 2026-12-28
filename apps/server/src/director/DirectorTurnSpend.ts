import {
  goalIdFromTaskId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as UsageService from "../usage/UsageService.ts";
import { DIRECTOR_PLANNER_MESSAGE_PREFIX } from "./DirectorDispatch.ts";
import * as DirectorStore from "./DirectorStore.ts";
import { estimateRunCostUsd } from "./runCost.ts";

const SEEN_RUN_LIMIT = 5_000;

/**
 * Charges goal wakes and Director planner turns to the board's daily total and to the agent's
 * lane share, so the `lane_budget` hold sees what departments spend outside of items.
 * A goal wake is a run whose user message carries a goal task id; a planner turn is a run whose
 * user message id starts with the planner prefix. Item runs are charged by the kernel instead.
 */
export class DirectorTurnSpend extends Context.Service<
  DirectorTurnSpend,
  {
    /** Handles one run update. Resolves true when it charged the run. */
    readonly handleRunUpdate: (run: OrchestrationV2Run) => Effect.Effect<boolean>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/director/DirectorTurnSpend") {}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const agents = yield* AgentWorkspace.AgentWorkspace;
  const store = yield* DirectorStore.DirectorStore;
  const usage = yield* Effect.serviceOption(UsageService.UsageService);
  const settings = yield* Effect.serviceOption(ServerSettingsService);
  const runCostUsd = estimateRunCostUsd(threads, usage, settings);
  const seen = new Set<string>();

  /** Who pays for a run, or null when it is neither a goal wake nor a planner turn. */
  const payerOf = Effect.fn("DirectorTurnSpend.payerOf")(function* (run: OrchestrationV2Run) {
    if (run.userMessageId.startsWith(DIRECTOR_PLANNER_MESSAGE_PREFIX)) {
      const board = yield* store.board;
      return board.directorAgentId === null
        ? null
        : { agentId: board.directorAgentId, kind: "planner" as const };
    }
    const { messages } = yield* threads.getThreadRecords(run.threadId, ["messages"], {
      messageIds: [run.userMessageId],
    });
    const taskId = messages.find((message) => message.id === run.userMessageId)?.scheduledTaskId;
    const goalId = taskId === undefined ? null : goalIdFromTaskId(taskId);
    if (goalId === null) return null;
    const holder = (yield* agents.list).find((agent) =>
      (agent.goals ?? []).some((goal) => goal.id === goalId),
    );
    return holder === undefined ? null : { agentId: holder.profile.id, kind: "goal" as const };
  });

  const remember = (runId: string) => {
    if (seen.size >= SEEN_RUN_LIMIT) seen.clear();
    seen.add(runId);
  };

  const handleRunUpdate: DirectorTurnSpend["Service"]["handleRunUpdate"] = (run) =>
    Effect.gen(function* () {
      if (!ThreadManagementService.isTerminalRunStatus(run.status) || seen.has(run.id))
        return false;
      const payer = yield* payerOf(run);
      if (payer === null) {
        remember(run.id);
        return false;
      }
      const usd = yield* runCostUsd(run.threadId, run.id);
      // The store keys the charge by run id, so a repeated event never charges twice.
      yield* store.chargeTurn({
        runId: run.id,
        agentId: payer.agentId,
        threadId: run.threadId,
        kind: payer.kind,
        usd,
      });
      remember(run.id);
      return true;
    }).pipe(
      // Not marked seen on failure: a later update for the same run gets another try.
      Effect.catchCause((cause) =>
        Effect.logWarning("director turn spend could not be recorded", {
          runId: run.id,
          cause: Cause.pretty(cause),
        }).pipe(Effect.as(false)),
      ),
    );

  const start: DirectorTurnSpend["Service"]["start"] = Effect.fn("DirectorTurnSpend.start")(
    function* () {
      yield* forkParked(
        Stream.runForEach(threads.streamDomainEvents, (event: OrchestrationV2DomainEvent) =>
          event.type === "run.updated" ? handleRunUpdate(event.payload) : Effect.void,
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("director turn spend watcher stopped", {
              cause: Cause.pretty(cause),
            }),
          ),
        ),
      );
    },
  );

  return DirectorTurnSpend.of({ handleRunUpdate, start });
});

export const layer = Layer.effect(DirectorTurnSpend, make);
