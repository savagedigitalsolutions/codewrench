/**
 * What the Director scout looks for, as pure functions from plain views of the world to findings.
 * The service reads the world (conversations, pull requests, schedules, providers, goals, probes)
 * and maps it to these views, so every rule here is tested without a server.
 *
 * Specs are written so the kernel's hard-stop screen passes ordinary work (tested): the work
 * names no client send, purchase, secret, delete or price change. Where a problem's own title
 * reads like one, the item asks Owner first, which is the screen doing its job.
 */
import * as NodeCrypto from "node:crypto";

import type {
  DirectorBoard,
  DirectorPriority,
  OrchestrationV2ThreadShell,
  ProjectId,
} from "@t3tools/contracts";

import { canStart, type StartFacts, workCategory } from "./BackgroundAllocation.ts";
import { isClaudeOnlyLane } from "./ClaudeOnlyLanes.ts";
import { iso } from "./DirectorDecide.ts";
import type { ScoutFinding, ScoutScan, ScoutSource } from "./ScoutReconcile.ts";
import { clipLine as clip, providerCard } from "./ScoutProviderCard.ts";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

const ok = (
  source: ScoutSource,
  scope: string,
  findings: ReadonlyArray<ScoutFinding>,
): ScoutScan & { readonly ok: true } => ({ source, scope, ok: true, findings });

// ---------------------------------------------------------------------------------------------
// Conversations that stopped mid-task

/** Canonical IDs survive detached workers and archived or missing agent records. */
export const isPrivateScoutThread = (
  id: string | null | undefined,
  privateGoal: (id: string) => boolean = isClaudeOnlyLane,
) => {
  if (!id) return false;
  if (id.startsWith("agent:")) return isClaudeOnlyLane(id.slice("agent:".length));
  if (id.startsWith("director-planner:")) {
    const owner = id.slice("director-planner:".length);
    for (let end = owner.indexOf(":"); end !== -1; end = owner.indexOf(":", end + 1))
      if (isClaudeOnlyLane(owner.slice(0, end))) return true;
    return isClaudeOnlyLane(owner);
  }
  const wake = /^director-worker:wake:agent-goal:(.+):[0-9]+:(?:manual|scheduled)$/.exec(id);
  return wake !== null && privateGoal(wake[1]!);
};

export interface ScoutThreadView {
  readonly id: string;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly createdBy: "user" | "agent" | "system";
  readonly lineage?: OrchestrationV2ThreadShell["lineage"];
  readonly subagent: boolean;
  readonly directorWorker: boolean;
  /** Archived, deleted, settled or snoozed: put away by someone. */
  readonly putAway: boolean;
  readonly status: string;
  /** Its latest run was cancelled by a server restart and nothing resumed it. */
  readonly stoppedByRestart: boolean;
  readonly activeRun: boolean;
  readonly latestRunId: string | null;
  readonly latestRunCompletedAt: number | null;
  readonly latestUserMessageAt: number | null;
  readonly lastError: string | null;
  readonly lastErrorClass: string | null;
  /** A usage limit that resumes the conversation by itself. */
  readonly autoResumes: boolean;
  /** Its latest run ending, its latest message, or any other change, whichever is newest. */
  readonly lastActivityAt: number | null;
  readonly pullRequests: ReadonlyArray<ScoutPullRequestLink>;
}

export interface ScoutPullRequestLink {
  readonly url: string;
  readonly repository: string;
  readonly number: number;
  /** The host's last update as the link last saw it; null before the link was synced. */
  readonly lastKnownUpdatedAt: number | null;
}

/** A conversation stopped this long ago is still worth picking up; older ones are history. */
const STOPPED_MIN_MS = 30 * 60_000;
const STOPPED_MAX_MS = 3 * DAY;

/**
 * Conversations an agent or a schedule started whose last run failed, was interrupted or was cut
 * off by a server restart, and that nobody picked up. the owner's own conversations show their failure on his screen already;
 * helpers report to the conversation that started them.
 */
export const stoppedThreadFindings = (
  threads: ReadonlyArray<ScoutThreadView>,
  now: number,
): ScoutScan => {
  const findings: ScoutFinding[] = [];
  for (const thread of threads) {
    if (isPrivateScoutThread(thread.id)) continue;
    if (thread.createdBy === "user" || thread.subagent || thread.directorWorker) continue;
    if (thread.putAway || thread.activeRun || thread.autoResumes) continue;
    if (thread.status !== "failed" && thread.status !== "interrupted" && !thread.stoppedByRestart)
      continue;
    if (thread.lastErrorClass === "usage_limit") continue;
    const stoppedAt = thread.latestRunCompletedAt;
    if (stoppedAt === null || now - stoppedAt < STOPPED_MIN_MS || now - stoppedAt > STOPPED_MAX_MS)
      continue;
    const key = `thread:${thread.id}:stopped`;
    const title = clip(thread.title || "Untitled conversation", 90);
    findings.push({
      key,
      source: "threads",
      scope: "threads:conversations",
      fingerprint: thread.latestRunId ?? String(stoppedAt),
      title: `Pick up a stopped conversation: ${title}`,
      spec: [
        `The conversation "${title}" (thread ${thread.id}) stopped before it finished. Its last run ${thread.stoppedByRestart ? "was cut off by a server restart" : thread.status} at ${iso(stoppedAt)}${thread.lastError ? `, with this problem: ${clip(thread.lastError, 300)}` : ""}.`,
        "",
        "1. Read it with t3_thread_read and work out what it was doing, what is left, and why it stopped.",
        "2. If its work is finished, or no longer needed, settle it with t3_thread_organize (action settle) and say why in evidence_submit.",
        "3. If work is left and it stopped for a technical reason (a provider error, an interruption, a server restart), finish the remaining work yourself, following what it already decided, then settle it.",
        '4. If it waits on a decision only Owner can make, call evidence_submit with needsOwner set to that one question and choices (2 to 4 short answers in Title Case, such as "Signed In", "Skip It"), and leave it as it is.',
        "Keep to the work it was doing; do not start anything new.",
      ].join("\n"),
      acceptance: [{ kind: "source_cleared", target: key }],
      priority: "normal",
      expectedMinutes: 30,
      jobKind: "build",
      projectId: thread.projectId,
    });
  }
  return ok("threads", "threads:conversations", findings);
};

