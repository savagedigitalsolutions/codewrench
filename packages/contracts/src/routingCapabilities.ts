import * as Schema from "effect/Schema";
import { ProviderInstanceId } from "./providerInstance.ts";

export const RoutingTaskClass = Schema.Literals([
  "editing",
  "repo-investigation",
  "debugging",
  "writing",
  "attachments",
  "delegation",
]);
export type RoutingTaskClass = typeof RoutingTaskClass.Type;
const Label = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));
const Quality = Schema.Literals([1, 2, 3]);

/** Explicit operator-supplied evidence, never inferred from a model name or price. */
export const RoutingCapabilityProfile = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: Label,
  provenance: Schema.Struct({
    source: Schema.Literals(["operator", "provider-documentation", "offline-evaluation"]),
    reference: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2_000)),
  }),
  verifiedAt: Schema.String.check(Schema.isMaxLength(100)),
  /** Optional earlier expiry; the policy also enforces a 30-day maximum evidence age. */
  expiresAt: Schema.optional(Schema.String.check(Schema.isMaxLength(100))),
  taskClasses: Schema.Struct({
    editing: Schema.optional(Quality),
    "repo-investigation": Schema.optional(Quality),
    debugging: Schema.optional(Quality),
    writing: Schema.optional(Quality),
    attachments: Schema.optional(Quality),
    delegation: Schema.optional(Quality),
  }),
  tools: Schema.Array(Label).check(Schema.isMaxLength(100)),
  attachments: Schema.Array(Label).check(Schema.isMaxLength(100)),
  contextTokens: Schema.Number.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 1, maximum: 10_000_000 }),
  ),
  efforts: Schema.Array(Label).check(Schema.isMaxLength(30)),
});
export type RoutingCapabilityProfile = typeof RoutingCapabilityProfile.Type;

/** Keys are operator-chosen identifiers; matching uses the exact instanceId and model. */
export const RoutingCapabilityProfiles = Schema.Record(Label, RoutingCapabilityProfile);
export type RoutingCapabilityProfiles = typeof RoutingCapabilityProfiles.Type;
