import { useState } from "react";
import type {
  DirectorSnapshot,
  EnvironmentId,
  ScheduledTaskId,
  WorkspaceAgent,
} from "@t3tools/contracts";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useProjects } from "../../state/entities";

type Props = {
  environmentId: EnvironmentId;
  connected: boolean;
  agents: readonly WorkspaceAgent[];
};
import { useNavigation } from "@react-navigation/native";
import { Switch, TextInput, View } from "react-native";
import { AppText as Text } from "../../components/AppText";
import { ActionButton } from "./components/ActionButton";
import { SettingsSection } from "./components/SettingsSection";

export function DirectorSection(props: Props & { label: string }) {
  const [notice, setNotice] = useState("");
  const query = useEnvironmentQuery(
    serverEnvironment.directorSnapshot({ environmentId: props.environmentId, input: {} }),
  );
  return (
    <SettingsSection>
      <View className="gap-3 p-4">
        <Text className="text-lg font-t3-medium text-foreground">Director · {props.label}</Text>
        {!props.connected && <Text>Disconnected · Director controls are read-only.</Text>}
        {query.error && <Text accessibilityRole="alert">{query.error}</Text>}
        <ActionButton
          label="Refresh Director"
          disabled={!props.connected || query.isPending}
          onPress={query.refresh}
        />
        {query.data ? (
          <DirectorControls
            key={query.data.revision}
            {...props}
            snapshot={query.data}
            pending={query.isPending || !!query.error}
            notice={notice}
            onNotice={setNotice}
            refresh={query.refresh}
          />
        ) : (
          <Text>Director settings unavailable or loading.</Text>
        )}
      </View>
    </SettingsSection>
  );
}
function DirectorControls(
  props: Props & {
    snapshot: DirectorSnapshot;
    pending: boolean;
    refresh: () => void;
    notice: string;
    onNotice: (message: string) => void;
  },
) {
  const navigation = useNavigation();
  const { environmentId, connected, snapshot } = props;
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const [config, setConfig] = useState(snapshot.config);
  const [limit, setLimit] = useState(String(snapshot.config.maxRunsPerDay));
  const [busy, setBusy] = useState(false);
  const [reconciliationNotes, setReconciliationNotes] = useState<Record<string, string>>({});
  const reconcile = useAtomCommand(serverEnvironment.directorReconcile, { reportFailure: false });
  const { notice, onNotice: setNotice } = props;
  const configure = useAtomCommand(serverEnvironment.directorConfigure, { reportFailure: false });
  const adopt = useAtomCommand(serverEnvironment.directorAdopt, { reportFailure: false });
  const tasks = useEnvironmentQuery(
    connected ? serverEnvironment.scheduledTasksLive({ environmentId, input: {} }) : null,
  );
  const scheduled = tasks.data?.tasks;
  const locked = !connected || busy || props.pending;
  const validLimit = /^\d+$/.test(limit) && Number(limit) >= 1 && Number(limit) <= 1000;
  const mutate = async (taskId?: ScheduledTaskId, paused = false, release = false) => {
    if (locked) return;
    setBusy(true);
    setNotice("");
    try {
      const result = taskId
        ? await adopt({
            environmentId,
            input: { expectedRevision: snapshot.revision, taskId, paused, release },
          })
        : await configure({
            environmentId,
            input: {
              expectedRevision: snapshot.revision,
              config: { ...config, maxRunsPerDay: Number(limit) },
            },
          });
      if (result._tag === "Failure") {
        setNotice(
          "Could not save. The Director may have changed on another device. Refreshing current settings; review before retrying.",
        );
      } else {
        setNotice("Saved.");
      }
    } catch {
      setNotice(
        "The response could not be confirmed. Refreshing current settings before retrying.",
      );
    } finally {
      props.refresh();
      setBusy(false);
    }
  };
  const resolveRun = async (id: string) => {
    const note = reconciliationNotes[id]?.trim();
    if (locked || !note) return;
    setBusy(true);
    try {
      const result = await reconcile({ environmentId, input: { id, note } });
      setNotice(
        result._tag === "Failure"
          ? "Could not reconcile. Check whether the worker is still active."
          : "Reconciliation recorded. No message was resent.",
      );
    } catch {
      setNotice("Response uncertain. Refresh and inspect the receipt before retrying.");
    } finally {
      props.refresh();
      setBusy(false);
    }
  };
  const projectOptions = [
    ...projects.map((project) => ({ id: project.id, name: project.title })),
    ...config.excludedProjectIds
      .filter((id) => !projects.some((project) => project.id === id))
      .map((id) => ({ id, name: id })),
  ];
  return (
    <>
      <Text>One agent directs adopted scheduled tasks in this environment.</Text>
      {notice ? <Text accessibilityRole="alert">{notice}</Text> : null}
      <Text>Director agent</Text>
      <ActionButton
        label={config.agentId === null ? "✓ No agent selected" : "Clear agent selection"}
        disabled={locked}
        onPress={() => setConfig({ ...config, agentId: null })}
      />
      {config.agentId &&
        !props.agents.some((agent) => !agent.archivedAt && agent.profile.id === config.agentId) && (
          <Text>Unavailable agent: {config.agentId}</Text>
        )}
      {props.agents
        .filter((agent) => !agent.archivedAt)
        .map((agent) => (
          <ActionButton
            key={agent.profile.id}
            label={`${config.agentId === agent.profile.id ? "✓ " : ""}${agent.profile.name}`}
            disabled={locked}
            onPress={() => setConfig({ ...config, agentId: agent.profile.id })}
          />
        ))}
      <Text>Enable Director (turn off to pause globally)</Text>
      <Switch
        accessibilityLabel="Enable Director"
        disabled={locked}
        value={config.enabled}
        onValueChange={(enabled) => setConfig({ ...config, enabled })}
      />
      <Text>Maximum Director runs per day (1–1000)</Text>
      <TextInput
        accessibilityLabel="Maximum Director runs per day"
        className="rounded-xl bg-subtle p-3 text-foreground"
        keyboardType="number-pad"
        editable={!locked}
        value={limit}
        onChangeText={setLimit}
      />
      <Text>This limits run count, not spending or tokens.</Text>
      <Text>Excluded projects</Text>
      {projectOptions.length === 0 && <Text>No projects available.</Text>}
      {projectOptions.map((project) => (
        <View key={project.id} className="flex-row items-center justify-between gap-3">
          <Text className="flex-1">{project.name}</Text>
          <Switch
            accessibilityLabel={`Exclude ${project.name}`}
            disabled={locked}
            value={config.excludedProjectIds.includes(project.id)}
            onValueChange={(excluded) =>
              setConfig({
                ...config,
                excludedProjectIds: excluded
                  ? [...config.excludedProjectIds, project.id]
                  : config.excludedProjectIds.filter((id) => id !== project.id),
              })
            }
          />
        </View>
      ))}
      <ActionButton
        label={busy ? "Saving…" : "Save Director"}
        disabled={locked || !validLimit || (config.enabled && !config.agentId)}
        onPress={() => void mutate()}
      />
      <Text className="text-lg font-t3-medium text-foreground">Scheduled tasks</Text>
      {tasks.error && <Text accessibilityRole="alert">{tasks.error}</Text>}
      {!tasks.data && <Text>Scheduled tasks unavailable or loading.</Text>}
      {tasks.data?.tasks.length === 0 && <Text>No scheduled tasks to adopt.</Text>}
      {tasks.data?.tasks.map((task) => {
        const responsibility = snapshot.responsibilities.find((item) => item.taskId === task.id);
        return (
          <View key={task.id} className="gap-2">
            <Text>{task.title}</Text>
            <Text>
              {responsibility
                ? responsibility.paused
                  ? "Adopted · Paused"
                  : "Adopted · Active"
                : task.workspaceStrategy.type !== "root"
                  ? "Requires a project-root schedule"
                  : "Not adopted"}
              {!snapshot.config.enabled ? " · Director globally paused" : ""}
            </Text>
            <ActionButton
              label={responsibility ? (responsibility.paused ? "Resume" : "Pause") : "Adopt"}
              accessibilityLabel={`${responsibility ? (responsibility.paused ? "Resume" : "Pause") : "Adopt"} ${task.title}`}
              disabled={
                locked ||
                !!tasks.error ||
                (!responsibility && task.workspaceStrategy.type !== "root")
              }
              onPress={() => void mutate(task.id, responsibility ? !responsibility.paused : false)}
            />
            {responsibility && (
              <ActionButton
                label="Release to paused schedules"
                disabled={locked}
                onPress={() => void mutate(task.id, true, true)}
              />
            )}
            {responsibility?.nextCheckAt && (
              <Text>Next retry after {responsibility.nextCheckAt}</Text>
            )}
            {responsibility && (
              <ActionButton
                label="Open worker"
                onPress={() =>
                  navigation.navigate("Thread", {
                    environmentId,
                    threadId: responsibility.workerThreadId,
                  })
                }
              />
            )}
          </View>
        );
      })}
      {scheduled &&
        !tasks.error &&
        snapshot.responsibilities
          .filter((r) => !scheduled.some((t) => t.id === r.taskId))
          .map((r) => (
            <View key={r.taskId}>
              <Text>Removed schedule: {r.taskId}</Text>
              <ActionButton
                label="Release ownership"
                disabled={locked}
                onPress={() => void mutate(r.taskId, true, true)}
              />
            </View>
          ))}
      <Text className="text-lg font-t3-medium text-foreground">Recent runs</Text>
      <Text>
        Dispatch and completion statuses describe provider execution. Verify external outcomes in
        the worker conversation.
      </Text>
      {snapshot.runs.length === 0 && <Text>No Director runs yet.</Text>}
      {[...snapshot.runs]
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, 20)
        .map((run) => (
          <View key={run.id} className="gap-2">
            <Text>
              {run.status === "uncertain"
                ? "Uncertain — inspect worker before retrying"
                : run.status}
            </Text>
            <Text>
              {run.createdAt} ·{" "}
              {tasks.data?.tasks.find((task) => task.id === run.taskId)?.title ?? run.taskId}
            </Text>
            {run.report && (
              <Text>
                {run.report.state.replaceAll("_", " ")}: {run.report.summary}
              </Text>
            )}
            {run.detail && <Text>{run.detail}</Text>}
            {run.status === "uncertain" && (
              <View className="gap-2">
                <TextInput
                  accessibilityLabel="Verified reconciliation evidence"
                  placeholder="What did you verify in the provider records?"
                  value={reconciliationNotes[run.id] ?? ""}
                  onChangeText={(note) =>
                    setReconciliationNotes({ ...reconciliationNotes, [run.id]: note })
                  }
                  editable={!locked}
                />
                <ActionButton
                  label="Record reconciliation"
                  disabled={locked || !reconciliationNotes[run.id]?.trim()}
                  onPress={() => void resolveRun(run.id)}
                />
              </View>
            )}
            <Text selectable>
              Receipt: {run.id} · Message: {run.messageId}
              {run.runId ? ` · Execution run: ${run.runId}` : ""}
            </Text>
            <ActionButton
              label="Open worker"
              onPress={() =>
                navigation.navigate("Thread", { environmentId, threadId: run.workerThreadId })
              }
            />
          </View>
        ))}
    </>
  );
}