/**
 * Many conversations failing for the same reason within an hour: a provider or server problem,
 * not one task's.
 */
export const failureSpikeFindings = (
  threads: ReadonlyArray<ScoutThreadView>,
  now: number,
  threshold = 5,
): ScoutScan => {
  const byClass = new Map<string, ScoutThreadView[]>();
  for (const thread of threads) {
    if (isPrivateScoutThread(thread.id)) continue;
    if (thread.status !== "failed" || thread.latestRunCompletedAt === null) continue;
    if (now - thread.latestRunCompletedAt > HOUR) continue;
    const failureClass = thread.lastErrorClass ?? "unknown";
    if (failureClass === "usage_limit") continue;
    byClass.set(failureClass, [...(byClass.get(failureClass) ?? []), thread]);
  }
  const findings: ScoutFinding[] = [];
  for (const [failureClass, failing] of byClass) {
    if (failing.length < threshold) continue;
    const key = `health:failure-spike:${failureClass}`;
    const examples = failing
      .slice(0, 5)
      .map(
        (thread) =>
          `- ${thread.id} "${clip(thread.title, 60)}": ${clip(thread.lastError ?? "no detail", 160)}`,
      );
    findings.push({
      key,
      source: "health",
      scope: "health:failure-spike",
      fingerprint: failureClass,
      title: `${failing.length} conversations failed in the last hour (${failureClass.replaceAll("_", " ")})`,
      spec: [
        `${failing.length} conversations failed within an hour with the same kind of problem (${failureClass}). Examples:`,
        ...examples,
        "",
        "Find the shared cause (a provider outage, a broken model setting, a server problem) from the conversations and the server's logs.",
        'Fix it if it is ours to fix and prove it with a passing check; if it is a provider outage or needs Owner\'s sign-in, call evidence_submit with needsOwner set to the one thing he must do and choices (2 to 4 short answers in Title Case, such as "Signed In", "Skip It").',
      ].join("\n"),
      acceptance: [{ kind: "source_cleared", target: key }],
      priority: "high",
      expectedMinutes: 30,
      jobKind: "build",
    });
  }
  return ok("health", "health:failure-spike", findings);
};

// ---------------------------------------------------------------------------------------------
// Pull requests

export interface ScoutPullRequestView {
  readonly url: string;
  readonly repository: string;
  readonly number: number;
  readonly title: string;
  readonly state: "open" | "closed" | "merged";
  readonly isDraft: boolean;
  readonly checks: "passing" | "failing" | "pending" | "none";
  readonly mergeable: "mergeable" | "conflicting" | "unknown";
  readonly labels: ReadonlyArray<string>;
  readonly updatedAt: number;
  /** The conversations it is linked to; one still working on it means hands off. */
  readonly threads: ReadonlyArray<{
    readonly id: string;
    readonly projectId: ProjectId;
    readonly activeRun: boolean;
    readonly lastActivityAt: number | null;
  }>;
}

/** Labels that say someone owns the next step. */
const HANDS_OFF_LABELS = new Set(["needs-owner", "agent-running", "do-not-merge", "hold", "wip"]);
const PR_RECENT_MS = 7 * DAY;
/** Its own conversation gets this long to finish it before the Director steps in. */
const PR_QUIET_MS = 2 * HOUR;

export type PullRequestProblem = "checks_failing" | "conflicting" | "ready";

const pullRequestProblem = (pr: ScoutPullRequestView, now: number): PullRequestProblem | null => {
  if (pr.state !== "open" || pr.isDraft) return null;
  if (pr.labels.some((label) => HANDS_OFF_LABELS.has(label.toLowerCase()))) return null;
  if (now - pr.updatedAt > PR_RECENT_MS || now - pr.updatedAt < PR_QUIET_MS) return null;
  if (pr.threads.some((thread) => thread.activeRun)) return null;
  const lastActivity = Math.max(0, ...pr.threads.map((thread) => thread.lastActivityAt ?? 0));
  if (now - lastActivity < PR_QUIET_MS) return null;
  if (pr.checks === "failing") return "checks_failing";
  if (pr.mergeable === "conflicting") return "conflicting";
  if (pr.checks === "passing" && pr.mergeable === "mergeable") return "ready";
  return null;
};

