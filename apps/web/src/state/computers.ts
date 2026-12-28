import { useAtomValue } from "@effect/atom-react";
import {
  createComputersEnvironmentAtoms,
  readComputerClipboard,
  resolveComputerLiveViewUrl,
  writeComputerClipboard,
} from "@t3tools/client-runtime/state/computers";
import { createRuntimeCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  ComputerClipboardContent,
  ComputerClipboardWriteInput,
  ComputerClipboardWriteResult,
  EnvironmentId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/unstable/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSession } from "./session";

export const computersEnvironment = createComputersEnvironmentAtoms(connectionAtomRuntime);

interface LiveViewKey {
  readonly environmentId: EnvironmentId;
  readonly agentId: string;
  readonly control: boolean;
}

const liveViewKey = (key: LiveViewKey) =>
  JSON.stringify([key.environmentId, key.agentId, key.control]);

/**
 * The live view's WebSocket URL, carrying a fresh ticket. The ticket is single-purpose and short
 * lived, so the atom is dropped as soon as nothing reads it and refreshed before a reconnect.
 */
const liveViewUrlAtom = Atom.family((encoded: string) => {
  const [environmentId, agentId, control] = JSON.parse(encoded) as [EnvironmentId, string, boolean];
  return connectionAtomRuntime
    .atom((get) => {
      const prepared = Option.getOrNull(
        get(environmentSession.preparedConnectionValueAtom(environmentId)),
      );
      if (prepared === null) return Effect.never;
      return resolveComputerLiveViewUrl({ prepared, agentId, control });
    })
    .pipe(Atom.setIdleTTL(0), Atom.withLabel(`computer-live-view:${agentId}:${control}`));
});

const EMPTY_URL_ATOM = Atom.make(AsyncResult.initial<string, never>()).pipe(
  Atom.withLabel("computer-live-view:empty"),
);

/** The URL, null while it is being minted, or an Error when minting failed. */
export function useComputerLiveViewUrl(key: LiveViewKey | null): string | Error | null {
  const result = useAtomValue(key === null ? EMPTY_URL_ATOM : liveViewUrlAtom(liveViewKey(key)));
  if (AsyncResult.isSuccess(result)) return result.value;
  // Asking again after a failure is minting too, so a second failure is seen as a new one.
  if (AsyncResult.isFailure(result) && !result.waiting)
    return new Error("Could not authorize the live view.");
  return null;
}

export function refreshComputerLiveViewUrl(key: LiveViewKey): void {
  appAtomRegistry.refresh(liveViewUrlAtom(liveViewKey(key)));
}

const readClipboardCommand = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:computers:clipboard:read",
  execute: (
    input: {
      readonly environmentId: EnvironmentId;
      readonly agentId: string;
      readonly knownHash?: string;
    },
    registry,
  ) =>
    Effect.gen(function* () {
      const prepared = Option.getOrNull(
        registry.get(environmentSession.preparedConnectionValueAtom(input.environmentId)),
      );
      if (prepared === null) return null;
      return yield* readComputerClipboard({
        prepared,
        agentId: input.agentId,
        ...(input.knownHash === undefined ? {} : { knownHash: input.knownHash }),
      });
    }),
});

const writeClipboardCommand = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:computers:clipboard:write",
  execute: (
    input: {
      readonly environmentId: EnvironmentId;
      readonly agentId: string;
      readonly content: ComputerClipboardWriteInput;
    },
    registry,
  ) =>
    Effect.gen(function* () {
      const prepared = Option.getOrNull(
        registry.get(environmentSession.preparedConnectionValueAtom(input.environmentId)),
      );
      if (prepared === null) return null;
      return yield* writeComputerClipboard({
        prepared,
        agentId: input.agentId,
        content: input.content,
      });
    }),
});

export async function readRemoteComputerClipboard(input: {
  readonly environmentId: EnvironmentId;
  readonly agentId: string;
  readonly knownHash?: string;
}): Promise<ComputerClipboardContent | null> {
  const result = await runAtomCommand(appAtomRegistry, readClipboardCommand, input, {
    reportFailure: false,
    reportDefect: false,
  });
  return result._tag === "Success" ? result.value : null;
}

export async function writeRemoteComputerClipboard(input: {
  readonly environmentId: EnvironmentId;
  readonly agentId: string;
  readonly content: ComputerClipboardWriteInput;
}): Promise<ComputerClipboardWriteResult | null> {
  const result = await runAtomCommand(appAtomRegistry, writeClipboardCommand, input, {
    reportFailure: false,
    reportDefect: false,
  });
  return result._tag === "Success" ? result.value : null;
}
