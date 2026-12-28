import type { StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId } from "@t3tools/contracts";
import { CodeTerminalsRouteScreen } from "../code/CodeTerminalsRouteScreen";
import { DirectorRouteScreen } from "../director/DirectorRouteScreen";
import { SettingsAgentsRouteScreen } from "../settings/SettingsAgentsRouteScreen";
import { SettingsEnvironmentFilterProvider } from "../settings/settings-environment-filter";
import { TasksRouteScreen } from "../tasks/TasksRouteScreen";

/**
 * Agents and Code as full screens beside the thread list, like the desktop's
 * tabs. Both screens read the connected servers from the settings filter, so
 * each gets its own provider outside the settings sheet.
 */
export function AgentsRootRouteScreen() {
  return (
    <SettingsEnvironmentFilterProvider>
      <SettingsAgentsRouteScreen />
    </SettingsEnvironmentFilterProvider>
  );
}

export function CodeRootRouteScreen() {
  return (
    <SettingsEnvironmentFilterProvider>
      <CodeTerminalsRouteScreen />
    </SettingsEnvironmentFilterProvider>
  );
}

/** Every agent task across the connected servers, answerable in place. */
export function TasksRootRouteScreen({
  route,
}: StaticScreenProps<{ environmentId?: string } | undefined>) {
  const environmentId = route.params?.environmentId;
  return (
    <SettingsEnvironmentFilterProvider
      key={environmentId ?? "all"}
      initialEnvironmentId={environmentId ? EnvironmentId.make(environmentId) : undefined}
    >
      <TasksRouteScreen />
    </SettingsEnvironmentFilterProvider>
  );
}

/** The Director's to-do list across the connected servers: Today and Work, answerable in place. */
export function DirectorRootRouteScreen({
  route,
}: StaticScreenProps<
  | {
      environmentId?: string;
      focusDecisionKey?: string;
      decisionKey?: string;
      focusNonce?: number | string;
    }
  | undefined
>) {
  const environmentId = route.params?.environmentId;
  const rawNonce = route.params?.focusNonce;
  const parsedNonce =
    typeof rawNonce === "number"
      ? rawNonce
      : typeof rawNonce === "string" && Number.isFinite(Number(rawNonce))
        ? Number(rawNonce)
        : undefined;
  return (
    <SettingsEnvironmentFilterProvider
      key={environmentId ?? "all"}
      initialEnvironmentId={environmentId ? EnvironmentId.make(environmentId) : undefined}
    >
      <DirectorRouteScreen
        focusEnvironmentId={environmentId}
        focusDecisionKey={(route.params?.focusDecisionKey ?? route.params?.decisionKey)?.trim()}
        focusNonce={parsedNonce}
      />
    </SettingsEnvironmentFilterProvider>
  );
}
