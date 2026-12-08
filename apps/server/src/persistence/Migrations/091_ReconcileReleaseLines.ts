import * as Effect from "effect/Effect";
import agentDirector from "./086_AgentDirector.ts";
import routingOutcomeEvidence from "./087_RoutingOutcomeEvidence.ts";
import autoPilotAdvice from "./088_WorkbenchAutoPilotAdvice.ts";
import taskCompletions from "./089_WorkbenchTaskCompletions.ts";
import agentAccounts from "./090_WorkbenchAgentAccounts.ts";

/**
 * Two release lines numbered 85 onward differently before they were unified on 2026-10-24:
 *
 * - live server line: 85 ReservedSlot, 86 AgentDirector, 87 RoutingOutcomeEvidence,
 *   88 WorkbenchAutoPilotAdvice (this build keeps these ids);
 * - Agents-tab line (desktop builds 97 and 98, Windows 0.0.67): 85 RoutingOutcomeEvidence,
 *   86 AgentDirector, 87 ReconcileRoutingOutcomeEvidence, then on its unreleased tip
 *   88 WorkbenchTaskCompletions and 89 WorkbenchAgentAccounts.
 *
 * The migrator only runs ids above the latest one recorded, so a database from the second line
 * skips whichever of 86-90 its own ledger already covers. This runs last and makes every object
 * 86-90 create exist, whichever line the database came from. Additive only: it creates what is
 * missing, never alters or drops what exists, and leaves recorded ledger rows as they are.
 */
export default Effect.gen(function* () {
  // Each of these checks for its own objects first.
  yield* agentDirector;
  yield* routingOutcomeEvidence;
  yield* autoPilotAdvice;
  yield* taskCompletions;
  yield* agentAccounts;
});
