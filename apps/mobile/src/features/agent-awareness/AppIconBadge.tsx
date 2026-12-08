import type { AgentTaskSection } from "@t3tools/contracts";
import * as Notifications from "expo-notifications";
import { useEffect, useMemo, useState } from "react";

import { useThreadShells } from "../../state/entities";
import { useWorkspaceEnvironments } from "../../state/workspace";
import { EnvironmentTasksSource } from "../tasks/EnvironmentTasksSource";
import { mergeEnvironmentTasks } from "../tasks/tasks.logic";
import { environmentTasksOf, useEnvironmentTaskReports } from "../tasks/useEnvironmentTasks";
import { appIconBadgeCount, phoneBadgeCount } from "./appIconBadge";

const NEEDS_YOU_ONLY: ReadonlyArray<AgentTaskSection> = ["needs-you"];

/**
 * Keeps the app icon's number equal to Needs you across every connected server, the number each
 * alert sets, so opening and answering things brings it down without waiting for the next alert.
 * iOS ignores it without badge permission; Android shows it where the launcher supports numbers.
 */
export function AppIconBadge() {
  const environments = useWorkspaceEnvironments();
  const connectedKey = environments
    .filter((environment) => environment.connectionState === "connected")
    .map((environment) => environment.environmentId)
    .join("\n");
  const targets = useMemo(
    () =>
      connectedKey
        ? connectedKey.split("\n").map((environmentId) => ({
            environmentId: environmentId as (typeof environments)[number]["environmentId"],
            label: environmentId,
          }))
        : [],
    [connectedKey],
  );
  const { reports, report } = useEnvironmentTaskReports();
  const merged = useMemo(
    () => mergeEnvironmentTasks(environmentTasksOf(targets, reports)),
    [targets, reports],
  );
  const threads = useThreadShells();
  // The shell fallback counts snoozes against real time; a minute's precision is plenty.
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const count = phoneBadgeCount({
    needsYou: targets.length > 0 && merged.loaded ? merged.sections["needs-you"].length : null,
    shellCount: appIconBadgeCount(threads, now),
  });
  useEffect(() => {
    void Notifications.setBadgeCountAsync(count).catch(() => undefined);
  }, [count]);
  return targets.map((target) => (
    <EnvironmentTasksSource
      key={target.environmentId}
      environmentId={target.environmentId}
      completedLimit={1}
      sections={NEEDS_YOU_ONLY}
      withAgentNames={false}
      onChange={report}
    />
  ));
}
