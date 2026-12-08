import type {
  DirectorBoard,
  DirectorInitiative,
  DirectorInitiativeId,
  DirectorItem,
  DirectorItemId,
} from "@t3tools/contracts";

const AT = "2026-10-30T09:00:00.000Z";

/** Test fixtures for the Director 2.0 board. */
export function makeInitiative(overrides: Partial<DirectorInitiative> = {}): DirectorInitiative {
  return {
    id: "ini-1" as DirectorInitiativeId,
    title: "Clear the correspondence backlog",
    detail: "",
    priority: "normal",
    status: "active",
    budgetCapUsd: null,
    deadline: null,
    goalId: null,
    spentUsd: 0,
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
  };
}

export function makeItem(overrides: Partial<DirectorItem> = {}): DirectorItem {
  return {
    id: "item-1" as DirectorItemId,
    initiativeId: "ini-1" as DirectorInitiativeId,
    parentItemId: null,
    projectId: null,
    title: "Reply to this week's emails",
    spec: "",
    acceptance: [],
    laneAgentId: "agent-desk",
    state: "queued",
    priority: "normal",
    origin: "director",
    attempts: 0,
    maxAttempts: 3,
    dependsOn: [],
    threadId: null,
    runId: null,
    expectedMinutes: 30,
    dispatchAcceptedAt: null,
    startedAt: null,
    lastProgressAt: null,
    leaseExpiresAt: null,
    nextAttemptAt: null,
    holdReason: null,
    question: null,
    questionKind: null,
    lastError: null,
    costUsd: 0,
    budgetCapUsd: null,
    createdAt: AT,
    updatedAt: AT,
    revision: 1,
    ...overrides,
  };
}

export function makeBoard(overrides: Partial<DirectorBoard> = {}): DirectorBoard {
  return {
    mode: "shadow",
    directorAgentId: "agent-director",
    paused: false,
    hold: null,
    limits: { globalConcurrency: 4, dailyBudgetUsd: 20, hostMemoryAdmissionPercent: 85 },
    spentTodayUsd: 0,
    initiatives: [],
    items: [],
    lanes: [],
    standingRules: [],
    recentEvents: [],
    sequence: 0,
    generatedAt: AT,
    ...overrides,
  };
}
