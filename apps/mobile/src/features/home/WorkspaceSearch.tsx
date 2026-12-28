import type {
  EnvironmentThreadShell,
  EnvironmentProject,
} from "@t3tools/client-runtime/state/shell";
import {
  isDirectorPlannerThread,
  isDirectorWorkerThread,
  ThreadId,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useNavigation } from "@react-navigation/native";
import { useMemo, useState } from "react";
import { ScrollView, View } from "react-native";
import { AppText as Text } from "../../components/AppText";
import { useAgentBoard } from "../../state/agent-board";
import { useProjects } from "../../state/entities";
import { useDebouncedValue, useThreadSearch } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { projectEnvironment } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { fileRoutePathSegments } from "../files/filePath";
import { WorkspaceLink } from "./WorkspaceBrief";
import type { HomeEnvironmentOption } from "./homeThreadList";

function DecisionResults({ target, query }: { target: HomeEnvironmentOption; query: string }) {
  const [before, setBefore] = useState<number | null>(null);
  const { data, error, refresh } = useEnvironmentQuery(
    serverEnvironment.directorEventsPage({
      environmentId: target.environmentId,
      input: {
        kindPrefix: "item.answered",
        limit: 100,
        ...(before ? { beforeSequence: before } : {}),
      },
    }),
  );
  const events = data?.events.filter((event) => event.summary.toLowerCase().includes(query));
  return (
    <View className="gap-2 py-2">
      <Text className="text-lg font-t3-bold text-foreground">Decisions · {target.label}</Text>
      {error ? (
        <WorkspaceLink title="Retry Decision History" onPress={refresh} />
      ) : !data ? (
        <Text>Loading decisions…</Text>
      ) : !events?.length ? (
        <Text>No matches on this page.</Text>
      ) : null}
      {events?.map((event) => (
        <View key={event.sequence} className="py-1">
          <Text className="text-sm text-foreground-muted">
            {new Date(event.at).toLocaleDateString()}
          </Text>
          <Text selectable className="text-base text-foreground">
            {event.summary}
          </Text>
        </View>
      ))}
      {data?.nextBeforeSequence ? (
        <WorkspaceLink title="Older Decisions" onPress={() => setBefore(data.nextBeforeSequence)} />
      ) : null}
      {before ? <WorkspaceLink title="Latest Decisions" onPress={() => setBefore(null)} /> : null}
    </View>
  );
}

function ProjectFiles({ project, query }: { project: EnvironmentProject; query: string }) {
  const navigation = useNavigation();
  const value = useDebouncedValue(query, 250);
  const { data, error, refresh } = useEnvironmentQuery(
    value
      ? projectEnvironment.searchEntries({
          environmentId: project.environmentId,
          input: { cwd: project.workspaceRoot, query: value.slice(0, 256), limit: 30 },
        })
      : null,
  );
  if (error) return <WorkspaceLink title="Retry File Search" onPress={refresh} />;
  if (!value) return <Text>Enter a file name.</Text>;
  if (!data || value !== query) return <Text>Searching…</Text>;
  const files = data.entries.filter((entry) => entry.kind === "file");
  return (
    <>
      {!files.length ? <Text>No matching files.</Text> : null}
      {files.map((file) => (
        <WorkspaceLink
          key={file.path}
          title={file.path}
          onPress={() =>
            navigation.navigate("ThreadFile", {
              environmentId: project.environmentId,
              projectName: project.title,
              cwd: project.workspaceRoot,
              path: fileRoutePathSegments(file.path),
            })
          }
        />
      ))}
    </>
  );
}

