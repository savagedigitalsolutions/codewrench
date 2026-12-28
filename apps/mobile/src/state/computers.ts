import {
  createComputersEnvironmentAtoms,
  resolveComputerLiveViewUrl,
} from "@t3tools/client-runtime/state/computers";
import { createRuntimeCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentSession } from "./session";

export const computersEnvironment = createComputersEnvironmentAtoms(connectionAtomRuntime);

/** A live view address with a fresh ticket. Null while the server is not connected. */
export const computerLiveViewUrl = createRuntimeCommand(connectionAtomRuntime, {
  label: "mobile:computers:live-view-url",
  execute: (
    input: {
      readonly environmentId: EnvironmentId;
      readonly agentId: string;
      readonly control: boolean;
    },
    registry,
  ) => {
    const prepared = Option.getOrNull(
      registry.get(environmentSession.preparedConnectionValueAtom(input.environmentId)),
    );
    return prepared === null
      ? Effect.succeed(null)
      : resolveComputerLiveViewUrl({ prepared, agentId: input.agentId, control: input.control });
  },
});