const PR_WORK: Record<PullRequestProblem, { title: string; steps: ReadonlyArray<string> }> = {
  checks_failing: {
    title: "Fix failing checks on",
    steps: [
      "Its checks fail. Open its branch in a new worktree (git worktree add), find why each failing check fails (gh pr checks, the job logs), fix the cause in the code or the test, and push to the same branch. Never skip or disable a check.",
    ],
  },
  conflicting: {
    title: "Bring up to date",
    steps: [
      "It conflicts with its base branch. Open its branch in a new worktree (git worktree add), merge the base branch in, resolve the conflicts keeping both sides' intent, run the affected tests, and push to the same branch.",
    ],
  },
  ready: {
    title: "Finish",
    steps: ["Its checks pass and it can merge, but nobody finished it."],
  },
};

/**
 * Pull requests linked to conversations that stalled: green and left unmerged, failing checks,
 * or conflicting. The item ends with `scripts/thread finish`, which merges green work and parks
 * owner decisions for Owner on its own.
 */
export const pullRequestFindings = (
  prs: ReadonlyArray<ScoutPullRequestView>,
  now: number,
  /** Linked pull requests the host could not answer for: neither found nor gone. */
  unreadable: ReadonlyArray<string> = [],
): ScoutScan => {
  const findings: ScoutFinding[] = [];
  for (const pr of prs) {
    const problem = pullRequestProblem(pr, now);
    if (problem === null) continue;
    const name = `${pr.repository}#${pr.number}`;
    const key = `pr:${pr.url}`;
    const work = PR_WORK[problem];
    findings.push({
      key,
      source: "threads",
      scope: "threads:pull-requests",
      fingerprint: problem,
      title: `${work.title} ${name}: ${clip(pr.title, 80)}`,
      spec: [
        `Pull request ${pr.url} ("${clip(pr.title, 120)}") stalled: no conversation has worked on it for ${Math.round((now - Math.max(pr.updatedAt, ...pr.threads.map((t) => t.lastActivityAt ?? 0))) / HOUR)} hours.`,
        `Linked conversations: ${pr.threads.map((thread) => thread.id).join(", ") || "none"}. Read the latest one with t3_thread_read first, so you follow what it decided.`,
        "",
        ...work.steps,
        `Then finish it with \`~/github/claude-config/scripts/thread finish ${pr.url}\`: it updates the branch, waits for green checks and merges.`,
        'If it parks the pull request for Owner, or the work needs a decision only he can make, call evidence_submit with needsOwner set to that one question and choices (2 to 4 short answers in Title Case, such as "Signed In", "Skip It").',
      ].join("\n"),
      acceptance: [{ kind: "pr_merged", target: pr.url }],
      priority: problem === "ready" ? "normal" : "low",
      expectedMinutes: problem === "ready" ? 30 : 45,
      jobKind: "build",
      projectId: pr.threads[0]?.projectId ?? null,
    });
  }
  return {
    ...ok("threads", "threads:pull-requests", findings),
    unknownKeys: unreadable.map((url) => `pr:${url}`),
  };
};

/** GitHub's check rollup state in the board's words. */
const rollupState = (state: string | null | undefined): ScoutPullRequestView["checks"] => {
  switch ((state ?? "").toUpperCase()) {
    case "SUCCESS":
      return "passing";
    case "FAILURE":
    case "ERROR":
      return "failing";
    case "PENDING":
    case "EXPECTED":
      return "pending";
    default:
      return "none";
  }
};

const GITHUB_PR_URL = /^https:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d+)/;

/**
 * One GraphQL request for many pull requests. Only the rollup's overall state is asked for:
 * a token without the Checks permission can read that, but not the single checks.
 */
export const pullRequestQuery = (urls: ReadonlyArray<string>) => {
  const parts: string[] = [];
  urls.forEach((url, index) => {
    const match = GITHUB_PR_URL.exec(url);
    if (match === null) return;
    parts.push(
      `p${index}: repository(owner: "${match[1]}", name: "${match[2]}") { pullRequest(number: ${match[3]}) { state isDraft title updatedAt mergeable labels(first: 20) { nodes { name } } commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } } }`,
    );
  });
  return parts.length === 0 ? null : `query { ${parts.join(" ")} }`;
};

export interface GitHubPullRequestFacts {
  readonly state: ScoutPullRequestView["state"];
  readonly isDraft: boolean;
  readonly title: string;
  readonly updatedAt: number;
  readonly mergeable: ScoutPullRequestView["mergeable"];
  readonly labels: ReadonlyArray<string>;
  readonly checks: ScoutPullRequestView["checks"];
}

/** The answer to `pullRequestQuery`, by URL; a pull request it could not read is left out. */
export const parsePullRequestAnswer = (
  urls: ReadonlyArray<string>,
  answer: unknown,
): ReadonlyMap<string, GitHubPullRequestFacts> => {
  const facts = new Map<string, GitHubPullRequestFacts>();
  const data =
    typeof answer === "object" && answer !== null
      ? ((answer as { data?: Record<string, unknown> }).data ?? null)
      : null;
  if (data === null || typeof data !== "object") return facts;
  urls.forEach((url, index) => {
    const repository = data[`p${index}`] as { pullRequest?: unknown } | null | undefined;
    const pr = repository?.pullRequest as
      | {
          state?: string;
          isDraft?: boolean;
          title?: string;
          updatedAt?: string;
          mergeable?: string;
          labels?: { nodes?: Array<{ name?: string } | null> };
          commits?: {
            nodes?: Array<{ commit?: { statusCheckRollup?: { state?: string } | null } } | null>;
          };
        }
      | null
      | undefined;
    if (!pr || typeof pr.state !== "string" || typeof pr.updatedAt !== "string") return;
    const updatedAt = Date.parse(pr.updatedAt);
    if (Number.isNaN(updatedAt)) return;
    facts.set(url, {
      state: pr.state === "MERGED" ? "merged" : pr.state === "CLOSED" ? "closed" : "open",
      isDraft: pr.isDraft === true,
      title: pr.title ?? url,
      updatedAt,
      mergeable:
        pr.mergeable === "MERGEABLE"
          ? "mergeable"
          : pr.mergeable === "CONFLICTING"
            ? "conflicting"
            : "unknown",
      labels: (pr.labels?.nodes ?? []).flatMap((node) => (node?.name ? [node.name] : [])),
      checks: rollupState(pr.commits?.nodes?.at(-1)?.commit?.statusCheckRollup?.state),
    });
  });
  return facts;
};

