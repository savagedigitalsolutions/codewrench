import type { EnvironmentId } from "@t3tools/contracts";

import {
  SESSION_FILTER_CHOICES,
  sessionFilterChoiceTitle,
  type SessionFilter,
} from "../../lib/sessionFilter";

export interface HomeListFilterMenuEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

export interface HomeListFilterMenuProject {
  readonly key: string;
  readonly label: string;
}

type HomeListFilterMenuAction = {
  readonly type: "action";
  readonly title: string;
  readonly subtitle?: string;
  readonly state?: "on" | "off";
  readonly onPress: () => void;
};

type HomeListFilterMenuSubmenu = {
  readonly type: "submenu";
  readonly title: string;
  readonly items: HomeListFilterMenuAction[];
};

export interface HomeListFilterMenu {
  readonly title: string;
  readonly items: Array<HomeListFilterMenuAction | HomeListFilterMenuSubmenu>;
}

export const HIDE_AUTOMATION_SUBTITLE =
  "Scheduled and Director threads show when they need you, and under Automation";

export function buildHomeListFilterMenu(props: {
  readonly sessionFilter: SessionFilter;
  readonly sessionFilterCounts?: Readonly<Partial<Record<SessionFilter, number>>>;
  readonly onSessionFilterChange: (filter: SessionFilter) => void;
  readonly environments: ReadonlyArray<HomeListFilterMenuEnvironment>;
  readonly projects: ReadonlyArray<HomeListFilterMenuProject>;
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly selectedProjectKey: string | null;
  readonly onEnvironmentChange: (environmentId: EnvironmentId | null) => void;
  readonly onProjectChange: (projectKey: string | null) => void;
  /** Opens the drag-to-arrange sheet for pinned and active threads. */
  readonly onArrange?: () => void;
  readonly hideAutomation?: boolean;
  readonly onHideAutomationChange?: (hide: boolean) => void;
}): HomeListFilterMenu {
  const items: Array<HomeListFilterMenuAction | HomeListFilterMenuSubmenu> = [];

  items.push({
    type: "submenu",
    title: "Sessions",
    items: SESSION_FILTER_CHOICES.map((choice) => ({
      type: "action",
      title: sessionFilterChoiceTitle(choice, props.sessionFilterCounts),
      state: props.sessionFilter === choice.value ? "on" : "off",
      onPress: () => props.onSessionFilterChange(choice.value),
    })),
  });
  items.push({
    type: "submenu",
    title: "Environment",
    items: [
      {
        type: "action",
        title: "All environments",
        subtitle: "Show threads from every environment",
        state: props.selectedEnvironmentId === null ? "on" : "off",
        onPress: () => props.onEnvironmentChange(null),
      },
      ...props.environments.map((environment) => ({
        type: "action" as const,
        title: environment.label,
        state:
          props.selectedEnvironmentId === environment.environmentId
            ? ("on" as const)
            : ("off" as const),
        onPress: () => props.onEnvironmentChange(environment.environmentId),
      })),
    ],
  });

  if (props.projects.length > 0) {
    items.push({
      type: "submenu",
      title: "Project",
      items: [
        {
          type: "action",
          title: "All projects",
          subtitle: "Show threads from every project",
          state: props.selectedProjectKey === null ? "on" : "off",
          onPress: () => props.onProjectChange(null),
        },
        ...props.projects.map((project) => ({
          type: "action" as const,
          title: project.label,
          state: props.selectedProjectKey === project.key ? ("on" as const) : ("off" as const),
          onPress: () => props.onProjectChange(project.key),
        })),
      ],
    });
  }

  const count =
    Number(props.sessionFilter !== "all") +
    Number(props.selectedEnvironmentId !== null) +
    Number(props.selectedProjectKey !== null);
  if (props.onArrange) {
    items.push({
      type: "action",
      title: "Arrange Threads…",
      subtitle: "Drag pinned and active threads into your order",
      onPress: props.onArrange,
    });
  }
  const onHideAutomationChange = props.onHideAutomationChange;
  if (onHideAutomationChange) {
    items.push({
      type: "action",
      title: "Hide Automation",
      subtitle: HIDE_AUTOMATION_SUBTITLE,
      state: props.hideAutomation ? "on" : "off",
      onPress: () => onHideAutomationChange(!props.hideAutomation),
    });
  }
  items.push({
    type: "action",
    title: "Clear Filters",
    onPress: () => {
      props.onSessionFilterChange("all");
      props.onEnvironmentChange(null);
      props.onProjectChange(null);
    },
  });
  return {
    title: count ? `Filter (${count})` : "Filter",
    items,
  };
}
