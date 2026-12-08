import type { CampaignClient, CampaignSummary } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { campaignCountsLine, campaignsHeadline, groupCampaignsByClient } from "./campaignList";

const AT = "2026-10-26T12:00:00.000Z";

const client = (id: string, name: string, extra: Partial<CampaignClient> = {}): CampaignClient => ({
  id,
  name,
  brandNotes: "",
  doNotSay: [],
  approvalMode: "ask-first",
  createdAt: AT,
  updatedAt: AT,
  ...extra,
});

const campaign = (
  id: string,
  clientId: string,
  name: string,
  postCounts: Record<string, number> = {},
  extra: Partial<CampaignSummary> = {},
): CampaignSummary => ({
  id,
  clientId,
  name,
  postCounts,
  createdAt: AT,
  updatedAt: AT,
  ...extra,
});

describe("campaignCountsLine", () => {
  it("lists non-zero counts in board order", () => {
    expect(campaignCountsLine({ posted: 4, "needs-approval": 2, scheduled: 1, rejected: 3 })).toBe(
      "2 Needs Approval · 1 Scheduled · 4 Posted",
    );
  });

  it("says when there are no posts", () => {
    expect(campaignCountsLine({})).toBe("No posts yet");
    expect(campaignCountsLine({ draft: 0 })).toBe("No posts yet");
  });
});

describe("groupCampaignsByClient", () => {
  it("groups campaigns under clients, both sorted by name, with the mode in force", () => {
    const groups = groupCampaignsByClient({
      clients: [
        client("c2", "Zeta Bakery", { approvalMode: "report-when-done" }),
        client("c1", "Acme Dental"),
      ],
      campaigns: [
        campaign("k2", "c1", "Spring", { "needs-approval": 2 }),
        campaign("k1", "c1", "Autumn", {}, { approvalMode: "auto-publish" }),
        campaign("k3", "c2", "Launch", { posted: 1 }),
      ],
    });
    expect(groups.map((group) => group.name)).toEqual(["Acme Dental", "Zeta Bakery"]);
    expect(groups[0]?.campaigns).toEqual([
      { id: "k1", name: "Autumn", needsApproval: 0, counts: "No posts yet", mode: "Auto Publish" },
      {
        id: "k2",
        name: "Spring",
        needsApproval: 2,
        counts: "2 Needs Approval",
        mode: "Ask Me First",
      },
    ]);
    expect(groups[1]?.campaigns[0]?.mode).toBe("Report When Done");
  });

  it("keeps clients with no campaigns and lists campaigns whose client is missing", () => {
    const groups = groupCampaignsByClient({
      clients: [client("c1", "Acme Dental")],
      campaigns: [campaign("k9", "gone", "Stray")],
    });
    expect(groups).toEqual([
      { id: "c1", name: "Acme Dental", campaigns: [] },
      {
        id: "",
        name: "Other Campaigns",
        campaigns: [
          {
            id: "k9",
            name: "Stray",
            needsApproval: 0,
            counts: "No posts yet",
            mode: "Ask Me First",
          },
        ],
      },
    ]);
  });
});

describe("campaignsHeadline", () => {
  it("counts campaigns and waiting posts across servers", () => {
    expect(
      campaignsHeadline([
        { campaigns: [campaign("a", "c", "A", { "needs-approval": 1 })] },
        { campaigns: [campaign("b", "c", "B", { "needs-approval": 2 }), campaign("c", "c", "C")] },
      ]),
    ).toBe("3 campaigns · 3 posts need approval");
  });

  it("reads naturally for one and for none", () => {
    expect(campaignsHeadline([])).toBe("No campaigns yet");
    expect(campaignsHeadline([{ campaigns: [campaign("a", "c", "A")] }])).toBe("1 campaign");
    expect(
      campaignsHeadline([{ campaigns: [campaign("a", "c", "A", { "needs-approval": 1 })] }]),
    ).toBe("1 campaign · 1 post needs approval");
  });
});
