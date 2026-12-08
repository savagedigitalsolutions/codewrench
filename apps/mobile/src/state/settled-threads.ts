import { SettledThreadsOnDemand } from "@t3tools/client-runtime/state/shell";
import * as Effect from "effect/Effect";
import { Atom } from "effect/unstable/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";

/**
 * Whether settled threads have been asked for. The thread list starts without
 * them; setting this to true (Settled shelf opened, search started) loads them
 * for the rest of the app session.
 */
export const settledThreadsRequestedAtom = connectionAtomRuntime
  .subscriptionRef(SettledThreadsOnDemand.pipe(Effect.map((service) => service.includeSettled)))
  .pipe(Atom.keepAlive, Atom.withLabel("mobile:settled-threads-requested"));