/** Open pull requests parked for Owner, counted for the digest; they already wait on him. */
export const pullRequestsWaitingOnOwner = (prs: ReadonlyArray<ScoutPullRequestView>) =>
  prs.filter(
    (pr) => pr.state === "open" && pr.labels.some((label) => label.toLowerCase() === "needs-owner"),
  );

// ---------------------------------------------------------------------------------------------
// Agent-state next steps nobody picked up

export interface ScoutAgentStateEntry {
  /** File name without `.md`, `<seat>--<project>`. */
  readonly name: string;
  readonly project: string;
  readonly updatedAt: number;
  readonly current: string;
  readonly handover: string | null;
}

const AGENT_STATE_STALE_MS = DAY;
const AGENT_STATE_MAX_MS = 7 * DAY;
/** Entries that say they are finished, parked for Owner, or already picked up by the Director. */
const AGENT_STATE_SETTLED =
  /^(done|finished|closed|complete|completed|merged|shipped|parked|superseded|retired)\b|\[director\]/i;
/** An explicit step an agent could take next; "waiting" or "blocked" is not one. */
const AGENT_STATE_OPEN = /\b(next( steps?)?:|todo:?|to do:|remaining:|still to do|left to do)/i;
/** Entries waiting on Owner or someone else: picking them up would only ask him again. */
const AGENT_STATE_WAITING =
  /\b(needs[- ]owner|owner (to|still|must|needs|has to|should)|waiting (on|for) owner|owner's (call|decision|answer|ok)|awaiting)\b/i;

/**
 * Work in flight that stopped being updated: an entry a day to a week old that still lists open
 * work and no conversation for it ran since. The worker finishes the step or records that it is
 * done, so the entry does not come back.
 */
export const agentStateFindings = (
  entries: ReadonlyArray<ScoutAgentStateEntry>,
  /** This seat's name: other seats' entries are their own work. Null reads none. */
  seat: string | null,
  now: number,
): ScoutScan => {
  const findings: ScoutFinding[] = [];
  for (const entry of entries) {
    if (seat === null || !entry.name.startsWith(`${seat}--`)) continue;
    const age = now - entry.updatedAt;
    if (age < AGENT_STATE_STALE_MS || age > AGENT_STATE_MAX_MS) continue;
    if (AGENT_STATE_SETTLED.test(entry.current.trim())) continue;
    if (!AGENT_STATE_OPEN.test(entry.current) || AGENT_STATE_WAITING.test(entry.current)) continue;
    const key = `agent-state:${entry.name}`;
    findings.push({
      key,
      source: "threads",
      scope: "threads:agent-state",
      project: entry.project,
      fingerprint: String(entry.updatedAt),
      title: `Pick up unfinished work: ${clip(entry.project, 80)}`,
      spec: [
        // The entry's own words stay in the file: quoted here they could read as an instruction.
        `The agent-state entry knowledge-base/agent-state/${entry.name}.md was last updated ${Math.round(age / HOUR)} hours ago and still names a next step nobody took.`,
        ...(entry.handover ? [`Its handover: ${entry.handover}`] : []),
        "",
        "Read the entry, the handover and the conversation it names, then check what is really left (open pull requests, the plan file, the knowledge base).",
        "If something is left that an agent can do, do the next step. If it is all finished, or it waits on Owner, say which.",
        `Either way, record the outcome with \`~/github/claude-config/scripts/agent-state set ${entry.project} "<done: ... | parked: <the question for Owner> | next: ...> [director]"\`, keeping the handover path, so the entry says where it stands.`,
        'If it waits on a decision only Owner can make, also call evidence_submit with needsOwner set to that question and choices (2 to 4 short answers in Title Case, such as "Signed In", "Skip It").',
      ].join("\n"),
      acceptance: [{ kind: "source_cleared", target: key }],
      priority: "low",
      expectedMinutes: 30,
      jobKind: "build",
    });
  }
  return ok("threads", "threads:agent-state", findings);
};

/** Reads one agent-state file; null for anything that is not an entry. */
export const parseAgentStateEntry = (name: string, text: string): ScoutAgentStateEntry | null => {
  const heading = /^# (.+?) on (.+)$/m.exec(text);
  const field = (label: string) =>
    new RegExp(`^- ${label}: (.*)$`, "m").exec(text)?.[1]?.trim() ?? null;
  const updated = field("updated");
  const current = field("current");
  if (heading === null || updated === null || current === null) return null;
  const updatedAt = Date.parse(updated);
  if (Number.isNaN(updatedAt)) return null;
  return {
    name,
    project: heading[1]!.trim(),
    updatedAt,
    current,
    handover: field("handover"),
  };
};

// ---------------------------------------------------------------------------------------------
// Health: schedules and providers

export interface ScoutScheduleView {
  readonly id: string;
  readonly title: string;
  readonly enabled: boolean;
  readonly lastRunStatus: string;
  readonly lastRunAt: number | null;
  readonly lastRunError: string | null;
  readonly projectId: ProjectId | null;
  readonly threadId: string | null;
  readonly runThreadId?: string | null | undefined;
}

/** The morning brief and goal check-ins are reported by their own features. */
const isOwnFeatureTask = (id: string) =>
  id.startsWith("agent-goal:") || id === "agent-brief" || id.includes("agent-brief");

export const scheduleFindings = (tasks: ReadonlyArray<ScoutScheduleView>): ScoutScan => {
  const findings: ScoutFinding[] = [];
  for (const task of tasks) {
    if (!task.enabled || isOwnFeatureTask(task.id)) continue;
    if (isPrivateScoutThread(task.threadId) || isPrivateScoutThread(task.runThreadId)) continue;
    if (task.lastRunStatus !== "failed" && task.lastRunStatus !== "blocked") continue;
    const key = `schedule:${task.id}`;
    findings.push({
      key,
      source: "health",
      scope: "health:schedules",
      fingerprint: `${task.lastRunStatus}:${task.lastRunAt ?? ""}`,
      title: `Scheduled task ${task.lastRunStatus === "failed" ? "failed" : "is stuck"}: ${clip(task.title, 90)}`,
      spec: [
        `The scheduled task "${clip(task.title, 120)}" (${task.id}) ${task.lastRunStatus === "failed" ? "failed on its last run" : "is blocked and cannot run"}${task.lastRunAt ? ` (${iso(task.lastRunAt)})` : ""}.`,
        ...(task.lastRunError ? [`Its last problem: ${clip(task.lastRunError, 400)}`] : []),
        ...(task.threadId
          ? [
              `Its runs happen in conversation ${task.threadId}; read the last one with t3_thread_read.`,
            ]
          : []),
        "",
        "Find why it failed and fix the cause (a broken script, a missing file, a changed page, a bad setting), with a check that proves the fix.",
        "The task runs again on its own schedule; you do not run or change the schedule.",
        'If the fix needs Owner (a sign-in, a key, a decision), call evidence_submit with needsOwner set to the one thing he must do and choices (2 to 4 short answers in Title Case, such as "Signed In", "Skip It").',
      ].join("\n"),
      acceptance: [{ kind: "source_cleared", target: key }],
      priority: "normal",
      expectedMinutes: 30,
      jobKind: "build",
      projectId: task.projectId,
    });
  }
  return ok("health", "health:schedules", findings);
};

export interface ScoutProviderView {
  readonly instanceId: string;
  readonly enabled: boolean;
  readonly status: string;
  readonly authStatus: string;
  readonly message: string | null;
  /** False when excluded from Auto-Pilot and referenced by no active agent. */
  readonly inUse?: boolean;
}

export const providerFindings = (providers: ReadonlyArray<ScoutProviderView>): ScoutScan => {
  const findings: ScoutFinding[] = [];
  for (const provider of providers) {
    if (!provider.enabled || provider.inUse === false) continue;
    const signedOut = provider.authStatus === "unauthenticated";
    if (provider.status !== "error" && !signedOut) continue;
    const key = `provider:${provider.instanceId}`;
    findings.push({
      key,
      source: "health",
      scope: "health:providers",
      fingerprint: signedOut ? "signed-out" : `error:${clip(provider.message ?? "", 80)}`,
      ...providerCard({ instanceId: provider.instanceId, signedOut, message: provider.message }),
      acceptance: [{ kind: "source_cleared", target: key }],
      priority: "urgent",
      expectedMinutes: 30,
      jobKind: "build",
    });
  }
  return ok("health", "health:providers", findings);
};

// ---------------------------------------------------------------------------------------------
// Probes: small programs outside the server that report problems only they can see

/**
 * One line of a probe's output. A probe prints one JSON object per problem and exits 0; any
 * other exit means it could not look, which changes nothing.
 */
export interface ScoutProbeLine {
  readonly id: string;
  readonly title: string;
  readonly detail?: string;
  readonly fingerprint?: string;
  readonly priority?: DirectorPriority;
  /** Leads: who is waiting, for the title. */
  readonly name?: string;
  /** Reference link for the worker (never used as an HTTP acceptance gate). */
  readonly link?: string;
  /** Leads: opt into a second independent LLM review item (high-stakes disputes/complaints). */
  readonly review?: boolean;
  /** A page that should answer 200 once the problem is fixed. */
  readonly url?: string;
}

const PRIORITIES = new Set(["low", "normal", "high", "urgent"]);
const PROBE_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@#-]{0,199}$/;

export const parseProbeOutput = (stdout: string): ReadonlyArray<ScoutProbeLine> => {
  const lines: ScoutProbeLine[] = [];
  for (const raw of stdout.split("\n")) {
    const text = raw.trim();
    if (!text.startsWith("{")) continue;
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      continue;
    }
    if (typeof value !== "object" || value === null) continue;
    const record = value as Record<string, unknown>;
    const id = typeof record.id === "string" ? record.id.trim() : "";
    const title = typeof record.title === "string" ? record.title.trim() : "";
    if (!PROBE_ID.test(id) || title.length === 0) continue;
    const text_ = (field: string) =>
      typeof record[field] === "string" && (record[field] as string).trim().length > 0
        ? (record[field] as string).trim()
        : undefined;
    const priority = text_("priority");
    lines.push({
      id,
      title,
      ...(text_("detail") ? { detail: text_("detail")! } : {}),
      ...(text_("fingerprint") ? { fingerprint: text_("fingerprint")! } : {}),
      ...(priority && PRIORITIES.has(priority) ? { priority: priority as DirectorPriority } : {}),
      ...(text_("name") ? { name: text_("name")! } : {}),
      ...(text_("link") ? { link: text_("link")! } : {}),
      ...(record.review === true ? { review: true } : {}),
      ...(text_("url") ? { url: text_("url")! } : {}),
    });
  }
  return lines;
};

