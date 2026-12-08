import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type DictationPolishInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { requireEnvironmentScope } from "../auth/http.ts";
import * as DictationPolish from "./DictationPolish.ts";

/** Both scopes precede any context/credential lookup or paid provider request. */
export const handleDictationPolish = (
  service: DictationPolish.DictationPolish["Service"],
  input: DictationPolishInput,
) =>
  requireEnvironmentScope(AuthOrchestrationReadScope).pipe(
    Effect.andThen(requireEnvironmentScope(AuthOrchestrationOperateScope)),
    Effect.andThen(service.polish(input)),
  );
