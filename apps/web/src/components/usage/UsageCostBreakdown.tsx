import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { MergedUsage } from "@t3tools/shared/usageMerge";
import { formatCount, formatUsd } from "@t3tools/shared/usageFormat";
import type { ThreadId } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { useMemo } from "react";

import { useProjects } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";

/** Shown under the table: these come from turn token counts, not the transcripts above. */
const ESTIMATE_NOTE =
  "Estimated from each turn's token counts at list prices, so it need not match the totals above.";

function EmptyRow({ columns }: { readonly columns: number }) {
  return (
    <tr>
      <td colSpan={columns} className="py-6 text-center text-muted-foreground">
        No priced turns in this window. Servers older than this page do not report them.
      </td>
    </tr>
  );
}

/** The costliest threads in the window; a row opens its thread. */
export function UsageThreadCosts({ threads }: { readonly threads: MergedUsage["threadCosts"] }) {
  const router = useRouter();
  return (
    <div className="flex flex-col gap-2">
      <table className="w-full table-fixed text-sm">
        <colgroup>
          <col className="w-3/5" />
          <col className="w-1/5" />
          <col className="w-1/5" />
        </colgroup>
        <thead>
          <tr className="border-b border-border text-left text-xs text-muted-foreground">
            <th className="py-2 font-normal">Thread</th>
            <th className="py-2 text-right font-normal">Cost</th>
            <th className="py-2 text-right font-normal">Turns</th>
          </tr>
        </thead>
        <tbody>
          {threads.length === 0 ? (
            <EmptyRow columns={3} />
          ) : (
            threads.map((thread) => (
              <tr
                key={`${thread.environmentId}:${thread.threadId}`}
                className="border-b border-border/50 transition-colors hover:bg-muted/50"
              >
                <td className="truncate py-2 text-foreground">
                  <button
                    type="button"
                    className="w-full truncate text-left hover:underline"
                    onClick={() =>
                      void router.navigate({
                        to: "/$environmentId/$threadId",
                        params: buildThreadRouteParams(
                          scopeThreadRef(thread.environmentId, thread.threadId as ThreadId),
                        ),
                      })
                    }
                  >
                    {thread.title}
                  </button>
                </td>
                <td className="py-2 text-right text-foreground tabular-nums">
                  {formatUsd(thread.costUsd)}
                </td>
                <td className="py-2 text-right text-muted-foreground tabular-nums">
                  {formatCount(thread.turns)}
                </td>
              </tr>
            ))
          )}
        </tbody>
      </table>
      <p className="text-xs text-muted-foreground">{ESTIMATE_NOTE}</p>
    </div>
  );
}

/** Every project with a priced turn in the window, named as the sidebar names it. */
export function UsageProjectCosts({
  projects,
}: {
  readonly projects: MergedUsage["projectCosts"];
}) {
  const known = useProjects();
  const titles = useMemo(
    () =>
      new Map(known.map((project) => [`${project.environmentId}:${project.id}`, project.title])),
    [known],
  );
  return (
    <div className="flex flex-col gap-2">
      <table className="w-full table-fixed text-sm">
        <colgroup>
          <col className="w-3/5" />
          <col className="w-1/5" />
          <col className="w-1/5" />
        </colgroup>
        <thead>
          <tr className="border-b border-border text-left text-xs text-muted-foreground">
            <th className="py-2 font-normal">Project</th>
            <th className="py-2 text-right font-normal">Cost</th>
            <th className="py-2 text-right font-normal">Threads</th>
          </tr>
        </thead>
        <tbody>
          {projects.length === 0 ? (
            <EmptyRow columns={3} />
          ) : (
            projects.map((project) => (
              <tr
                key={`${project.environmentId}:${project.projectId}`}
                className="border-b border-border/50 transition-colors hover:bg-muted/50"
              >
                <td className="truncate py-2 text-foreground">
                  {titles.get(`${project.environmentId}:${project.projectId}`) ?? "Removed project"}
                </td>
                <td className="py-2 text-right text-foreground tabular-nums">
                  {formatUsd(project.costUsd)}
                </td>
                <td className="py-2 text-right text-muted-foreground tabular-nums">
                  {formatCount(project.threads)}
                </td>
              </tr>
            ))
          )}
        </tbody>
      </table>
      <p className="text-xs text-muted-foreground">{ESTIMATE_NOTE}</p>
    </div>
  );
}
