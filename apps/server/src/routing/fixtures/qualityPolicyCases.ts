import { ProviderInstanceId, type RoutingCapabilityProfile } from "@t3tools/contracts";
import type { QualityPolicyInput } from "../qualityPolicy.ts";

export const current = {
  instanceId: ProviderInstanceId.make("subscription"),
  model: "current",
};
export const alternative = {
  instanceId: ProviderInstanceId.make("local"),
  model: "candidate",
};
export const profile: RoutingCapabilityProfile = {
  ...alternative,
  provenance: { source: "offline-evaluation", reference: "fixture:reviewed-capability-record" },
  verifiedAt: "2026-10-01T00:00:00Z",
  taskClasses: {
    editing: 2,
    "repo-investigation": 2,
    debugging: 2,
    writing: 2,
    attachments: 2,
    delegation: 2,
  },
  tools: ["read", "edit", "shell", "delegate"],
  attachments: ["image/png", "application/pdf"],
  contextTokens: 64_000,
  efforts: ["medium", "high"],
};
export const baseline: QualityPolicyInput = {
  current,
  legacy: alternative,
  candidates: [
    { ...current, blockedReasons: [] },
    { ...alternative, blockedReasons: [] },
  ],
  profiles: { local: profile },
  requirements: {
    taskClass: "editing",
    minimumQuality: 2,
    tools: ["edit"],
    attachments: [],
    contextTokens: 8_000,
    effort: "medium",
  },
  now: Date.parse("2026-10-22T00:00:00Z"),
  pinned: false,
  newThread: true,
  atTurnBoundary: true,
  taskId: "task-1",
  outcomes: [],
  escalationsForTask: 0,
};

/** Synthetic offline routing replay, not a task-completion benchmark. */
export const taskCases: ReadonlyArray<{
  name: string;
  requirements: QualityPolicyInput["requirements"];
}> = [
  { name: "editing", requirements: baseline.requirements },
  {
    name: "repository investigation",
    requirements: {
      ...baseline.requirements,
      taskClass: "repo-investigation",
      tools: ["read", "shell"],
    },
  },
  {
    name: "debugging",
    requirements: {
      ...baseline.requirements,
      taskClass: "debugging",
      tools: ["read", "edit", "shell"],
      effort: "high",
    },
  },
  { name: "writing", requirements: { ...baseline.requirements, taskClass: "writing", tools: [] } },
  {
    name: "attachments",
    requirements: {
      ...baseline.requirements,
      taskClass: "attachments",
      tools: ["read"],
      attachments: ["image/png", "application/pdf"],
    },
  },
  {
    name: "delegation",
    requirements: { ...baseline.requirements, taskClass: "delegation", tools: ["delegate"] },
  },
];