const isGitHubUrl = (value: string): boolean => {
  try {
    const hostname = new URL(value).hostname.toLowerCase();
    return hostname === "github.com" || hostname.endsWith(".github.com");
  } catch {
    return false;
  }
};

/** A health probe's problem: fix it and prove it. */
export const healthProbeFinding = (probe: string, line: ScoutProbeLine): ScoutFinding => {
  const key = `probe:${probe}:${line.id}`;
  const gitHubUrl = line.url !== undefined && isGitHubUrl(line.url) ? line.url : undefined;
  const referenceLinks = [
    ...(line.link !== undefined ? [line.link] : []),
    ...(gitHubUrl !== undefined && gitHubUrl !== line.link ? [gitHubUrl] : []),
  ];
  return {
    key,
    source: "health",
    scope: `health:probe:${probe}`,
    fingerprint: line.fingerprint ?? line.title,
    title: clip(line.title, 140),
    spec: [
      `The health check "${probe}" found a problem: ${clip(line.title, 200)}.`,
      ...(line.detail ? [clip(line.detail, 1200)] : []),
      ...referenceLinks.map((link) => `Reference: ${link}`),
      "",
      "Find the cause and fix it, then prove the fix with a check that passes now (the page answers, the job runs, the alert clears).",
      'If fixing it needs Owner (a sign-in, a key, a payment, a decision), call evidence_submit with needsOwner set to the one thing he must do and choices (2 to 4 short answers in Title Case, such as "Signed In", "Skip It").',
    ].join("\n"),
    acceptance: [
      ...(line.url !== undefined && gitHubUrl === undefined
        ? [{ kind: "url" as const, target: line.url }]
        : []),
      { kind: "source_cleared", target: key },
    ],
    priority: line.priority ?? "normal",
    expectedMinutes: 30,
    jobKind: "build",
  };
};

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** A reopened question needs fresh evidence even if its wording has not changed. */
export const leadDraftFolder = (
  draftsDir: string,
  key: string,
  fingerprint: string,
  scanTime: number,
) => {
  const digest = NodeCrypto.createHash("sha256")
    .update(JSON.stringify([key, fingerprint, scanTime]))
    .digest("hex");
  return `${draftsDir}/${key.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 120)}-${digest.slice(0, 12)}`;
};

