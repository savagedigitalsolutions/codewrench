import {
  CommandId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import * as EffectOutbox from "./EffectOutbox.ts";
import * as IdAllocator from "./IdAllocator.ts";
import * as ProviderContinuationRequests from "./ProviderContinuationRequests.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { isUndeliveredMailboxSteer } from "./NotificationMailbox.ts";

const CONTINUATION_MESSAGE_TEXT = "Background task completed.";

function delegatedCompletionText(taskIds: ReadonlyArray<string>): string {
  const taskList = taskIds.join(", ");
  return taskIds.length === 1
    ? `Delegated task ${taskList} reached a terminal state. Use task_status with taskId ${taskList} to read the result.`
    : `Delegated tasks ${taskList} reached terminal states. Use task_status with each taskId to read the results.`;
}

function currentDelegatedCompletionDelivery(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs" | "providerTurns">,
  completion: NonNullable<
    ProviderContinuationRequests.ProviderContinuationRequest["delegatedCompletion"]
  >,
) {
  const sourceRun = projection.runs.find((candidate) => candidate.id === completion.parentRunId);
  const delivery = sourceRun?.delegatedCompletion?.delivery;
  const alreadyDispatched = projection.messages.some(
    (message) => message.id === completion.messageId,
  );
  if (
    sourceRun?.delegatedCompletion?.disposition !== "open" ||
    delivery === null ||
    delivery === undefined ||
    delivery.generation !== completion.generation ||
    delivery.messageId !== completion.messageId ||
    (alreadyDispatched && !isUndeliveredMailboxSteer(projection, completion.messageId))
  ) {
    return undefined;
  }
  return delivery;
}

function delegatedCompletionRetryKey(
  request: ProviderContinuationRequests.ProviderContinuationRequest,
  completion: NonNullable<
    ProviderContinuationRequests.ProviderContinuationRequest["delegatedCompletion"]
  >,
): string {
  return `${request.threadId}:${completion.parentRunId}:${completion.generation}:${completion.messageId}`;
}

function latestStartedRun(runs: ReadonlyArray<OrchestrationV2Run>): OrchestrationV2Run | undefined {
  return runs.reduce<OrchestrationV2Run | undefined>(
    (latest, run) =>
      run.status === "queued" || (latest !== undefined && run.ordinal <= latest.ordinal)
        ? latest
        : run,
    undefined,
  );
}

/**
 * Drains ProviderContinuationRequests and dispatches an internal
 * message.dispatch per request so the wake turn buffered by the adapter is
 * ingested as a normal run. Delegated completions are durable mailbox offers:
 * the orchestrator selects native steering or queued delivery under its thread
 * lock. Adapter-buffered continuations still queue behind active work.
 */
export const workerLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const ids = yield* IdAllocator.IdAllocatorV2;
    const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const gate = yield* ProviderContinuationRequests.ProviderContinuationGate;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const outbox = yield* Effect.serviceOption(EffectOutbox.EffectOutboxV2);
    const retryAttempts = yield* Ref.make(new Map<string, number>());

    const clearRetryAttempt = (key: string) =>
      Ref.update(retryAttempts, (current) => {
        if (!current.has(key)) return current;
        const updated = new Map(current);
        updated.delete(key);
        return updated;
      });

    const nextRetryDelay = (key: string) =>
      Ref.modify(retryAttempts, (current) => {
        const attempt = current.get(key) ?? 0;
        const updated = new Map(current);
        updated.set(key, attempt + 1);
        return [Math.min(100 * 2 ** Math.min(attempt, 6), 5_000), updated] as const;
      });

    const scheduleDelegatedCompletionRetry = (
      request: ProviderContinuationRequests.ProviderContinuationRequest,
      completion: NonNullable<
        ProviderContinuationRequests.ProviderContinuationRequest["delegatedCompletion"]
      >,
    ) =>
      Effect.gen(function* () {
        const retryKey = delegatedCompletionRetryKey(request, completion);
        const retryDelay = yield* nextRetryDelay(retryKey);
        yield* Effect.gen(function* () {
          yield* Effect.sleep(`${retryDelay} millis`);
          const projection = yield* threads.getThreadRecords(
            request.threadId,
            ["messages", "runs", "providerTurns"],
            {
              messageIds: [completion.messageId],
            },
          );
          if (currentDelegatedCompletionDelivery(projection, completion) !== undefined) {
            yield* requests.offer(request);
          } else {
            yield* clearRetryAttempt(retryKey);
          }
        }).pipe(
          Effect.catchCause((retryCause) =>
            Effect.logWarning("orchestration-v2.provider-continuation.retry-check-failed", {
              threadId: request.threadId,
              providerThreadId: request.providerThreadId,
              cause: retryCause,
            }).pipe(Effect.andThen(requests.offer(request))),
          ),
          Effect.forkScoped,
        );
      });

    const dispatchContinuation = Effect.fn("ProviderContinuationService.dispatchContinuation")(
      function* (request: ProviderContinuationRequests.ProviderContinuationRequest) {
        const projection = yield* threads.getThreadRecords(
          request.threadId,
          ["messages", "runs", "providerTurns"],
          {
            messageIds:
              request.delegatedCompletion === undefined
                ? []
                : [request.delegatedCompletion.messageId],
          },
        );
        if (
          projection.thread.archivedAt !== null ||
          projection.thread.deletedAt !== null ||
          (request.delegatedCompletion !== undefined &&
            projection.thread.settledOverride === "settled")
        ) {
          yield* Effect.logInfo("orchestration-v2.provider-continuation.thread-archived", {
            threadId: request.threadId,
            providerThreadId: request.providerThreadId,
          });
          if (request.delegatedCompletion !== undefined) {
            yield* clearRetryAttempt(
              delegatedCompletionRetryKey(request, request.delegatedCompletion),
            );
          }
          // No continuation turn will start to clear the adapter's sticky offer.
          if (request.clearIfCurrent !== undefined) {
            yield* request.clearIfCurrent();
          } else if (request.dispatchIfCurrent !== undefined) {
            // Backward compatibility for request producers without an explicit
            // drop callback.
            yield* request.dispatchIfCurrent(Effect.void);
          }
          return;
        }
        if (request.delegatedCompletion !== undefined) {
          const retryKey = delegatedCompletionRetryKey(request, request.delegatedCompletion);
          const delivery = currentDelegatedCompletionDelivery(
            projection,
            request.delegatedCompletion,
          );
          if (delivery === undefined) {
            yield* clearRetryAttempt(retryKey);
            return;
          }
          // Let a pending restart continuation dispatch first; once active, this
          // delegated completion queues cleanly behind it via queue_after_active
          // instead of taking the next ordinal and causing RestartContinuation to decline.
          const latestRun = latestStartedRun(projection.runs);
          if (latestRun !== undefined && Option.isSome(outbox)) {
            const pendingContinuation = yield* outbox.value
              .get(`effect:restart-continuation:${latestRun.id}`)
              .pipe(Effect.orElseSucceed(() => Option.none()));
            if (
              Option.isSome(pendingContinuation) &&
              (pendingContinuation.value.status === "pending" ||
                pendingContinuation.value.status === "running")
            ) {
              yield* scheduleDelegatedCompletionRetry(request, request.delegatedCompletion);
              return;
            }
          }
          const commandId = yield* ids.allocate.command({
            fixtureName: "delegated-completion",
            commandName: "dispatch",
          });
          // Re-check the gate right before dispatch so a shutdown finalizer
          // closing the gate prevents an in-flight read from writing a new
          // starting run after prepareForShutdown / reconcile("shutdown").
          yield* gate.await;
          yield* threads.dispatch({
            type: "message.dispatch",
            commandId,
            threadId: request.threadId,
            messageId: delivery.messageId,
            text: delegatedCompletionText(delivery.taskIds),
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
            delegatedCompletion: {
              parentRunId: request.delegatedCompletion.parentRunId,
              generation: delivery.generation,
              taskIds: delivery.taskIds,
              ...(delivery.followups === undefined ? {} : { followups: delivery.followups }),
            },
          });
          yield* clearRetryAttempt(retryKey);
          return;
        }
        // The ordinal is display metadata only: allocate.message appends a
        // random UUID, so a stale projection read here cannot collide ids.
        const messageId = yield* ids.allocate.message({
          threadId: request.threadId,
          ordinal: projection.messages.length + 1,
        });
        const commandId = CommandId.make(`provider-continuation:${messageId}`);
        const dispatch = threads.dispatch({
          type: "message.dispatch",
          commandId,
          threadId: request.threadId,
          messageId,
          text: request.detail ?? CONTINUATION_MESSAGE_TEXT,
          notification: request.notification ?? {
            source: { kind: "background_task" },
            outcome: "updated",
            summary: "Background activity updated",
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          // "provider" marks an adapter-buffered wake, which ClaudeAdapterV2
          // detects to attach the buffered CLI output and drop this text. A
          // message_text wake has no buffered output, so it must not carry that
          // marker or the turn settles immediately having prompted nothing.
          creationSource: request.delivery === "message_text" ? "server" : "provider",
        });
        yield* gate.await;
        if (request.dispatchIfCurrent === undefined) {
          yield* dispatch;
          return;
        }
        yield* request.dispatchIfCurrent(dispatch);
      },
    );

    yield* gate.await.pipe(
      Effect.andThen(requests.take),
      Effect.flatMap((request) =>
        gate.await.pipe(
          Effect.andThen(dispatchContinuation(request)),
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              yield* Effect.logWarning("orchestration-v2.provider-continuation.dispatch-failed", {
                threadId: request.threadId,
                providerThreadId: request.providerThreadId,
                cause,
              });
              if (request.delegatedCompletion !== undefined) {
                yield* scheduleDelegatedCompletionRetry(request, request.delegatedCompletion);
              }
            }),
          ),
        ),
      ),
      Effect.forever,
      Effect.forkScoped,
    );
  }),
);
