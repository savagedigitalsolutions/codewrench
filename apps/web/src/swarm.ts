import type { ThreadId } from "@t3tools/contracts";

export type SwarmRoleKind =
  | "lead"
  | "architect"
  | "implementer"
  | "tester"
  | "researcher"
  | "verifier"
  | "worker";

export type SwarmMemberStatus = "queued" | "running" | "waiting" | "completed" | "failed";

export type SwarmBoardColumnId = "queued" | "in_progress" | "verification" | "done";

export interface SwarmRolePreset {
  readonly id: SwarmRoleKind;
  readonly label: string;
  readonly summary: string;
  readonly defaultInstructions: string;
}

export const SWARM_ROLE_PRESETS: Readonly<Record<SwarmRoleKind, SwarmRolePreset>> = {
  lead: {
    id: "lead",
    label: "Lead",
    summary: "Coordinates decomposition, parallel fan-out, and final synthesis.",
    defaultInstructions:
      "Coordinate specialist agents, monitor completion, resolve blockers, and synthesize final results.",
  },
  architect: {
    id: "architect",
    label: "Architect",
    summary: "Designs contracts, boundaries, and integration seams.",
    defaultInstructions:
      "Map impacted files, define clean interfaces and data contracts, and document edge cases before edits begin.",
  },
  implementer: {
    id: "implementer",
    label: "Implementer",
    summary: "Builds scoped changes in isolated worktrees/threads.",
    defaultInstructions:
      "Implement the assigned scope cleanly following repo conventions and type/lint checks.",
  },
  tester: {
    id: "tester",
    label: "Tester",
    summary: "Writes targeted unit and integration tests for edge cases.",
    defaultInstructions:
      "Author focused regression tests covering happy paths, error cases, and boundary conditions.",
  },
  researcher: {
    id: "researcher",
    label: "Researcher",
    summary: "Explores codebase patterns, docs, and dependencies read-only.",
    defaultInstructions:
      "Inspect existing code and docs without modifying files; return concise file/symbol citations.",
  },
  verifier: {
    id: "verifier",
    label: "Verifier",
    summary: "Independent adversarial reviewer that verifies correctness before completion.",
    defaultInstructions:
      "Independently verify every requirement against the actual diff, run targeted typechecks/tests, hunt for subtle regressions or missing edge cases, and report PASS or FAIL with concrete evidence.",
  },
  worker: {
    id: "worker",
    label: "Worker",
    summary: "General-purpose parallel execution agent.",
    defaultInstructions: "Complete the assigned subtask cleanly and report concise results.",
  },
};

export interface ParsedSwarmCommand {
  readonly goal: string;
  readonly roles: ReadonlyArray<SwarmRoleKind>;
  readonly requireVerifier: boolean;
}

const KNOWN_ROLE_ALIASES: Readonly<Record<string, SwarmRoleKind>> = {
  lead: "lead",
  architect: "architect",
  arch: "architect",
  planner: "architect",
  implementer: "implementer",
  impl: "implementer",
  coder: "implementer",
  builder: "implementer",
  frontend: "implementer",
  backend: "implementer",
  tester: "tester",
  test: "tester",
  qa: "tester",
  researcher: "researcher",
  research: "researcher",
  verifier: "verifier",
  verify: "verifier",
  reviewer: "verifier",
  review: "verifier",
  worker: "worker",
};

/**
 * Parse a `/swarm` slash command invocation.
 * Supports:
 * - `/swarm <goal>`
 * - `/swarm --roles architect,implementer,verifier <goal>`
 * - `/swarm --no-verifier <goal>`
 */
