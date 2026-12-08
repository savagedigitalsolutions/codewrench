import type { CampaignBoard, EnvironmentId } from "@t3tools/contracts";
import { useCallback, useEffect, useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { campaignEnvironment } from "../../state/campaigns";

export interface CampaignBoardReport {
  readonly board: CampaignBoard | null;
  readonly error: string | null;
  readonly refresh: () => void;
}

/**
 * One environment's campaigns board: clients and campaigns, plus the posts of `campaignId` when
 * one is given. While a reconnect re-subscribes, the last board stays up rather than blinking
 * empty.
 */
export function useCampaignBoard(
  environmentId: EnvironmentId,
  campaignId: string | null = null,
): CampaignBoardReport & { readonly loading: boolean } {
  const query = useEnvironmentQuery(
    campaignEnvironment.board({
      environmentId,
      input: campaignId === null ? {} : { campaignId },
    }),
  );
  const [lastBoard, setLastBoard] = useState<CampaignBoard | null>(null);
  // Held in state, set while rendering, so a ref is never read during a render.
  if (query.data !== null && query.data !== lastBoard) setLastBoard(query.data);
  const board = query.data ?? lastBoard;
  return {
    board,
    error: query.error,
    loading: board === null && query.error === null,
    refresh: query.refresh,
  };
}

/** Reports one environment's board upward; renders nothing. */
export function CampaignBoardSource(props: {
  readonly environmentId: EnvironmentId;
  readonly onChange: (environmentId: EnvironmentId, report: CampaignBoardReport) => void;
}) {
  const { board, error, refresh } = useCampaignBoard(props.environmentId);
  const { environmentId, onChange } = props;
  useEffect(() => {
    onChange(environmentId, { board, error, refresh });
  }, [board, environmentId, error, onChange, refresh]);
  return null;
}

/** Collects the reports of several `CampaignBoardSource`s, keyed by environment. */
export function useCampaignBoardReports() {
  const [reports, setReports] = useState<Readonly<Record<string, CampaignBoardReport>>>({});
  const report = useCallback(
    (environmentId: EnvironmentId, next: CampaignBoardReport) =>
      setReports((current) => ({ ...current, [environmentId]: next })),
    [],
  );
  return { reports, report };
}
