import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts";
import { useEnvironment } from "../state/environments";

/** Whether the machine behind a call can be reached. Null until that is known. */
export function useEnvironmentConnectionPhase(
  environmentId: string | null,
): EnvironmentConnectionPhase | null {
  const environment = useEnvironment(environmentId ? EnvironmentId.make(environmentId) : null);
  return environment?.connection.phase ?? null;
}