/** Writer evidence is the staged text and its source record, ready for fresh review. */
export const leadDraftCheck = (folder: string) =>
  [
    `d=${shellQuote(folder)}`,
    `test -s "$d/draft.txt" || { echo "No draft body at $d/draft.txt." >&2; exit 1; }`,
    `grep -Eq '^Draft location: .+' "$d/record.md" || { echo "Missing draft location." >&2; exit 1; }`,
    `grep -Eq '^Source: .+' "$d/record.md" || { echo "Missing sourced facts." >&2; exit 1; }`,
    `email-voice-lint --client "$d/draft.txt"`,
  ].join("; ");

export const leadProbeFinding = (
  probe: string,
  line: ScoutProbeLine,
  stateDir: string,
  scanTime: number,
): ScoutFinding => {
  const key = `lead:${probe}:${line.id}`;
  const who = clip(line.name ?? line.title, 60);
  const fingerprint = line.fingerprint ?? line.title;
  const folder = leadDraftFolder(`${stateDir}/director-drafts`, key, fingerprint, scanTime);
  return {
    key,
    source: "leads",
    scope: `leads:probe:${probe}`,
    fingerprint,
    title: `Draft a reply for ${who}`,
    spec: [
      `${who} is waiting for an answer (${clip(line.title, 200)}).${line.link ? ` Conversation: ${line.link}` : ""}`,
      ...(line.detail ? [clip(line.detail, 1200)] : []),
      "",
      "Research it first: read the whole conversation, the lead or project record, and what was promised before.",
      "Then draft the reply with the human-email or missive-draft skill so it carries the official signature, or as a pending draft on the portal conversation. Every fact in it needs a source: the person's own words, a human-confirmed CRM field, or pricing_packages. State no detail they did not give.",
      "Do not send it. LLM-written client copy stays a draft until Owner sends it; this is not an approved automation.",
      "",
      `In ${folder}, save the exact candidate text in draft.txt. In record.md write "Draft location: <the portal conversation or Missive draft>" and a "Source: <fact and its source>" line for each fact. Include the original conversation as a source.`,
      line.review
        ? "Submit the folder for fresh review. Leave the draft pending for human approval."
        : "Run the folder check and leave the draft pending for human approval in the portal queue.",
    ].join("\n"),
    acceptance: [{ kind: "command", target: leadDraftCheck(folder), cwd: stateDir }],
    ...(line.review
      ? {
          review: {
            title: `Review the reply draft for ${who}`,
            spec: [
              `Review ${folder}/draft.txt in a fresh thread using the original conversation${line.link ? ` (${line.link})` : " identified in record.md"}, the sources listed in record.md and the applicable company fact sheet. Do not consult the writer's reasoning.`,
              "Follow ~/github/claude-config/org/playbooks/review-gate.md for client replies. Check that every question is answered and trace every fact to the person's own words, a human-confirmed CRM field, or pricing_packages.",
              `Run email-voice-lint --client on ${folder}/draft.txt yourself. Fail the review if any check fails.`,
              `Write only "Verdict: Pass" or "Verdict: Fail" on line 1 of ${folder}/review.md, with no other text in the file. Leave draft.txt and record.md unchanged. Do not send the draft.`,
              "Submit each check and its output as evidence. On failure, identify each issue and its source and return it to the writer's lane as a new item.",
            ].join("\n"),
            acceptance: [
              {
                kind: "command",
                cwd: stateDir,
                target: `d=${shellQuote(folder)}; case "$(cat "$d/review.md")" in 'Verdict: Pass') email-voice-lint --client "$d/draft.txt" ;; 'Verdict: Fail') exit 0 ;; *) exit 1 ;; esac`,
              },
            ],
            expectedMinutes: 25,
          },
        }
      : {}),
    priority: line.priority ?? "high",
    expectedMinutes: 30,
    jobKind: "copy",
  };
};

