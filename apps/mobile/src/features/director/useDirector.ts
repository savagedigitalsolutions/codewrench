import { useAtomSet, useAtomValue } from "@effect/atom-react";
import type {
  DirectorCommand,
  DirectorCommandResult,
  DirectorItem,
  EnvironmentId,
} from "@t3tools/contracts";
import { directorClosedKey, directorCommandErrorText } from "@t3tools/shared/director2Board";
import { applyInboxOps, inboxKeys, type InboxOp } from "@t3tools/shared/inboxState";
import { useFocusEffect } from "@react-navigation/native";
import { AsyncResult } from "effect/unstable/reactivity";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AppState } from "react-native";

import {
  dropSentInboxOps,
  migrateDirectorDeviceLists,
  queueInboxPending,
  resolvePhoneInbox,
  type InboxSaved,
} from "../../lib/inboxPending";
import { useEnvironmentServerConfig, useServerConfigs } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWorkspaceEnvironments } from "../../state/workspace";

/** The live board for one server: the whole board on subscribe, then again after every change. */
export function useDirectorBoard(environmentId: EnvironmentId) {
  const query = useEnvironmentQuery(
    serverEnvironment.directorBoardLive({ environmentId, input: {} }),
  );
  return {
    board: query.error === null ? query.data : null,
    loading: query.data === null && query.error === null,
    error: query.error,
    retry: query.refresh,
  };
}

export interface DirectorNotice {
  /** The command it is about: `dispatch:<itemId>`, `board-pause`, and so on. */
  readonly key: string;
  readonly tone: "success" | "error";
  readonly text: string;
}

export interface DirectorCommandRunner {
  readonly run: (
    command: DirectorCommand,
    feedback: {
      readonly key: string;
      /** A fixed line, or one built from what the server answered. */
      readonly success?: string | ((result: DirectorCommandResult) => string);
      readonly failure: string;
    },
  ) => Promise<DirectorCommandResult | null>;
  /** The key of the command in flight, so its button can say "Saving…". */
  readonly pending: string | null;
  /** What the last command did, in plain words. */
  readonly notice: DirectorNotice | null;
  /** Dismisses a folded check-in after its board item has been answered. */
  readonly dismissCheckIn?: (checkInId: string, note: string) => Promise<void>;
}

/**
 * Runs board commands the way the web Agents tab does: one in flight at a time per server, with
 * what happened (or why it failed) in plain words. Resolves to the result, or null on failure.
 */
export function useDirectorCommand(environmentId: EnvironmentId): DirectorCommandRunner {
  const send = useAtomCommand(serverEnvironment.directorCommand, { reportFailure: false });
  const reviewCheckIn = useAtomCommand(serverEnvironment.agentCheckInsReview, {
    reportFailure: false,
  });
  const [pending, setPending] = useState<string | null>(null);
  const sending = useRef(false);
  const [notice, setNotice] = useState<DirectorNotice | null>(null);
  const run = useCallback<DirectorCommandRunner["run"]>(
    async (command, feedback) => {
      if (sending.current) return null;
      sending.current = true;
      setPending(feedback.key);
      setNotice(null);
      try {
        const result = await send({ environmentId, input: command });
        if (result._tag === "Failure") {
          setNotice({
            key: feedback.key,
            tone: "error",
            text: `${feedback.failure}. ${directorCommandErrorText(result.cause)}`,
          });
          return null;
        }
        if (feedback.success) {
          const text =
            typeof feedback.success === "function"
              ? feedback.success(result.value)
              : feedback.success;
          setNotice({ key: feedback.key, tone: "success", text });
        }
        return result.value;
      } finally {
        sending.current = false;
        setPending(null);
      }
    },
    [environmentId, send],
  );
  const dismissCheckIn = useCallback(
    async (checkInId: string, note: string) => {
      await reviewCheckIn({
        environmentId,
        input: { id: checkInId, action: "dismiss", note },
      });
    },
    [environmentId, reviewCheckIn],
  );
  return { run, pending, notice, dismissCheckIn };
}

/** Changes made in quick succession are saved together. */
const INBOX_SAVE_DELAY_MS = 400;
/** After a save fails (offline, server restarting), how long until the next try. */
const INBOX_RETRY_DELAY_MS = 15_000;

// Shared by every screen showing the same server, so two of them never save at once and both
// show what was just saved.
const inboxSaving = new Set<string>();
let inboxSaved: Readonly<Record<string, InboxSaved>> = {};
const inboxSavedListeners = new Set<() => void>();
const subscribeInboxSaved = (listener: () => void) => {
  inboxSavedListeners.add(listener);
  return () => {
    inboxSavedListeners.delete(listener);
  };
};
const readInboxSaved = () => inboxSaved;

/**
 * Suggestions put aside with Not now, and "Finish this on screen" cards marked done. Kept on the
 * server (`inboxState`) so the web app and other phones show the same; a change made here shows
 * at once, is kept with the device preferences, and is saved on the server when it can be
 * reached. A server from before the inbox moved keeps them on this phone.
 */
