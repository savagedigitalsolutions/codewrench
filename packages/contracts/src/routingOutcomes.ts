import * as Schema from "effect/Schema";

export const RoutingOutcomeKind = Schema.Literals([
  "provider_completion",
  "verified_success",
  "user_correction",
  "cancellation",
  "quota_failure",
  "auth_failure",
  "infrastructure_failure",
  "task_quality_failure",
  "unknown",
]);
export type RoutingOutcomeKind = typeof RoutingOutcomeKind.Type;

/** Mutually exclusive, attempt-level outcomes. Completion alone is never verification. */
export const RoutingOutcomeCounts = Schema.Struct({
  provider_completion: Schema.Number,
  verified_success: Schema.Number,
  user_correction: Schema.Number,
  cancellation: Schema.Number,
  quota_failure: Schema.Number,
  auth_failure: Schema.Number,
  infrastructure_failure: Schema.Number,
  task_quality_failure: Schema.Number,
  unknown: Schema.Number,
});
export type RoutingOutcomeCounts = typeof RoutingOutcomeCounts.Type;

export const RoutingDailyDiagnostics = Schema.Struct({
  since: Schema.String,
  decisions: Schema.Number,
  changed: Schema.Number,
  applied: Schema.Number,
  /** Picks that kept the same account and model (including effort-only changes). */
  retained: Schema.Number,
  /** Applied picks only; shadow suggestions do not count as changes. */
  modelChanges: Schema.Number,
  accountFailovers: Schema.Number,
  escalations: Schema.Number,
  /** Total classification time for instrumented decisions in this window. */
  classificationMs: Schema.Number,
  timeouts: Schema.Number,
  /** Decisions predating diagnostic instrumentation remain explicitly unclassified. */
  withoutDiagnostics: Schema.Number,
  outcomes: RoutingOutcomeCounts,
});
export type RoutingDailyDiagnostics = typeof RoutingDailyDiagnostics.Type;
