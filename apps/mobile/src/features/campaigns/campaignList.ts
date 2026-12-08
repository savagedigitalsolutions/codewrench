import type { CampaignClient, CampaignPostStatus, CampaignSummary } from "@t3tools/contracts";
import {
  POST_STATUS_LABEL,
  modeInForce,
  modeLabel,
  needsApprovalCount,
} from "@t3tools/shared/campaignPresentation";

export interface CampaignListRow {
  readonly id: string;
  readonly name: string;
  readonly needsApproval: number;
  /** "2 Needs Approval · 1 Scheduled · 4 Posted", or "No posts yet". */
  readonly counts: string;
  /** The approval mode in force, e.g. "Ask Me First". */
  readonly mode: string;
}

export interface CampaignClientGroup {
  readonly id: string;
  readonly name: string;
  readonly campaigns: ReadonlyArray<CampaignListRow>;
}

/** The order counts read in, matching the desktop board's columns. */
const COUNT_ORDER: ReadonlyArray<CampaignPostStatus> = [
  "needs-approval",
  "draft",
  "approved",
  "scheduled",
  "publishing",
  "posted",
  "failed",
];

const byName = (a: { readonly name: string }, b: { readonly name: string }) =>
  a.name.localeCompare(b.name);

export function campaignCountsLine(postCounts: Readonly<Record<string, number>>): string {
  const parts = COUNT_ORDER.flatMap((status) => {
    const count = postCounts[status] ?? 0;
    return count > 0 ? [`${count} ${POST_STATUS_LABEL[status]}`] : [];
  });
  return parts.length > 0 ? parts.join(" · ") : "No posts yet";
}

/**
 * Campaigns grouped under their clients, both by name. A campaign whose client is missing from
 * the board is still listed, under "Other Campaigns", so nothing on the server is hidden.
 */
export function groupCampaignsByClient(board: {
  readonly clients: ReadonlyArray<CampaignClient>;
  readonly campaigns: ReadonlyArray<CampaignSummary>;
}): CampaignClientGroup[] {
  const clients = new Map(board.clients.map((client) => [client.id, client]));
  const rows = new Map<string, CampaignListRow[]>();
  for (const campaign of board.campaigns) {
    const client = clients.get(campaign.clientId);
    const key = client ? client.id : "";
    const list = rows.get(key) ?? [];
    list.push({
      id: campaign.id,
      name: campaign.name,
      needsApproval: needsApprovalCount(campaign),
      counts: campaignCountsLine(campaign.postCounts),
      mode: modeLabel(modeInForce(client, campaign).mode),
    });
    rows.set(key, list);
  }
  const groups: CampaignClientGroup[] = [...board.clients].sort(byName).map((client) => ({
    id: client.id,
    name: client.name,
    campaigns: (rows.get(client.id) ?? []).sort(byName),
  }));
  const orphans = rows.get("");
  if (orphans) groups.push({ id: "", name: "Other Campaigns", campaigns: orphans.sort(byName) });
  return groups;
}

/** The line on the Agents screen's Campaigns row: "3 campaigns · 2 posts need approval". */
export function campaignsHeadline(
  boards: ReadonlyArray<{ readonly campaigns: ReadonlyArray<CampaignSummary> }>,
): string {
  const campaigns = boards.flatMap((board) => board.campaigns);
  if (campaigns.length === 0) return "No campaigns yet";
  const waiting = campaigns.reduce((total, campaign) => total + needsApprovalCount(campaign), 0);
  const count = `${campaigns.length} ${campaigns.length === 1 ? "campaign" : "campaigns"}`;
  if (waiting === 0) return count;
  return `${count} · ${waiting} ${waiting === 1 ? "post needs" : "posts need"} approval`;
}
