import {
  type DirectorCommand,
  type DirectorCommandResult,
  type Director2Settings,
  type EnvironmentId,
} from "@t3tools/contracts";
import { directorCommandErrorText } from "@t3tools/shared/director2Board";
import { useCallback, useState } from "react";

import { useAtomValue } from "@effect/atom-react";

import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../../state/environments";
import { useEnvironmentQuery } from "../../../state/query";
import { primaryServerSettingsAtom, serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import { useWorkbenchPreferences } from "../workbenchPreferences";

/** Every switch off: what a server without the switches, or before settings load, means. */
const DIRECTOR2_OFF: Director2Settings = {
  enabled: false,
  shadow: false,
  computers: false,
  sharedBrowser: false,
  hostControlMac: false,
  hostControlWindows: false,
  voiceComputer: false,
  voiceDirectorCall: false,
  voiceDirectorConversation: false,
  voiceDirectorNaturalVoice: false,
  voiceDirectorHandsFree: false,
  voiceDirectorRing: false,
  voiceDirectorMemory: false,
  voiceDirectorBusinessFacts: false,
  voiceDirectorReportsBack: false,
  scoutThreads: false,
  scoutLeads: false,
  scoutHealth: false,
  scoutGoals: false,
  scoutDryRun: true,
  sessionSweep: { mode: "dry_run" },
  accountRebalance: true,
  stopSecondRead: true,
};

/**
 * The Director 2.0 switches for one environment. `supported` is false for a server that predates
 * them; the new Agents tab and its first run are offered only where it is true.
 */
export function useDirector2Settings(environmentId: EnvironmentId | null): {
  readonly value: Director2Settings;
  readonly supported: boolean;
  readonly ready: boolean;
} {
  const { environments } = useEnvironments();
  const serverConfig = environments.find(
    (environment) => environment.environmentId === environmentId,
  )?.serverConfig;
  const supported = serverConfig?.environment.capabilities.director2Settings === true;
  const server = useAtomValue(
    environmentId === null
      ? primaryServerSettingsAtom
      : serverEnvironment.settingsValueAtom(environmentId),
  );
  const ready = supported && environmentId !== null;
  return {
    value: ready ? (server?.director2 ?? DIRECTOR2_OFF) : DIRECTOR2_OFF,
    supported: ready,
    ready: serverConfig !== undefined && (!supported || server != null),
  };
}

/** The environment the Agents tab works against, and whether its Director is on. */
export function useDirectorEnvironment(): {
  readonly environmentId: EnvironmentId | null;
  readonly connected: boolean;
  readonly directorOn: boolean;
} {
  const agentEnvironmentId = useWorkbenchPreferences((state) => state.agentEnvironmentId);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const environmentId = (
    environments.some((environment) => environment.environmentId === agentEnvironmentId)
      ? agentEnvironmentId
      : primaryEnvironmentId
  ) as EnvironmentId | null;
  const connected = useConnectedEnvironmentIds().some((id) => id === environmentId);
  const director2 = useDirector2Settings(environmentId);
  return { environmentId, connected, directorOn: director2.supported && director2.value.enabled };
}

/**
 * Saves the Director 2.0 switches and resolves true once the server has them. The group is
 * replaced whole, so the patch starts from `current`.
 */
export function useSaveDirector2Settings(environmentId: EnvironmentId | null) {
  const persist = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  return useCallback(
    async (current: Director2Settings, patch: Partial<Director2Settings>) => {
      if (!environmentId) return false;
      const result = await persist({
        environmentId,
        input: { patch: { director2: { ...current, ...patch } } },
      });
      return result._tag === "Success";
    },
    [environmentId, persist],
  );
}

/** The live board, or null while it loads or when `enabled` is false. */
export function useDirectorBoard(environmentId: EnvironmentId | null, enabled: boolean) {
  return useEnvironmentQuery(
    environmentId && enabled
      ? serverEnvironment.directorBoardLive({ environmentId, input: {} })
      : null,
  );
}

/**
 * Runs board commands with feedback: `pending` names the command in flight (so its button can say
 * "Saving…"), a success toast says what happened, and a failure toast says why in plain words.
 * Resolves to the result, or null when it failed.
 */
export function useDirectorCommand(environmentId: EnvironmentId | null) {
  const send = useAtomCommand(serverEnvironment.directorCommand, { reportFailure: false });
  const [pending, setPending] = useState<string | null>(null);
  const run = useCallback(
    async (
      command: DirectorCommand,
      feedback: {
        readonly key: string;
        /** A fixed line, or one built from what the server answered. */
        readonly success?: string | ((result: DirectorCommandResult) => string);
        readonly failure: string;
      },
    ): Promise<DirectorCommandResult | null> => {
      if (!environmentId) return null;
      setPending(feedback.key);
      try {
        const result = await send({ environmentId, input: command });
        if (result._tag === "Failure") {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: feedback.failure,
              description: directorCommandErrorText(result.cause),
            }),
          );
          return null;
        }
        if (feedback.success) {
          const title =
            typeof feedback.success === "function"
              ? feedback.success(result.value)
              : feedback.success;
          toastManager.add(stackedThreadToast({ type: "success", title }));
        }
        return result.value;
      } finally {
        setPending(null);
      }
    },
    [environmentId, send],
  );
  return { run, pending };
}
