import type { TaskRow } from "../tasks/tasks.logic";

/** The first `limit` cards for Home, and how many more wait in Tasks. */
export function needsYouBlockRows(
  rows: ReadonlyArray<TaskRow>,
  limit: number,
): { readonly shown: ReadonlyArray<TaskRow>; readonly more: number } {
  return { shown: rows.slice(0, limit), more: Math.max(0, rows.length - limit) };
}

/** The connected servers Home reads Needs you from: the chosen one, or every connected one. */
export function needsYouTargets<
  T extends {
    readonly environmentId: string;
    readonly label: string;
    readonly connectionState: string;
  },
>(environments: ReadonlyArray<T>, selectedEnvironmentId: string | null): ReadonlyArray<T> {
  return environments.filter(
    (environment) =>
      environment.connectionState === "connected" &&
      (selectedEnvironmentId === null || environment.environmentId === selectedEnvironmentId),
  );
}
