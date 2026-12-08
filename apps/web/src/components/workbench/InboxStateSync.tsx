import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { applyInboxOps } from "@t3tools/shared/inboxState";
import { useEffect, useRef, useState } from "react";

import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  LEGACY_INBOX_KEYS,
  legacyInboxOpsByEnvironment,
  useInboxStateStore,
} from "./inboxStateStore";

/** Changes made in quick succession are saved together. */
const SAVE_DELAY_MS = 400;
/** After a save fails (offline, server restarting), how long until the next try. */
const RETRY_DELAY_MS = 15_000;

/**
 * Keeps one environment's inbox state in step with its server: takes what the server has, and
 * saves this device's changes there. A server from before the inbox moved is left alone; the
 * changes stay on this device and are saved once it is updated.
 */
function EnvironmentInboxSync({
  environmentId,
  supported,
}: {
  environmentId: EnvironmentId;
  supported: boolean;
}) {
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const serverState = supported ? (settings?.inboxState ?? null) : null;
  const pending = useInboxStateStore((state) => state.pending[environmentId]);
  const persist = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const saving = useRef(false);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    if (serverState !== null) useInboxStateStore.getState().setServer(environmentId, serverState);
  }, [environmentId, serverState]);

  useEffect(() => {
    if (serverState === null || !pending || pending.length === 0 || saving.current) return;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      const store = useInboxStateStore.getState();
      const sent = store.pending[environmentId] ?? [];
      const base = store.server[environmentId] ?? serverState;
      if (sent.length === 0) return;
      const next = applyInboxOps(base, sent, Date.now());
      saving.current = true;
      void persist({ environmentId, input: { patch: { inboxState: next } } })
        .then((result) => {
          saving.current = false;
          if (result._tag === "Success") {
            useInboxStateStore.getState().saved(environmentId, sent, next);
            // Anything changed while this was on its way goes next.
            setRetry((count) => count + 1);
          } else {
            retryTimer = setTimeout(() => setRetry((count) => count + 1), RETRY_DELAY_MS);
          }
        })
        .catch(() => {
          saving.current = false;
          retryTimer = setTimeout(() => setRetry((count) => count + 1), RETRY_DELAY_MS);
        });
    }, SAVE_DELAY_MS);
    return () => {
      clearTimeout(timer);
      clearTimeout(retryTimer);
    };
  }, [environmentId, pending, persist, retry, serverState]);

  return null;
}

/**
 * Moves the inbox state this device used to keep to itself onto the servers, once, then keeps
 * every environment's copy in step. Renders nothing.
 */
export function InboxStateSync() {
  const { environments } = useEnvironments();
  const migrated = useInboxStateStore((state) => state.migrated);
  const environmentIds = environments.map((environment) => environment.environmentId).join("\n");

  useEffect(() => {
    if (migrated || environmentIds === "") return;
    try {
      const moved = legacyInboxOpsByEnvironment(
        (key) => window.localStorage.getItem(key),
        environmentIds.split("\n"),
        new Date().toISOString(),
      );
      const store = useInboxStateStore.getState();
      for (const [environmentId, ops] of Object.entries(moved))
        for (const op of ops) store.queue(environmentId, op);
      store.setMigrated();
      for (const key of LEGACY_INBOX_KEYS) window.localStorage.removeItem(key);
    } catch {
      // Storage is blocked: there was nothing saved to move.
      useInboxStateStore.getState().setMigrated();
    }
  }, [environmentIds, migrated]);

  return environments.map((environment) => (
    <EnvironmentInboxSync
      key={environment.environmentId}
      environmentId={environment.environmentId}
      supported={environment.serverConfig?.environment.capabilities.inboxState === true}
    />
  ));
}
