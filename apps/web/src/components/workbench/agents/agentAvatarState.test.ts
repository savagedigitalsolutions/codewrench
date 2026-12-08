import { describe, expect, it } from "vite-plus/test";
import { makeItem } from "@t3tools/shared/director2Fixtures";
import { agentCharacterFor } from "@t3tools/shared/agentCharacter";

import { deriveAgentAvatarStates, type AgentAvatarStateInput } from "./agentAvatarState";

const base: AgentAvatarStateInput = {
  counts: new Map(),
  working: [],
  board: null,
  directorAgentId: "director",
  directorCallLive: false,
};
const derive = (input: Partial<AgentAvatarStateInput>) =>
  deriveAgentAvatarStates({ ...base, ...input });
const board = (items: ReturnType<typeof makeItem>[], extra: { paused?: boolean } = {}) => ({
  items,
  hold: null,
  paused: extra.paused ?? false,
});

describe("deriveAgentAvatarStates", () => {
  it("leaves agents with nothing going on out, so they show idle", () => {
    expect(derive({}).size).toBe(0);
    expect(derive({ counts: new Map([["sales", { needs: 0, working: 0 }]]) }).size).toBe(0);
  });

  it("shows working for running tasks and board items", () => {
    const states = derive({
      working: [{ agentId: "sales" }],
      board: board([makeItem({ laneAgentId: "desk", state: "running" })]),
    });
    expect(states.get("sales")).toBe("working");
    expect(states.get("desk")).toBe("working");
  });

  it("shows blocked when the only work is paused for a usage limit or a lane budget", () => {
    const states = derive({
      working: [{ agentId: "sales", pausedForLimit: true }],
      board: board([makeItem({ laneAgentId: "desk", state: "queued", holdReason: "lane_budget" })]),
    });
    expect(states.get("sales")).toBe("blocked");
    expect(states.get("desk")).toBe("blocked");
  });

  it("does not call work blocked while it only waits its turn", () => {
    const states = derive({
      board: board([
        makeItem({ laneAgentId: "desk", state: "queued", holdReason: "waiting_for_slot" }),
      ]),
    });
    expect(states.has("desk")).toBe(false);
  });

  it("blocks every queued lane while the board is paused", () => {
    const states = derive({
      board: board([makeItem({ laneAgentId: "desk", state: "queued" })], { paused: true }),
    });
    expect(states.get("desk")).toBe("blocked");
  });

  it("prefers working over blocked when one task runs and another waits on a limit", () => {
    const states = derive({
      working: [{ agentId: "sales", pausedForLimit: true }, { agentId: "sales" }],
    });
    expect(states.get("sales")).toBe("working");
  });

  it("shows needs you over working, from counts and from needs_owner items", () => {
    const states = derive({
      counts: new Map([["sales", { needs: 2, working: 1 }]]),
      working: [{ agentId: "sales" }],
      board: board([makeItem({ laneAgentId: "desk", state: "needs_owner" })]),
    });
    expect(states.get("sales")).toBe("needsYou");
    expect(states.get("desk")).toBe("needsYou");
  });

  it("shows thinking while work is checked, and on the Director while it plans unowned items", () => {
    const states = derive({
      board: board([
        makeItem({ laneAgentId: "desk", state: "verifying" }),
        makeItem({ laneAgentId: null, state: "queued" }),
      ]),
    });
    expect(states.get("desk")).toBe("thinking");
    expect(states.get("director")).toBe("thinking");
  });

  it("shows the Director speaking on a live call, over everything else", () => {
    const states = derive({
      counts: new Map([["director", { needs: 1, working: 0 }]]),
      directorCallLive: true,
    });
    expect(states.get("director")).toBe("speaking");
    expect(derive({ directorCallLive: true, directorAgentId: null }).size).toBe(0);
  });
});

describe("agentCharacterFor", () => {
  const org = (company: string, department: string) => ({
    name: "A",
    org: { company, department },
  });
  it("gives each organisation seat its own character", () => {
    const seats = [
      org("Office", "Office"),
      org("Shared Services", "Platform Engineering"),
      org("Shared Services", "Finance and Admin"),
      org("Shared Services", "Research and Improvement"),
      org("Acme Studio", "Marketing"),
      org("Acme Studio", "Sales"),
      org("Acme Studio", "Delivery and Client Care"),
      org("Northwind Labs", "Marketing"),
      org("Northwind Labs", "Sales"),
      org("Northwind Labs", "Client Services"),
      org("Personal", "Personal"),
    ].map(agentCharacterFor);
    expect(new Set(seats).size).toBe(11);
    expect(seats).not.toContain(null);
  });

  it("keeps agents outside the organisation on their own avatar, and is stable for unknown seats", () => {
    expect(agentCharacterFor({ name: "Helper" })).toBeNull();
    const unknown = { id: "team:x", name: "New", org: { company: "Acme", department: "Legal" } };
    expect(agentCharacterFor(unknown)).toBe(agentCharacterFor(unknown));
  });
});
