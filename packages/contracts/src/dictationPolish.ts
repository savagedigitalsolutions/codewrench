import * as Schema from "effect/Schema";
import { ThreadId } from "./baseSchemas.ts";

export const DictationPolishMode = Schema.Literals(["verbatim", "cleanup", "polished"]);
export type DictationPolishMode = typeof DictationPolishMode.Type;
export const DictationPolishInput = Schema.Struct({
  threadId: ThreadId,
  text: Schema.String.check(Schema.isMaxLength(12000)),
  mode: DictationPolishMode,
  revision: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
});
export type DictationPolishInput = typeof DictationPolishInput.Type;
export const DictationPolishResult = Schema.Struct({
  text: Schema.String.check(Schema.isMaxLength(12000)),
  revision: Schema.Number,
  requiresAcceptance: Schema.Boolean,
  status: Schema.Literals(["unchanged", "ready", "unavailable"]),
  reasons: Schema.Array(
    Schema.Literals(["numbers", "dates", "negations", "names", "identifiers", "meaning"]),
  ),
});
export type DictationPolishResult = typeof DictationPolishResult.Type;
