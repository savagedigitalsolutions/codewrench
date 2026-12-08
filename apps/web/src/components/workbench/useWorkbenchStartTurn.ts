import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useCallback } from "react";

import { readThreadShell } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  applyAgentInstructions,
  sessionKey,
  useWorkbenchPreferences,
} from "./workbenchPreferences";

/**
 * The composer's send path: starts or queues a turn and, for a conversation filed under an agent,
 * refreshes that agent's instructions at the top of the message. Every place that sends a message
 * as the user goes through this, so a reply from a card reads the same as one from the composer.
 */
export function useWorkbenchStartTurn() {
  const dispatchWorkbenchTurn = useAtomCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  return useCallback(
    (value: Parameters<typeof dispatchWorkbenchTurn>[0]) => {
      const prefs = useWorkbenchPreferences.getState();
      const key = sessionKey(value.environmentId, value.input.threadId);
      const agent = prefs.agents.find((a) => a.id === prefs.assignments[key]);
      const shell = readThreadShell(scopeThreadRef(value.environmentId, value.input.threadId));
      if (!shell) prefs.rememberPurpose(key, value.input.message.text);
      return dispatchWorkbenchTurn({
        ...value,
        input: {
          ...value.input,
          message: {
            ...value.input.message,
            text: applyAgentInstructions(value.input.message.text, agent),
          },
        },
      });
    },
    [dispatchWorkbenchTurn],
  );
}
