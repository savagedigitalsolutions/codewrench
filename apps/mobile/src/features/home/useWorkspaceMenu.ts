import { useAtomValue } from "@effect/atom-react";
import type { MenuAction } from "@react-native-menu/menu";
import { useNavigation } from "@react-navigation/native";
import { useCallback, useMemo } from "react";
import type { HomeHeaderProps } from "./HomeHeader.types";
import { dispatchHomeWorkspaceAndroidMenuAction } from "./home-workspace-menu";
import { HIDE_AUTOMATION_SUBTITLE } from "./home-list-filter-menu";
import {
  SIDEBAR_THREAD_ORDER_CHOICES,
  sidebarThreadOrderAtom,
  useUpdateSidebarThreadOrder,
} from "../../state/server";

import { SESSION_FILTER_CHOICES, sessionFilterChoiceTitle } from "../../lib/sessionFilter";

export type { HomeHeaderEnvironment } from "./HomeHeader.types";

function checkedMenuState(checked: boolean) {
  return checked ? ("on" as const) : undefined;
}

export function useWorkspaceMenu(props: HomeHeaderProps) {
  const navigation = useNavigation();
  const { onOpenSettings, onOpenEnvironments } = props;
  const handleWorkspaceAction = useCallback(
    (id: string) => {
      if (id === "settings") return onOpenSettings();
      if (id === "notifications") return navigation.navigate("Notifications");
      dispatchHomeWorkspaceAndroidMenuAction(id, {
        onOpenDirector: () => navigation.navigate("Director"),
        onOpenAgents: () => navigation.navigate("Agents"),
        onOpenTasks: () => navigation.navigate("Tasks"),
        onOpenCode: () => navigation.navigate("Code"),
        onOpenCampaigns: () => navigation.navigate("Campaigns"),
        onOpenEnvironments: onOpenEnvironments,
      });
    },
    [navigation, onOpenEnvironments, onOpenSettings],
  );
  const sidebarThreadOrder = useAtomValue(sidebarThreadOrderAtom);
  const updateSidebarThreadOrder = useUpdateSidebarThreadOrder();
  const hasCustomListOptions =
    props.sessionFilter !== "all" ||
    props.selectedEnvironmentId !== null ||
    props.selectedProjectKey !== null;
  const menuActions = useMemo<MenuAction[]>(
    () => [
      { id: "clear-filters", title: "Clear Filters" },
      ...(props.onArrange ? [{ id: "arrange", title: "Arrange Threads…" }] : []),
      ...(props.onHideAutomationChange
        ? [
            {
              id: "hide-automation",
              title: "Hide Automation",
              subtitle: HIDE_AUTOMATION_SUBTITLE,
              state: checkedMenuState(props.hideAutomation === true),
            },
          ]
        : []),
      {
        id: "sessions",
        title: "Filter Threads",
        subactions: SESSION_FILTER_CHOICES.map((choice) => ({
          id: `session:${choice.value}`,
          title: sessionFilterChoiceTitle(choice, props.sessionFilterCounts),
          state: checkedMenuState(props.sessionFilter === choice.value),
        })),
      },
      ...(updateSidebarThreadOrder
        ? [
            {
              id: "sort",
              title: "Sort By",
              subactions: SIDEBAR_THREAD_ORDER_CHOICES.map(({ value, title }) => ({
                id: `sort:${value}`,
                title,
                state: checkedMenuState(value === sidebarThreadOrder),
              })),
            },
          ]
        : []),
      {
        id: "environment",
        title: "Environment",
        subactions: [
          {
            id: "environment:all",
            title: "All environments",
            state: checkedMenuState(props.selectedEnvironmentId === null),
          },
          ...props.environments.map((environment) => ({
            id: `environment:${environment.environmentId}`,
            title: environment.label,
            state: checkedMenuState(props.selectedEnvironmentId === environment.environmentId),
          })),
        ],
      },
      ...(props.projects.length === 0
        ? []
        : ([
            {
              id: "project",
              title: "Project",
              subactions: [
                {
                  id: "project:all",
                  title: "All projects",
                  state: checkedMenuState(props.selectedProjectKey === null),
                },
                ...props.projects.map((project) => ({
                  id: `project:${project.key}`,
                  title: project.label,
                  state: checkedMenuState(props.selectedProjectKey === project.key),
                })),
              ],
            },
          ] satisfies MenuAction[])),
    ],
    [
      props.environments,
      props.projects,
      props.sessionFilter,
      props.sessionFilterCounts,
      props.selectedEnvironmentId,
      props.selectedProjectKey,
      props.onArrange,
      props.hideAutomation,
      props.onHideAutomationChange,
      sidebarThreadOrder,
      updateSidebarThreadOrder,
    ],
  );
  const handleMenuAction = useCallback(
    (event: { nativeEvent: { event: string } }) => {
      const id = event.nativeEvent.event;
      if (id === "arrange") {
        props.onArrange?.();
        return;
      }
      if (id === "hide-automation") {
        props.onHideAutomationChange?.(!props.hideAutomation);
        return;
      }
      if (id === "clear-filters") {
        props.onSessionFilterChange("all");
        props.onEnvironmentChange(null);
        props.onProjectChange(null);
        return;
      }
      const sortChoice = SIDEBAR_THREAD_ORDER_CHOICES.find(({ value }) => id === `sort:${value}`);
      if (sortChoice) {
        updateSidebarThreadOrder?.(sortChoice.value);
        return;
      }
      const sessionChoice = SESSION_FILTER_CHOICES.find(
        (choice) => id === `session:${choice.value}`,
      );
      if (sessionChoice) {
        props.onSessionFilterChange(sessionChoice.value);
        return;
      }
      if (id === "environment:all") {
        props.onEnvironmentChange(null);
        return;
      }

      if (id.startsWith("environment:")) {
        const environmentId = id.slice("environment:".length);
        const environment = props.environments.find(
          (candidate) => candidate.environmentId === environmentId,
        );
        if (environment) {
          props.onEnvironmentChange(environment.environmentId);
        }
        return;
      }

      if (id === "project:all") {
        props.onProjectChange(null);
        return;
      }

      if (id.startsWith("project:")) {
        const projectKey = id.slice("project:".length);
        if (props.projects.some((project) => project.key === projectKey)) {
          props.onProjectChange(projectKey);
        }
        return;
      }
    },
    [props, updateSidebarThreadOrder],
  );

  return { handleWorkspaceAction, menuActions, handleMenuAction, hasCustomListOptions };
}
