import { RotateCwIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import * as Schema from "effect/Schema";
import { useCallback, useEffect, useMemo, useState } from "react";

import { APP_BUILD } from "../../branding";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { ensureLocalApi } from "../../localApi";
import { useDesktopUpdateState } from "../../state/desktopUpdate";
import { useEnvironments } from "../../state/environments";
import {
  getDesktopUpdateActionError,
  getDesktopUpdateInstallConfirmationMessage,
} from "../desktopUpdate.logic";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  appUpdateStage,
  BUILD_BEHIND_QUIET_MS,
  buildBehindPlatform,
  buildBehindText,
  findNewerServerBuild,
  shouldShowBuildBehind,
} from "./buildBehind.logic";

const DISMISSED_KEY = "codewrench:build-behind-dismissed";
const DismissedCommit = Schema.NullOr(Schema.String);
const FIRST_SEEN_KEY = "codewrench:build-behind-first-seen";
/** When this device first saw the server run `commit`, a build newer than its own. */
const FirstSeen = Schema.NullOr(Schema.Struct({ commit: Schema.String, at: Schema.Number }));

/**
 * Says so when this device's app was built before a server it is connected to (2026-11-03: the
 * Mac kept showing old screens after server releases). Dismissing hides it until the server
 * runs another build. When the app's own updater has the newer build downloaded, it offers
 * "Restart to Update", the same install the sidebar update button runs (2026-11-10). While that
 * build is still being published or downloaded it says nothing for `BUILD_BEHIND_QUIET_MS`: every
 * server release opens that gap and the owner can do nothing about it (2026-11-24).
 */
export function SidebarBuildBehindNotice() {
  const { environments } = useEnvironments();
  const [dismissedCommit, setDismissedCommit] = useLocalStorage(
    DISMISSED_KEY,
    null,
    DismissedCommit,
  );
  const behind = useMemo(
    () =>
      findNewerServerBuild(
        APP_BUILD,
        environments.map((environment) => ({
          environmentId: environment.environmentId,
          label: environment.label,
          serverBuild: environment.serverConfig?.environment.serverBuild,
        })),
      ),
    [environments],
  );
  const updateState = useDesktopUpdateState();
  const [restarting, setRestarting] = useState(false);
  const restartToUpdate = useCallback(async () => {
    const bridge = window.desktopBridge;
    if (!bridge || updateState === null || restarting) return;
    setRestarting(true);
    try {
      const confirmed = await ensureLocalApi().dialogs.confirm(
        getDesktopUpdateInstallConfirmationMessage(updateState),
      );
      if (!confirmed) return;
      const result = await bridge.installUpdate();
      const actionError = getDesktopUpdateActionError(result);
      if (!result.accepted || actionError) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not install update",
            description: actionError ?? "The update is not ready to install yet.",
          }),
        );
      }
    } catch (error) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Could not install update",
          description: error instanceof Error ? error.message : "An unexpected error occurred.",
        }),
      );
    } finally {
      setRestarting(false);
    }
  }, [restarting, updateState]);
  const [firstSeen, setFirstSeen] = useLocalStorage(FIRST_SEEN_KEY, null, FirstSeen);
  const behindCommit = behind?.server.commit ?? null;
  const firstSeenAt = firstSeen !== null && firstSeen.commit === behindCommit ? firstSeen.at : null;
  useEffect(() => {
    if (behindCommit !== null && firstSeenAt === null) {
      setFirstSeen({ commit: behindCommit, at: Date.now() });
    }
  }, [behindCommit, firstSeenAt, setFirstSeen]);
  // Look again when the quiet period ends, so a stuck publish does get reported.
  const [, setQuietTick] = useState(0);
  useEffect(() => {
    if (firstSeenAt === null) return;
    const remaining = firstSeenAt + BUILD_BEHIND_QUIET_MS - Date.now();
    if (remaining <= 0) return;
    const timer = window.setTimeout(() => setQuietTick((tick) => tick + 1), remaining + 1000);
    return () => window.clearTimeout(timer);
  }, [firstSeenAt]);
  if (behind === null || dismissedCommit === behind.server.commit) return null;
  const stage = appUpdateStage(updateState);
  if (!shouldShowBuildBehind(stage, firstSeenAt, Date.now())) return null;
  const { title, description, canRestart } = buildBehindText(
    behind,
    buildBehindPlatform(window.desktopBridge?.getClientPlatform?.()),
    stage,
  );

  return (
    <Alert variant={canRestart ? "info" : "warning"}>
      {canRestart ? <RotateCwIcon /> : <TriangleAlertIcon />}
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>
        <p>{description}</p>
        {canRestart ? (
          <Button
            type="button"
            size="xs"
            className="self-start"
            disabled={restarting}
            onClick={() => void restartToUpdate()}
          >
            <RotateCwIcon className="size-3.5" />
            Restart to Update
          </Button>
        ) : null}
      </AlertDescription>
      <AlertAction>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Hide until the server updates again"
          onClick={() => setDismissedCommit(behind.server.commit)}
        >
          <XIcon className="size-3.5" />
        </Button>
      </AlertAction>
    </Alert>
  );
}