// ---------------------------------------------------------------------------------------------
// Goals

export interface ScoutGoalView {
  readonly id: string;
  readonly agentId: string;
  readonly agentName: string;
  readonly title: string;
  readonly outcome: string;
  readonly status: "active" | "paused" | "done";
  readonly pausedReason: string | null;
  /** When the goal's own check-in last ran, if it runs on a schedule. */
  readonly lastRunAt: number | null;
  /** When its schedule next wakes it; null when it has no enabled schedule. */
  readonly nextRunAt?: number | null;
  /** Whether its schedule is switched on; null when it has no schedule. */
  readonly scheduleEnabled?: boolean | null;
  /** How its schedule's last wake ended (`failed`, `blocked`, `succeeded`, ...); null without one. */
  readonly lastRunStatus?: string | null;
  /** Its check-ins that wait for the owner's answer; at the limit the goal pauses itself. */
  readonly pendingReviews?: number;
  readonly lastCheckIn: { readonly at: number; readonly summary: string } | null;
}

export interface ScoutGoalInitiative {
  readonly goalId: string;
  readonly title: string;
  readonly detail: string;
  readonly status: "active" | "paused" | "done" | "cancelled";
}

export const isPrivateScoutGoal = (goal: Pick<ScoutGoalView, "id" | "agentId">) =>
  isClaudeOnlyLane(goal.agentId) || isClaudeOnlyLane(goal.id);

/** Shared goals become outcomes on the board, in step with their status. */
export const goalInitiatives = (
  goals: ReadonlyArray<ScoutGoalView>,
): ReadonlyArray<ScoutGoalInitiative> =>
  goals
    .filter((goal) => !isPrivateScoutGoal(goal))
    .map((goal) => ({
      goalId: goal.id,
      title: clip(goal.title, 200),
      detail: [
        `${goal.agentName}'s goal: ${clip(goal.outcome || goal.title, 2000)}`,
        "Break it into steps, each with one agent and checkable evidence. Report progress in the goal's check-ins.",
      ].join("\n\n"),
      status: goal.status,
    }));

/** Rolling cooldown between proactive goal-replenishment planner asks (4 hours). */
export const GOAL_REPLAN_COOLDOWN_MS = 4 * 60 * 60_000;

/**
 * Active goals whose outcome has no active (queued/running/verifying) work: the Director plans
 * their next steps on a rolling cooldown (default 4 hours). The planner gives every step its own
 * checkable evidence, so nothing waits on the owner's OK just for being a goal. A goal whose own
 * check-in ran inside the cooldown window is being worked already.
 */
export const goalsNeedingSteps = (
  goals: ReadonlyArray<ScoutGoalView>,
  openItemsByGoal: ReadonlyMap<string, number>,
  askedRecently: ReadonlySet<string>,
  now: number,
  cooldownMs: number = GOAL_REPLAN_COOLDOWN_MS,
): ReadonlyArray<ScoutGoalView> =>
  goals.filter(
    (goal) =>
      !isPrivateScoutGoal(goal) &&
      goal.status === "active" &&
      (openItemsByGoal.get(goal.id) ?? 0) === 0 &&
      !askedRecently.has(goal.id) &&
      (goal.lastRunAt === null || now - goal.lastRunAt >= cooldownMs),
  );

export const goalPlannerAsk = (goal: ScoutGoalView, initiativeId: string) => {
  if (isPrivateScoutGoal(goal)) return null;
  return [
    `Director scout: the goal "${clip(goal.title, 120)}" (${goal.agentName}, goal ${goal.id}) has no open work on its outcome ${initiativeId}.`,
    `Outcome wanted: ${clip(goal.outcome || goal.title, 1500)}`,
    ...(goal.lastCheckIn
      ? [`Last progress (${iso(goal.lastCheckIn.at)}): ${clip(goal.lastCheckIn.summary, 600)}`]
      : ["No progress has been reported yet."]),
    "",
    "Plan today's next steps: add one to three items to that outcome with item_create, each with one agent, its jobKind and evidence code can check. If the goal is reached, or only Owner can move it, say so with escalate on the outcome's last item or in your reply.",
  ].join("\n");
};

