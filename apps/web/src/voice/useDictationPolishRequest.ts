import { useCallback } from "react";
import type { DictationPolishInput, EnvironmentId } from "@t3tools/contracts";
import { createDictationPolishAtoms } from "@t3tools/client-runtime/state/dictation-polish";
import { connectionAtomRuntime } from "../connection/runtime";
import { useAtomCommand } from "../state/use-atom-command";
const commands = createDictationPolishAtoms(connectionAtomRuntime);
/** Errors are deliberately fixed text; provider/auth details never enter the composer. */
export function useDictationPolishRequest(environmentId: EnvironmentId) {
  const execute = useAtomCommand(commands.polish, { reportFailure: false, reportDefect: false });
  return useCallback(
    async (payload: DictationPolishInput, signal: AbortSignal) => {
      const result = await execute({ environmentId, input: { payload, signal } });
      if (result._tag === "Failure")
        throw new Error("Polish unavailable. Your original text is kept.");
      return result.value;
    },
    [environmentId, execute],
  );
}
