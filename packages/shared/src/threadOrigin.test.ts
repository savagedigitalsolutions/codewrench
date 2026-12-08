import { describe, expect, it } from "vite-plus/test";

import {
  isAutomationThread,
  resolveThreadProvenance,
  threadOrigin,
  type ThreadProvenanceInput,
} from "./threadOrigin.ts";

const thread = (
  id: string,
  extra: {
    origin?: "scheduled";
    createdBy?: "user" | "agent" | "system";
    creationSource?: "web" | "mobile" | "cli" | "server" | "mcp" | "provider";
    relationshipToParent?: "subagent" | "fork";
    parentThreadId?: string | null;
    forkedFromThreadId?: string | null;
  } = {},
): ThreadProvenanceInput => ({
  id,
  ...(extra.origin ? { origin: extra.origin } : {}),
  ...(extra.createdBy ? { createdBy: extra.createdBy } : {}),
  ...(extra.creationSource ? { creationSource: extra.creationSource } : {}),
  lineage: {
    parentThreadId: extra.parentThreadId ?? null,
    relationshipToParent: extra.relationshipToParent ?? null,
  },
  ...(extra.forkedFromThreadId ? { forkedFrom: { threadId: extra.forkedFromThreadId } } : {}),
});

describe("threadOrigin", () => {
  it("tells scheduled, Director, agent, and helper threads from the person's", () => {
    expect(threadOrigin(thread("mine"))).toBe("user");
    expect(threadOrigin(thread("mine-user", { createdBy: "user", creationSource: "web" }))).toBe(
      "user",
    );
    expect(threadOrigin(thread("cron", { origin: "scheduled" }))).toBe("scheduled");
    expect(
      threadOrigin(
        thread("cron-by-agent", {
          origin: "scheduled",
          createdBy: "agent",
          creationSource: "mcp",
        }),
      ),
    ).toBe("scheduled");
    expect(threadOrigin(thread("director-worker:abc"))).toBe("director");
    expect(
      threadOrigin(
        thread("helper", {
          relationshipToParent: "subagent",
          createdBy: "agent",
          creationSource: "mcp",
        }),
      ),
    ).toBe("helper");
    expect(threadOrigin(thread("fork", { relationshipToParent: "fork" }))).toBe("user");
    expect(
      threadOrigin(thread("agent-spawned", { createdBy: "agent", creationSource: "mcp" })),
    ).toBe("agent");
    expect(threadOrigin(thread("mcp-only", { creationSource: "mcp" }))).toBe("agent");
    // Legacy v1 imports, splits, and transfers are server-created system threads, not automation.
    expect(
      threadOrigin(thread("legacy-import", { createdBy: "system", creationSource: "server" })),
    ).toBe("user");
  });

  it("counts scheduled, Director, and top-level agent-spawned threads as automation", () => {
    expect(isAutomationThread(thread("cron", { origin: "scheduled" }))).toBe(true);
    expect(isAutomationThread(thread("director-worker:abc"))).toBe(true);
    expect(
      isAutomationThread(thread("agent-spawned", { createdBy: "agent", creationSource: "mcp" })),
    ).toBe(true);
    expect(
      isAutomationThread(
        thread("agent-fork", {
          createdBy: "agent",
          creationSource: "mcp",
          relationshipToParent: "fork",
          parentThreadId: "parent-1",
        }),
      ),
    ).toBe(true);
    expect(isAutomationThread(thread("mine"))).toBe(false);
    expect(
      isAutomationThread(
        thread("helper", {
          relationshipToParent: "subagent",
          createdBy: "agent",
          creationSource: "provider",
        }),
      ),
    ).toBe(false);
    expect(
      isAutomationThread(
        thread("legacy-import", { createdBy: "system", creationSource: "server" }),
      ),
    ).toBe(false);
  });
});

describe("resolveThreadProvenance", () => {
  it("returns null for plain user threads and legacy imports", () => {
    expect(resolveThreadProvenance(thread("mine"))).toBeNull();
    expect(
      resolveThreadProvenance(thread("mine-web", { createdBy: "user", creationSource: "web" })),
    ).toBeNull();
    expect(
      resolveThreadProvenance(
        thread("legacy-import", { createdBy: "system", creationSource: "server" }),
      ),
    ).toBeNull();
  });

  it("resolves provenance metadata and parent thread links across origins", () => {
    expect(resolveThreadProvenance(thread("cron", { origin: "scheduled" }))).toEqual({
      kind: "scheduled",
      badgeLabel: "Scheduled",
      detailLabel: "Scheduled task",
      parentThreadId: null,
    });
    expect(resolveThreadProvenance(thread("director-worker:abc"))).toEqual({
      kind: "director",
      badgeLabel: "Director",
      detailLabel: "Director worker",
      parentThreadId: null,
    });
    expect(
      resolveThreadProvenance(
        thread("sub-1", {
          relationshipToParent: "subagent",
          parentThreadId: "parent-1",
          createdBy: "agent",
        }),
      ),
    ).toEqual({
      kind: "subagent",
      badgeLabel: "Subagent",
      detailLabel: "Subagent",
      parentThreadId: "parent-1",
    });
    expect(
      resolveThreadProvenance(
        thread("agent-1", {
          createdBy: "agent",
          creationSource: "mcp",
          parentThreadId: "launcher-1",
        }),
      ),
    ).toEqual({
      kind: "agent",
      badgeLabel: "Agent",
      detailLabel: "Started by agent",
      parentThreadId: "launcher-1",
    });
    expect(
      resolveThreadProvenance(
        thread("fork-1", {
          createdBy: "user",
          relationshipToParent: "fork",
          forkedFromThreadId: "source-1",
        }),
      ),
    ).toEqual({
      kind: "fork",
      badgeLabel: "Fork",
      detailLabel: "Forked thread",
      parentThreadId: "source-1",
    });
  });

  it("ignores self-referencing or empty parent ids", () => {
    expect(
      resolveThreadProvenance(
        thread("self-fork", {
          relationshipToParent: "fork",
          parentThreadId: "self-fork",
          forkedFromThreadId: "  ",
        }),
      ),
    ).toEqual({
      kind: "fork",
      badgeLabel: "Fork",
      detailLabel: "Forked thread",
      parentThreadId: null,
    });
  });
});