/** A sales department is asked for its next revenue item at most once in this long. */
export const REVENUE_SUPPLY_COOLDOWN_MS = 24 * 60 * 60_000;

const isSalesDepartment = (agentId: string) =>
  agentId.startsWith("org:") && agentId.includes("sales");

type RevenueBoard = Pick<DirectorBoard, "items" | "initiatives" | "lanes">;

/** The revenue items on the board, each with the department whose outcome it sits under. */
const revenueItems = (board: RevenueBoard, goals: ReadonlyArray<ScoutGoalView>) => {
  const owners = new Map(goals.map((goal) => [goal.id, goal.agentId]));
  const outcomes = new Map(
    board.initiatives.map((i) => [i.id, i.goalId === null ? undefined : owners.get(i.goalId)]),
  );
  return board.items.flatMap((item) => {
    const outcomeOwner =
      item.initiativeId === null ? undefined : (outcomes.get(item.initiativeId) ?? undefined);
    const category = workCategory({
      lane: item.laneAgentId,
      kind: item.jobKind,
      outcomeOwner,
      checksWork: item.dependsOn.length > 0,
    });
    return category === "revenue" ? [{ item, outcomeOwner }] : [];
  });
};

/** True when the kernel would start some sales or marketing item as soon as a slot is free. */
export const hasReadyRevenueItem = (
  board: RevenueBoard,
  goals: ReadonlyArray<ScoutGoalView>,
  /** Read from the store for each queued item: finished work and old outcomes leave the board. */
  facts: ReadonlyMap<string, Omit<StartFacts, "lanePaused">>,
  now: number,
): boolean => {
  const pausedLanes = new Set(board.lanes.filter((l) => l.paused).map((l) => l.agentId));
  return revenueItems(board, goals).some(({ item }) => {
    const known = facts.get(item.id);
    return (
      known !== undefined &&
      canStart(
        item,
        { ...known, lanePaused: item.laneAgentId !== null && pausedLanes.has(item.laneAgentId) },
        now,
      )
    );
  });
};

/**
 * Departments that already have a revenue item waiting, whatever holds it. Asking them for another
 * would only pile work up behind the same hold.
 */
export const departmentsWithWaitingRevenue = (
  board: RevenueBoard,
  goals: ReadonlyArray<ScoutGoalView>,
): ReadonlySet<string> =>
  new Set(
    revenueItems(board, goals).flatMap(({ item, outcomeOwner }) =>
      item.state === "queued" || (item.state === "needs_owner" && item.attempts === 0)
        ? [item.laneAgentId, outcomeOwner].filter((agentId) => agentId != null)
        : [],
    ),
  );

/**
 * One goal for each sales department that can be asked for its next revenue item. A paused goal,
 * a goal whose schedule is off and a paused lane are never asked. Pass only goals whose outcome is
 * active, so a paused outcome never hides a department's other goal.
 */
export const goalsForRevenueSupply = (
  goals: ReadonlyArray<ScoutGoalView>,
  pausedLanes: ReadonlySet<string>,
  /** Goals planned inside the ordinary cooldown, and departments not to ask now. */
  skip: { readonly goals: ReadonlySet<string>; readonly departments: ReadonlySet<string> },
): ReadonlyArray<ScoutGoalView> => {
  const chosen = new Map<string, ScoutGoalView>();
  for (const goal of goals) {
    if (
      !isSalesDepartment(goal.agentId) ||
      isPrivateScoutGoal(goal) ||
      goal.status !== "active" ||
      goal.scheduleEnabled === false ||
      pausedLanes.has(goal.agentId) ||
      skip.goals.has(goal.id) ||
      skip.departments.has(goal.agentId)
    )
      continue;
    // The department's standing goal carries its own id and comes before any other.
    if (!chosen.has(goal.agentId) || goal.id === goal.agentId) chosen.set(goal.agentId, goal);
  }
  return [...chosen.values()];
};

export const revenueSupplyAsk = (goal: ScoutGoalView, initiativeId: string) =>
  [
    `Director scout: no sales or marketing item is ready to run. Ask for the next one from ${goal.agentName} (goal ${goal.id}, outcome ${initiativeId}).`,
    `Outcome wanted: ${clip(goal.outcome || goal.title, 1500)}`,
    ...(goal.lastCheckIn
      ? [`Last progress (${iso(goal.lastCheckIn.at)}): ${clip(goal.lastCheckIn.summary, 600)}`]
      : ["No progress has been reported yet."]),
    "",
    "Look here first:",
    ...(goal.agentId.includes("northwind")
      ? ["- Northwind Labs' first paying clients: the step that brings one closer."]
      : []),
    "- Proposals close to expiry with no next step.",
    "- Estimates that have not booked within seven days.",
    "",
    `Check the board for the same work first. Then add at most one item to that outcome with item_create, for ${goal.agentId}, with its jobKind and evidence code can check. The usual filing limits apply. The item prepares work only: nothing is sent to a client, and no price, offer or promise is made. Do not resume a paused goal or lift a hold. If nothing real is waiting, add nothing and say so in your reply.`,
  ].join("\n");