export function WorkspaceSearch(props: {
  targets: readonly HomeEnvironmentOption[];
  directors: readonly HomeEnvironmentOption[];
  environmentId: EnvironmentId | null;
  threads: readonly EnvironmentThreadShell[];
  query: string;
  onSelectThread: (thread: EnvironmentThreadShell) => void;
  onTeam: () => void;
  onQuery: (query: string) => void;
}) {
  const navigation = useNavigation();
  const projects = useProjects();
  const board = useAgentBoard();
  const [files, setFiles] = useState<EnvironmentProject | null>(null);
  const [projectQuery, setProjectQuery] = useState("");
  const [decisions, setDecisions] = useState(false);
  const query = props.query.trim().toLowerCase();
  const ids = useMemo(() => props.targets.map((t) => t.environmentId), [props.targets]);
  const search = useThreadSearch(ids, files || decisions ? "" : query);
  const matched = new Set(
    search.matches.map((match) => JSON.stringify([match.environmentId, match.threadId])),
  );
  const results = props.threads.filter(
    (row) =>
      row.archivedAt === null &&
      !isDirectorWorkerThread(row.id) &&
      !isDirectorPlannerThread(row.id) &&
      row.deletedAt === null &&
      row.lineage.relationshipToParent !== "subagent" &&
      (!props.environmentId || row.environmentId === props.environmentId) &&
      (row.title.toLowerCase().includes(query) ||
        matched.has(JSON.stringify([row.environmentId, row.id]))),
  );
  const agents = board.entries.filter(
    ({ agent }) =>
      (!props.environmentId || agent.environmentId === props.environmentId) &&
      agent.name.toLowerCase().includes(query),
  );
  const projectRows = projects.filter(
    (p) => ids.includes(p.environmentId) && p.title.toLowerCase().includes(query),
  );
  return (
    <ScrollView
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      contentContainerStyle={{ padding: 20, gap: 5 }}
    >
      {files || decisions ? (
        <WorkspaceLink
          title="All Results"
          icon="arrow.left"
          onPress={() => {
            if (files) props.onQuery(projectQuery);
            setFiles(null);
            setDecisions(false);
          }}
        />
      ) : null}
      {files ? (
        <>
          <Text className="text-lg font-t3-bold text-foreground">Files · {files.title}</Text>
          {ids.includes(files.environmentId) ? (
            <ProjectFiles project={files} query={props.query.trim()} />
          ) : (
            <Text>This environment is offline.</Text>
          )}
        </>
      ) : decisions ? (
        props.directors.map((target) => (
          <DecisionResults key={target.environmentId} target={target} query={query} />
        ))
      ) : (
        <>
          {props.directors.length ? (
            <WorkspaceLink
              icon="clock"
              title="Decision History"
              onPress={() => setDecisions(true)}
            />
          ) : null}
          {query && search.isPending ? <Text>Searching conversations…</Text> : null}
          {query &&
          !search.isPending &&
          !results.length &&
          !agents.length &&
          !projectRows.length ? (
            <Text>No conversations, agents or projects found.</Text>
          ) : null}
          {query && results.length ? (
            <Text className="text-lg font-t3-bold text-foreground">Conversations</Text>
          ) : null}
          {query
            ? results
                .slice(0, 12)
                .map((thread) => (
                  <WorkspaceLink
                    key={thread.environmentId + ":" + thread.id}
                    title={thread.title}
                    icon="text.bubble"
                    onPress={() => props.onSelectThread(thread)}
                  />
                ))
            : null}
          {query && agents.length ? (
            <Text className="text-lg font-t3-bold text-foreground">Team</Text>
          ) : null}
          {query
            ? agents.slice(0, 8).map(({ agent }) => (
                <WorkspaceLink
                  key={agent.environmentId + ":" + agent.id}
                  title={agent.name}
                  detail={agent.agent.profile.org?.company}
                  onPress={
                    agent.primaryThreadId
                      ? () =>
                          navigation.navigate("Thread", {
                            environmentId: agent.environmentId,
                            threadId: ThreadId.make(agent.primaryThreadId!),
                          })
                      : props.onTeam
                  }
                />
              ))
            : null}
          {projectRows.length ? (
            <Text className="text-lg font-t3-bold text-foreground">Projects and Files</Text>
          ) : null}
          {projectRows.slice(0, 24).map((project) => (
            <WorkspaceLink
              key={project.environmentId + ":" + project.id}
              title={project.title}
              detail={
                "Search Files · " +
                props.targets.find((t) => t.environmentId === project.environmentId)?.label
              }
              onPress={() => {
                setProjectQuery(props.query);
                setFiles(project);
                props.onQuery("");
              }}
            />
          ))}
        </>
      )}
    </ScrollView>
  );
}