export function parseSwarmSlashCommand(rawInput: string): ParsedSwarmCommand | null {
  const trimmed = rawInput.trim();
  const match = /^\/swarm(?:\s+([\s\S]+))?$/i.exec(trimmed);
  if (!match) return null;

  let rest = (match[1] ?? "").trim();
  let requireVerifier = true;
  let explicitRoles: SwarmRoleKind[] | null = null;

  while (rest.startsWith("--")) {
    const noVerifier = /^--no-verifier(?:\s+|$)/i.exec(rest);
    if (noVerifier) {
      requireVerifier = false;
      rest = rest.slice(noVerifier[0].length).trim();
      continue;
    }
    const rolesMatch = /^--roles(?:=|\s+)([^\s]+)(?:\s+|$)/i.exec(rest);
    if (rolesMatch) {
      const parsed = (rolesMatch[1] ?? "")
        .split(",")
        .map((token) => KNOWN_ROLE_ALIASES[token.trim().toLowerCase()])
        .filter((role): role is SwarmRoleKind => role !== undefined && role !== "lead");
      if (parsed.length > 0) {
        explicitRoles = Array.from(new Set(parsed));
      }
      rest = rest.slice(rolesMatch[0].length).trim();
      continue;
    }
    break;
  }

  const baseRoles: SwarmRoleKind[] = explicitRoles ?? ["architect", "implementer", "tester"];
  const roles: ReadonlyArray<SwarmRoleKind> =
    requireVerifier && !baseRoles.includes("verifier") ? [...baseRoles, "verifier"] : baseRoles;

  return {
    goal: rest,
    roles,
    requireVerifier: requireVerifier || roles.includes("verifier"),
  };
}

/**
 * Build a structured multi-agent swarm dispatch prompt using CodeWrench's
 * native thread orchestration tools and a dedicated Verifier stage.
 */
export function buildSwarmDispatchPrompt(command: ParsedSwarmCommand): string {
  const goal = command.goal.trim() || "Execute the current task using a coordinated agent swarm.";
  const roleLines = command.roles.map((role) => {
    const preset = SWARM_ROLE_PRESETS[role];
    return `- **${preset.label}**: ${preset.defaultInstructions}`;
  });

  return [
    "[Ad-Hoc Agent Swarm]",
    `Goal: ${goal}`,
    "",
    "Orchestration Protocol:",
    "1. Decompose the goal into clear, non-overlapping subtasks and spawn specialist child threads using `create_threads` (naming each thread with its role prefix, e.g. `[Architect] ...`, `[Implementer] ...`, `[Verifier] ...`).",
    "2. Dispatch work in parallel with `t3_thread_send` and track progress via `t3_thread_wait`.",
    command.requireVerifier
      ? "3. **Mandatory Independent Verifier Gate**: Before reporting completion, run a dedicated `[Verifier]` thread that independently inspects the changes, runs targeted typechecks/tests, and returns an explicit PASS/FAIL verdict with evidence."
      : "3. Synthesize worker outputs and verify targeted tests before reporting completion.",
    "4. Merge back approved changes or summarize findings clearly for the user.",
    "",
    "Swarm Roles:",
    ...roleLines,
  ].join("\n");
}

/**
 * Build a focused follow-up prompt to spawn a dedicated Verifier agent on the
 * current thread's work.
 */
export function buildVerifierFollowUpPrompt(threadTitle?: string | null): string {
  const subject = threadTitle?.trim() ? `for "${threadTitle.trim()}"` : "for the current changes";
  return [
    `Spawn a dedicated **[Verifier]** subagent thread ${subject} using \`create_threads\` and \`t3_thread_send\`.`,
    "Instruct the Verifier to independently audit the diff, check edge cases and repo conventions, run targeted typecheck/lint/tests, and report an explicit PASS or FAIL verdict with concrete evidence before we finalize.",
  ].join(" ");
}

export interface SwarmNodeInput {
  readonly id: string;
  readonly threadId: ThreadId | null;
  readonly parentId: string | null;
  readonly title: string;
  readonly roleHint?: string | null;
  readonly status: SwarmMemberStatus;
  readonly isRoot?: boolean;
}

export interface SwarmMemberNode {
  readonly id: string;
  readonly threadId: ThreadId | null;
  readonly parentId: string | null;
  readonly title: string;
  readonly role: SwarmRoleKind;
  readonly status: SwarmMemberStatus;
  readonly column: SwarmBoardColumnId;
  readonly depth: number;
}