export function useDirectorDeviceState(environmentId: EnvironmentId) {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const save = useAtomSet(updateMobilePreferencesAtom);
  const config = useEnvironmentServerConfig(environmentId);
  const configs = useServerConfigs();
  const environments = useWorkspaceEnvironments();
  const isConnected = environments.some(
    (environment) =>
      environment.environmentId === environmentId && environment.connectionState === "connected",
  );
  const persist = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const saved = useSyncExternalStore(subscribeInboxSaved, readInboxSaved)[environmentId];
  const [retry, setRetry] = useState(0);
  const loaded = AsyncResult.isSuccess(preferences);
  const server =
    config?.environment.capabilities.inboxState === true ? config.settings.inboxState : null;
  const pending = loaded ? preferences.value.inboxPending?.[environmentId] : undefined;
  const hasLegacyLists =
    loaded &&
    ((preferences.value.directorSuggestionsAside?.length ?? 0) > 0 ||
      (preferences.value.directorVoiceAsksDone?.length ?? 0) > 0);

  const { base, state } = useMemo(
    () => resolvePhoneInbox({ server, saved, pending, nowMs: Date.now() }),
    [pending, saved, server],
  );
  const aside = useMemo(() => inboxKeys(state.suggestionsAside), [state.suggestionsAside]);
  const notNow = useMemo(() => inboxKeys(state.notNow), [state.notNow]);
  const voiceDone = useMemo(
    () => new Set(state.voiceAsksDone.map((entry) => Number(entry.key))),
    [state.voiceAsksDone],
  );

  // What this phone kept to itself before the inbox moved to the server.
  useEffect(() => {
    if (!hasLegacyLists) return;
    const environmentIds = [...new Set<string>([environmentId, ...configs.keys()])];
    save({
      transform: (current) =>
        migrateDirectorDeviceLists(current, environmentIds, new Date().toISOString()) ?? {},
    });
  }, [configs, environmentId, hasLegacyLists, save]);

  useEffect(() => {
    if (
      !isConnected ||
      server === null ||
      !pending ||
      pending.length === 0 ||
      inboxSaving.has(environmentId)
    )
      return;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      if (inboxSaving.has(environmentId)) return;
      const next = applyInboxOps(base, pending, Date.now());
      inboxSaving.add(environmentId);
      void persist({ environmentId, input: { patch: { inboxState: next } } }).then((result) => {
        inboxSaving.delete(environmentId);
        if (result._tag === "Success") {
          inboxSaved = { ...inboxSaved, [environmentId]: { basis: server, state: next } };
          for (const listener of inboxSavedListeners) listener();
          save({
            transform: (current) => ({
              inboxPending: dropSentInboxOps(current.inboxPending ?? {}, environmentId, pending),
            }),
          });
        } else {
          retryTimer = setTimeout(() => setRetry((count) => count + 1), INBOX_RETRY_DELAY_MS);
        }
      });
    }, INBOX_SAVE_DELAY_MS);
    return () => {
      clearTimeout(timer);
      clearTimeout(retryTimer);
    };
  }, [base, environmentId, isConnected, pending, persist, retry, save, server]);

  const queue = useCallback(
    (op: InboxOp) =>
      save({
        transform: (current) => ({
          inboxPending: queueInboxPending(current.inboxPending ?? {}, environmentId, op),
        }),
      }),
    [environmentId, save],
  );
  const putAside = useCallback(
    (key: string) =>
      queue({ op: "put", list: "suggestionsAside", key, at: new Date().toISOString() }),
    [queue],
  );
  const bringBack = useCallback(
    (key: string) => queue({ op: "remove", list: "suggestionsAside", key }),
    [queue],
  );
  const markVoiceAskDone = useCallback(
    (sequence: number) =>
      queue({
        op: "put",
        list: "voiceAsksDone",
        key: String(sequence),
        at: new Date().toISOString(),
      }),
    [queue],
  );
  // Close on stopped work: the same key the web Today uses, so the card goes on every device.
  const closeStopped = useCallback(
    (item: Pick<DirectorItem, "id" | "revision">) =>
      queue({
        op: "put",
        list: "notNow",
        key: directorClosedKey(item),
        at: new Date().toISOString(),
      }),
    [queue],
  );
  const setNotNow = (key: string) =>
    queue({ op: "put", list: "notNow", key, at: new Date().toISOString() });
  const removeNotNow = (key: string) => queue({ op: "remove", list: "notNow", key });
  return {
    inboxState: state,
    aside,
    voiceDone,
    notNow,
    notNowEntries: state.notNow,
    setNotNow,
    removeNotNow,
    putAside,
    bringBack,
    markVoiceAskDone,
    closeStopped,
  };
}

/** Now, refreshed every minute and on return to the app while the screen is shown. */
export function useNow(): number {
  const [now, setNow] = useState(Date.now);
  useFocusEffect(
    useCallback(() => {
      const update = () => setNow(Date.now());
      update();
      const timer = setInterval(update, 60_000);
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") update();
      });
      return () => {
        clearInterval(timer);
        subscription.remove();
      };
    }, []),
  );
  return now;
}
