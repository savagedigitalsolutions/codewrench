import type { EnvironmentId } from "@t3tools/contracts";

import { useIsEnvironmentOwner } from "../../state/session";

/** Only the owner's sessions may take control. The server enforces it either way. */
export function useCanControlComputer(environmentId: EnvironmentId): boolean {
  return useIsEnvironmentOwner(environmentId);
}