export interface SwarmGraphEdge {
  readonly fromId: string;
  readonly toId: string;
  readonly kind: "delegates" | "verifies";
}

export interface SwarmBoardState {
  readonly members: ReadonlyArray<SwarmMemberNode>;
  readonly edges: ReadonlyArray<SwarmGraphEdge>;
  readonly columns: Readonly<Record<SwarmBoardColumnId, ReadonlyArray<SwarmMemberNode>>>;
  readonly verifierCount: number;
  readonly activeCount: number;
  readonly completedCount: number;
  readonly failedCount: number;
}

/**
 * Infer a swarm member's semantic role from its title or agent type hint.
 */
export function inferSwarmMemberRole(
  title: string,
  roleHint?: string | null,
  isRoot?: boolean,
): SwarmRoleKind {
  if (isRoot) return "lead";
  const combined = `${roleHint ?? ""} ${title}`.toLowerCase();
  if (/\b(verif|review|audit|qa-gate|checker)/.test(combined)) return "verifier";
  if (/\b(architect|plan|design|spec)\b/.test(combined)) return "architect";
  if (/\b(test|spec-runner|qa)\b/.test(combined)) return "tester";
  if (/\b(research|explore|survey|investigat)/.test(combined)) return "researcher";
  if (/\b(implement|build|code|fix|feature|frontend|backend)\b/.test(combined)) {
    return "implementer";
  }
  return "worker";
}

function columnForMember(role: SwarmRoleKind, status: SwarmMemberStatus): SwarmBoardColumnId {
  if (status === "completed" || status === "failed") return "done";
  if (role === "verifier") return "verification";
  if (status === "queued") return "queued";
  return "in_progress";
}

/**
 * Derive the Kanban Board columns, Members Roster, and Execution Dependency Graph
 * from a root thread and its child/subagent lineage.
 */
export function deriveSwarmBoardState(inputs: ReadonlyArray<SwarmNodeInput>): SwarmBoardState {
  const byId = new Map<string, SwarmNodeInput>();
  for (const input of inputs) {
    byId.set(input.id, input);
  }

  const depthCache = new Map<string, number>();
  const resolveDepth = (id: string, visiting = new Set<string>()): number => {
    const cached = depthCache.get(id);
    if (cached !== undefined) return cached;
    const node = byId.get(id);
    if (!node || !node.parentId || !byId.has(node.parentId) || visiting.has(id)) {
      depthCache.set(id, 0);
      return 0;
    }
    visiting.add(id);
    const depth = resolveDepth(node.parentId, visiting) + 1;
    depthCache.set(id, depth);
    return depth;
  };

  const members: SwarmMemberNode[] = inputs.map((input) => {
    const role = inferSwarmMemberRole(input.title, input.roleHint, input.isRoot);
    return {
      id: input.id,
      threadId: input.threadId,
      parentId: input.parentId,
      title: input.title,
      role,
      status: input.status,
      column: columnForMember(role, input.status),
      depth: resolveDepth(input.id),
    };
  });

  const memberById = new Map(members.map((member) => [member.id, member]));
  const edges: SwarmGraphEdge[] = [];
  for (const member of members) {
    if (member.parentId && memberById.has(member.parentId)) {
      edges.push({
        fromId: member.parentId,
        toId: member.id,
        kind: member.role === "verifier" ? "verifies" : "delegates",
      });
    }
  }

  const columns: Record<SwarmBoardColumnId, SwarmMemberNode[]> = {
    queued: [],
    in_progress: [],
    verification: [],
    done: [],
  };
  for (const member of members) {
    columns[member.column].push(member);
  }

  return {
    members,
    edges,
    columns,
    verifierCount: members.filter((m) => m.role === "verifier").length,
    activeCount: members.filter((m) => m.status === "running" || m.status === "waiting").length,
    completedCount: members.filter((m) => m.status === "completed").length,
    failedCount: members.filter((m) => m.status === "failed").length,
  };
}
