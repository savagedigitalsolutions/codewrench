import { assert, it } from "@effect/vitest";
import type { OrchestrationV2ThreadProjection, RunId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  RESTART_GATE_REASONS,
  restartEndedRequestReason,
  restartGateReason,
} from "./RestartStop.ts";

const runId = "run:gate" as RunId;
const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 9, 27, 4, minute));
const request = (
  id: string,
  minute: number,
  fields: {
    readonly status: "pending" | "resolved" | "expired" | "cancelled";
    readonly responseCapability:
      | { readonly type: "message" }
      | { readonly type: "live"; readonly providerSessionId: string }
      | { readonly type: "not_resumable"; readonly reason: string };
    readonly nodeId?: string;
    readonly kind?: string;
  },
) => ({
  id,
  nodeId: fields.nodeId ?? "node:gate",
  providerTurnId: null,
  nativeRequestRef: null,
  kind: fields.kind ?? "permission",
  status: fields.status,
  responseCapability: fields.responseCapability,
  createdAt: at(minute),
  resolvedAt: fields.status === "pending" ? null : at(minute + 1),
});
const gate = (requests: ReadonlyArray<ReturnType<typeof request>>) =>
  restartGateReason(runId, {
    nodes: [
      { id: "node:gate", runId },
      { id: "node:other-run", runId: "run:other" },
    ],
    runtimeRequests: requests,
  } as unknown as Pick<OrchestrationV2ThreadProjection, "nodes" | "runtimeRequests">);
const live = { type: "live", providerSessionId: "session:gate" } as const;
const restarted = { type: "not_resumable", reason: restartEndedRequestReason("startup") } as const;
const shutDown = { type: "not_resumable", reason: restartEndedRequestReason("shutdown") } as const;

it("holds a run on a native approval or question still pending", () => {
  assert.equal(
    gate([request("a", 1, { status: "pending", responseCapability: live })]),
    RESTART_GATE_REASONS.request,
  );
  assert.equal(
    gate([request("q", 1, { status: "pending", responseCapability: live, kind: "user_input" })]),
    RESTART_GATE_REASONS.question,
  );
});

it("never holds a run on an asynchronous message-answered question", () => {
  // ask_user questions do not block the turn; they stay pending for the person.
  assert.isNull(
    gate([
      request("q", 1, {
        status: "pending",
        responseCapability: { type: "message" },
        kind: "user_input",
      }),
    ]),
  );
});

it("holds a run on an approval the restart ended unanswered", () => {
  assert.equal(
    gate([request("a", 1, { status: "expired", responseCapability: restarted })]),
    RESTART_GATE_REASONS.request,
  );
  assert.equal(
    gate([request("a", 1, { status: "cancelled", responseCapability: shutDown })]),
    RESTART_GATE_REASONS.request,
  );
});

it("does not hold a run whose question was dismissed and whose work went on", () => {
  // The provider withdrew the native question (dismissNativeUserInputs keeps its capability).
  assert.isNull(
    gate([
      request("q", 1, { status: "cancelled", responseCapability: { type: "message" } }),
      request("q2", 3, { status: "cancelled", responseCapability: live }),
    ]),
  );
});

it("does not hold a run whose approval was declined or answered", () => {
  assert.isNull(gate([request("a", 1, { status: "resolved", responseCapability: live })]));
});

it("an answered request never excuses another unanswered one on the same run", () => {
  // Parent review repro: approval A pending at t1, independent request B answered
  // at t2, then the restart ends A. A was never answered, so the run holds.
  assert.equal(
    gate([
      request("a", 1, { status: "expired", responseCapability: restarted }),
      request("b", 2, { status: "resolved", responseCapability: live }),
    ]),
    RESTART_GATE_REASONS.request,
  );
  // Concurrent requests with the same timestamp: the unanswered one still holds.
  assert.equal(
    gate([
      request("a", 1, { status: "pending", responseCapability: live }),
      request("b", 1, { status: "resolved", responseCapability: live }),
    ]),
    RESTART_GATE_REASONS.request,
  );
});

it("a request a restart ended on an earlier run never holds the run that replaced it", () => {
  // Genuine supersession: the old run's callback expired with a restart, the
  // person answered with a message, and that new run is the one now cut.
  assert.isNull(
    gate([
      request("old", 1, {
        status: "expired",
        responseCapability: restarted,
        nodeId: "node:other-run",
      }),
      request("new", 5, { status: "resolved", responseCapability: live }),
    ]),
  );
});

it("expired for another reason does not hold, and other runs' requests never count", () => {
  assert.isNull(
    gate([
      request("timeout", 1, {
        status: "expired",
        responseCapability: { type: "not_resumable", reason: "The request timed out." },
      }),
      request("elsewhere", 2, {
        status: "pending",
        responseCapability: { type: "message" },
        nodeId: "node:other-run",
      }),
    ]),
  );
});
