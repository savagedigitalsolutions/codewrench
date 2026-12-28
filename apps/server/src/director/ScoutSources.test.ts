// @effect-diagnostics nodeBuiltinImport:off - the draft check is a real bash command, run as a worker would.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";

import { itemHardStop } from "./DirectorPolicy.ts";
import type { ScoutFinding, ScoutScan } from "./ScoutReconcile.ts";
import {
  agentStateFindings,
  failureSpikeFindings,
  goalInitiatives,
  goalPlannerAsk,
  goalsNeedingSteps,
  parsePullRequestAnswer,
  pullRequestQuery,
  healthProbeFinding,
  leadDraftCheck,
  leadDraftFolder,
  leadProbeFinding,
  parseAgentStateEntry,
  parseProbeOutput,
  providerFindings,
  pullRequestFindings,
  pullRequestsWaitingOnOwner,
  scheduleFindings,
  stoppedThreadFindings,
  type ScoutGoalView,
  type ScoutPullRequestView,
  type ScoutThreadView,
} from "./ScoutSources.ts";

const NOW = Date.parse("2026-11-03T20:00:00.000Z");
const HOUR = 60 * 60_000;
const project = ProjectId.make("project-1");

const findingsOf = (scan: ScoutScan): ReadonlyArray<ScoutFinding> => (scan.ok ? scan.findings : []);
const keys = (scan: ScoutScan) => findingsOf(scan).map((finding) => finding.key);

/** Ordinary scout work must start on its own; only a real hard stop asks Owner. */
const expectStartsOnItsOwn = (finding: ScoutFinding) =>
  expect(itemHardStop(`${finding.title}. ${finding.spec}`)).toBeNull();

const thread = (overrides: Partial<ScoutThreadView> = {}): ScoutThreadView => ({
  id: "thread-1",
  projectId: project,
  title: "Build the city pages",
  createdBy: "agent",
  subagent: false,
  directorWorker: false,
  putAway: false,
  status: "failed",
  stoppedByRestart: false,
  activeRun: false,
  latestRunId: "run-1",
  latestRunCompletedAt: NOW - 2 * HOUR,
  latestUserMessageAt: null,
  lastError: "Provider closed the stream",
  lastErrorClass: "provider_error",
  autoResumes: false,
  lastActivityAt: NOW - 2 * HOUR,
  pullRequests: [],
  ...overrides,
});

describe("stopped conversations", () => {
  it("finds an agent's conversation that failed and nobody picked up", () => {
    const scan = stoppedThreadFindings([thread()], NOW);
    expect(keys(scan)).toEqual(["thread:thread-1:stopped"]);
    const [finding] = findingsOf(scan);
    expect(finding!.projectId).toBe(project);
    expect(finding!.fingerprint).toBe("run-1");
    expectStartsOnItsOwn(finding!);
  });

  it("finds one a server restart cut off that nothing resumed", () => {
    const scan = stoppedThreadFindings(
      [
        thread({
          status: "cancelled",
          stoppedByRestart: true,
          lastError: null,
          lastErrorClass: null,
        }),
      ],
      NOW,
    );
    const [finding] = findingsOf(scan);
    expect(finding!.spec).toContain("was cut off by a server restart");
    expectStartsOnItsOwn(finding!);
  });

  it("leaves alone what someone else owns or what resumes by itself", () => {
    const skipped = [
      thread({ id: "mine", createdBy: "user" }),
      thread({ id: "helper", subagent: true }),
      thread({ id: "worker", directorWorker: true }),
      thread({ id: "settled", putAway: true }),
      thread({ id: "running", activeRun: true }),
      thread({ id: "limit", lastErrorClass: "usage_limit" }),
      thread({ id: "resumes", autoResumes: true }),
      thread({ id: "fine", status: "completed" }),
      thread({ id: "cancelled", status: "cancelled" }),
      thread({ id: "just-now", latestRunCompletedAt: NOW - 5 * 60_000 }),
      thread({ id: "old", latestRunCompletedAt: NOW - 5 * 24 * HOUR }),
    ];
    expect(keys(stoppedThreadFindings(skipped, NOW))).toEqual([]);
  });

  it("excludes private conversations before counting failures or quoting examples", () => {
    const failure = { latestRunCompletedAt: NOW - HOUR };
    const normal = thread(failure);
    const hidden = [
      thread({ ...failure, id: "agent:org:finance-admin" }),
      thread({ ...failure, id: "director-worker:wake:agent-goal:org:finance-admin:123:scheduled" }),
      thread({ ...failure, id: "director-planner:org:finance-admin:local" }),
    ];
    expect(keys(stoppedThreadFindings([...hidden, normal], NOW))).toEqual([
      "thread:thread-1:stopped",
    ]);
    expect(keys(failureSpikeFindings([...hidden, normal], NOW, 2))).toEqual([]);
  });

  it("raises one health problem when many conversations fail the same way within an hour", () => {
    const failing = Array.from({ length: 6 }, (_, index) =>
      thread({ id: `t${index}`, latestRunCompletedAt: NOW - 10 * 60_000 }),
    );
    const scan = failureSpikeFindings(failing, NOW);
    expect(keys(scan)).toEqual(["health:failure-spike:provider_error"]);
    expectStartsOnItsOwn(findingsOf(scan)[0]!);
    expect(keys(failureSpikeFindings(failing.slice(0, 4), NOW))).toEqual([]);
  });
});

const pr = (overrides: Partial<ScoutPullRequestView> = {}): ScoutPullRequestView => ({
  url: "https://github.com/example/codewrench/pull/12",
  repository: "example/codewrench",
  number: 12,
  title: "Add the scout",
  state: "open",
  isDraft: false,
  checks: "passing",
  mergeable: "mergeable",
  labels: [],
  updatedAt: NOW - 5 * HOUR,
  threads: [
    { id: "thread-1", projectId: project, activeRun: false, lastActivityAt: NOW - 5 * HOUR },
  ],
  ...overrides,
});

describe("pull requests", () => {
  it("finishes green work left unmerged, and fixes failing or conflicting work", () => {
    const scan = pullRequestFindings(
      [
        pr(),
        pr({ url: "u/2", number: 2, checks: "failing" }),
        pr({ url: "u/3", number: 3, mergeable: "conflicting" }),
      ],
      NOW,
    );
    expect(findingsOf(scan).map((f) => [f.key, f.fingerprint])).toEqual([
      ["pr:https://github.com/example/codewrench/pull/12", "ready"],
      ["pr:u/2", "checks_failing"],
      ["pr:u/3", "conflicting"],
    ]);
    for (const finding of findingsOf(scan)) {
      expectStartsOnItsOwn(finding);
      expect(finding.acceptance[0]?.kind).toBe("pr_merged");
      expect(finding.projectId).toBe(project);
    }
  });

  it("keeps hands off work someone owns, drafts, old work and work still in progress", () => {
    const skipped = [
      pr({ labels: ["needs-owner"] }),
      pr({ labels: ["agent-running"] }),
      pr({ isDraft: true }),
      pr({ state: "merged" }),
      pr({ updatedAt: NOW - 10 * 24 * HOUR }),
      pr({ updatedAt: NOW - 30 * 60_000 }),
      pr({ threads: [{ id: "t", projectId: project, activeRun: true, lastActivityAt: null }] }),
      pr({
        threads: [{ id: "t", projectId: project, activeRun: false, lastActivityAt: NOW - HOUR }],
      }),
      pr({ checks: "pending" }),
    ];
    expect(keys(pullRequestFindings(skipped, NOW))).toEqual([]);
  });

  it("asks GitHub about many pull requests at once and reads what it could answer", () => {
    const urls = [
      "https://github.com/example/codewrench/pull/86",
      "https://github.com/example/portal/pull/2828",
      'https://github.com/evil"}/x/pull/1',
    ];
    const query = pullRequestQuery(urls)!;
    expect(query).toContain(
      'p0: repository(owner: "example", name: "codewrench") { pullRequest(number: 86)',
    );
    expect(query).toContain("statusCheckRollup { state }");
    expect(query).not.toContain("evil");
    const facts = parsePullRequestAnswer(urls, {
      data: {
        p0: {
          pullRequest: {
            state: "OPEN",
            isDraft: false,
            title: "Fix it",
            updatedAt: "2026-11-03T10:00:00Z",
            mergeable: "MERGEABLE",
            labels: { nodes: [{ name: "needs-owner" }] },
            commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] },
          },
        },
        p1: null,
      },
      errors: [{ message: "Resource not accessible" }],
    });
    expect([...facts.keys()]).toEqual([urls[0]]);
    expect(facts.get(urls[0]!)).toMatchObject({
      checks: "failing",
      labels: ["needs-owner"],
      state: "open",
    });
  });

  it("leaves a pull request GitHub did not answer for as it was", () => {
    const scan = pullRequestFindings([], NOW, ["https://github.com/example/x/pull/1"]);
    expect(scan.ok && scan.unknownKeys).toEqual(["pr:https://github.com/example/x/pull/1"]);
  });

  it("counts the pull requests parked for Owner", () => {
    expect(
      pullRequestsWaitingOnOwner([
        pr({ labels: ["Needs-Owner"] }),
        pr(),
        pr({ state: "closed", labels: ["needs-owner"] }),
      ]),
    ).toHaveLength(1);
  });
});

describe("agent-state", () => {
  const text = (updated: string, current: string) =>
    `# city-pages on agent-box\n\n- updated: ${updated}\n- current: ${current}\n- handover: plans/x.md\n`;

  it("reads an entry", () => {
    expect(
      parseAgentStateEntry("agent-box--city-pages", text("2026-11-02T10:00:00Z", "next: deploy")),
    ).toEqual({
      name: "agent-box--city-pages",
      project: "city-pages",
      updatedAt: Date.parse("2026-11-02T10:00:00Z"),
      current: "next: deploy",
      handover: "plans/x.md",
    });
    expect(parseAgentStateEntry("x", "not an entry")).toBeNull();
  });

  it("picks up this seat's explicit next steps a day to a week stale, not settled or waiting work", () => {
    const entry = (
      current: string,
      updated = "2026-11-02T10:00:00Z",
      name = "agent-box--city-pages",
    ) => parseAgentStateEntry(name, text(updated, current))!;
    const scan = agentStateFindings(
      [
        entry("PR #4 open; next: deploy after review"),
        entry("done: merged #4", undefined, "agent-box--b"),
        entry("parked: question for Owner", undefined, "agent-box--c"),
        entry("next: deploy [director]", undefined, "agent-box--d"),
        entry("next: deploy", "2026-11-03T15:00:00Z", "agent-box--fresh"),
        entry("next: deploy", "2026-10-20T10:00:00Z", "agent-box--old"),
        entry("everything shipped and verified", undefined, "agent-box--quiet"),
        entry("blocked on the vendor, waiting for keys", undefined, "agent-box--waiting"),
        entry("next: Owner to set the flag in Vercel", undefined, "agent-box--owner"),
        entry("next: deploy", undefined, "macbook--other-seat"),
      ],
      "agent-box",
      NOW,
    );
    expect(keys(scan)).toEqual(["agent-state:agent-box--city-pages"]);
    expectStartsOnItsOwn(findingsOf(scan)[0]!);
    // The entry's own words are not copied into the work.
    expect(findingsOf(scan)[0]!.spec).not.toContain("deploy after review");
    expect(keys(agentStateFindings([entry("next: deploy")], null, NOW))).toEqual([]);
  });
});

describe("health", () => {
  it("finds failed and stuck schedules, not the brief or goal check-ins", () => {
    const task = {
      id: "scheduled-task:1",
      title: "Weekly social competitor radar",
      enabled: true,
      lastRunStatus: "failed",
      lastRunAt: NOW - HOUR,
      lastRunError: "Script exited 1",
      projectId: project,
      threadId: "thread-9",
    };
    const scan = scheduleFindings([
      task,
      { ...task, id: "scheduled-task:2", lastRunStatus: "succeeded" },
      { ...task, id: "scheduled-task:3", enabled: false },
      { ...task, id: "agent-goal:g1" },
      { ...task, id: "bound", threadId: "agent:org:finance-admin" },
      { ...task, id: "remembered", threadId: null, runThreadId: "agent:org:finance-admin" },
      { ...task, id: "scheduled-task:4", lastRunStatus: "blocked" },
    ]);
    expect(keys(scan)).toEqual(["schedule:scheduled-task:1", "schedule:scheduled-task:4"]);
    for (const finding of findingsOf(scan)) expectStartsOnItsOwn(finding);
  });

  it("finds a provider that is failing or signed out", () => {
    const scan = providerFindings([
      {
        instanceId: "claude",
        enabled: true,
        status: "ready",
        authStatus: "authenticated",
        message: null,
      },
      {
        instanceId: "codex",
        enabled: true,
        status: "warning",
        authStatus: "unauthenticated",
        message: null,
      },
      {
        instanceId: "grok",
        enabled: false,
        status: "error",
        authStatus: "unknown",
        message: "down",
      },
      {
        instanceId: "gemini",
        enabled: true,
        status: "error",
        authStatus: "authenticated",
        message: "429",
      },
      {
        instanceId: "anthropic-api",
        enabled: true,
        status: "warning",
        authStatus: "unauthenticated",
        message: null,
        inUse: false,
      },
    ]);
    expect(keys(scan)).toEqual(["provider:codex", "provider:gemini"]);
    for (const finding of findingsOf(scan)) expectStartsOnItsOwn(finding);
    // Urgent: it starts even while open questions hold the board.
    expect(findingsOf(scan).map((finding) => finding.priority)).toEqual(["urgent", "urgent"]);
  });
});

describe("probes", () => {
  it("reads one problem per JSON line and ignores the rest", () => {
    const lines = parseProbeOutput(
      [
        "starting",
        '{"id":"site:example.com","title":"example.com answered 503","url":"https://example.com/","priority":"urgent"}',
        "{not json",
        '{"id":"bad id with spaces","title":"x"}',
        '{"id":"no-title"}',
        '{"id":"seo:alert:12","title":"Rankings dropped","priority":"whenever"}',
      ].join("\n"),
    );
    expect(lines).toEqual([
      {
        id: "site:example.com",
        title: "example.com answered 503",
        url: "https://example.com/",
        priority: "urgent",
      },
      { id: "seo:alert:12", title: "Rankings dropped" },
    ]);
  });

  it("turns a health problem into fix-and-prove work", () => {
    const finding = healthProbeFinding("sites", {
      id: "site:example.com",
      title: "example.com answered 503",
      url: "https://example.com/",
    });
    expect(finding.key).toBe("probe:sites:site:example.com");
    expect(finding.acceptance.map((spec) => spec.kind)).toEqual(["url", "source_cleared"]);
    expectStartsOnItsOwn(finding);
  });

  it("keeps GitHub URLs and link fields in spec instead of emitting unauthenticated URL gates", () => {
    const prUrl = "https://github.com/example/staff-mobile/pull/299";
    const fromUrl = healthProbeFinding("pr-ci", {
      id: "pr:example/staff-mobile#299",
      title: "CI failed on PR #299",
      url: prUrl,
    });
    expect(fromUrl.acceptance).toEqual([
      { kind: "source_cleared", target: "probe:pr-ci:pr:example/staff-mobile#299" },
    ]);
    expect(fromUrl.spec).toContain(`Reference: ${prUrl}`);
    expectStartsOnItsOwn(fromUrl);

    const fromSubdomain = healthProbeFinding("pr-ci", {
      id: "pr:savagedigitalsolutions/codewrench#442",
      title: "CI failed on PR #442",
      url: "https://www.github.com/savagedigitalsolutions/codewrench/pull/442",
    });
    expect(fromSubdomain.acceptance.map((spec) => spec.kind)).toEqual(["source_cleared"]);
    expect(fromSubdomain.spec).toContain(
      "Reference: https://www.github.com/savagedigitalsolutions/codewrench/pull/442",
    );

    const fromLink = healthProbeFinding("pr-ci", {
      id: "pr:savagedigitalsolutions/codewrench#443",
      title: "CI failed on PR #443",
      link: prUrl,
      url: prUrl,
    });
    expect(fromLink.acceptance.map((spec) => spec.kind)).toEqual(["source_cleared"]);
    expect(
      fromLink.spec.match(
        new RegExp(`Reference: ${prUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "g"),
      ),
    ).toHaveLength(1);
    expectStartsOnItsOwn(fromLink);

    const publicWithLink = healthProbeFinding("sites", {
      id: "site:status-page",
      title: "Status page degraded",
      url: "https://example.github.io/status",
      link: "https://github.com/savagedigitalsolutions/codewrench/pull/444",
    });
    expect(publicWithLink.acceptance).toEqual([
      { kind: "url", target: "https://example.github.io/status" },
      { kind: "source_cleared", target: "probe:sites:site:status-page" },
    ]);
    expect(publicWithLink.spec).toContain(
      "Reference: https://github.com/savagedigitalsolutions/codewrench/pull/444",
    );
    expectStartsOnItsOwn(publicWithLink);
  });

  it("turns a lead into research and a staged draft checked in code, never a send", () => {
    const finding = leadProbeFinding(
      "portal",
      {
        id: "conv_123",
        title: "Asked about wedding video packages 3 hours ago",
        name: "Jordan Lee",
        link: "https://portal.example/inbox/conv_123",
      },
      "/state",
      NOW,
    );
    expect(finding.title).toBe("Draft a reply for Jordan Lee");
    const [check] = finding.acceptance;
    expect(finding.acceptance).toHaveLength(1);
    expect(check?.kind).toBe("command");
    expect(check?.cwd).toBe("/state");
    expect(check?.target).toContain("/state/director-drafts/lead_portal_conv_123-");
    expect(check?.target).toContain("email-voice-lint --client");
    expect(finding.spec).toContain(
      "Do not send it. LLM-written client copy stays a draft until Owner sends it; this is not an approved automation.",
    );
    expect(finding.spec).not.toContain("Review: passed");
    expect(finding.spec).toContain("Draft location:");
    expect(finding.spec).toContain("draft.txt");
    // Routine lead drafts run single-pass with deterministic leadDraftCheck + portal queue approval.
    expect(finding.review).toBeUndefined();
    expectStartsOnItsOwn(finding);

    // High-stakes leads with review: true attach the independent fresh-thread review gate.
    const reviewed = leadProbeFinding(
      "portal",
      {
        id: "conv_123",
        title: "Asked about wedding video packages 3 hours ago",
        name: "Jordan Lee",
        link: "https://portal.example/inbox/conv_123",
        review: true,
      },
      "/state",
      NOW,
    );
    const review = reviewed.review!;
    expect(review.spec).toContain("every question is answered");
    expect(review.spec).toContain(
      "trace every fact to the person's own words, a human-confirmed CRM field, or pricing_packages",
    );
    expect(review.spec).toContain('Write only "Verdict: Pass" or "Verdict: Fail" on line 1');
    expect(review.spec).toContain("Leave draft.txt and record.md unchanged.");
    expect(review.spec).toContain("email-voice-lint --client");
    expect(review.spec).toContain("https://portal.example/inbox/conv_123");
    expect(review.title).toBe("Review the reply draft for Jordan Lee");
    expect(itemHardStop(`${review.title}. ${review.spec}`)).toBeNull();
    const home = leadProbeFinding(
      "portal",
      { id: "conv_9", title: "Asked about albums", name: "Alejandra Rivera", review: true },
      "/home/developer/.codewrench/state",
      NOW,
    );
    expectStartsOnItsOwn(home);
    expect(itemHardStop(`${home.review!.title}. ${home.review!.spec}`)).toBeNull();
    // A new message from the lead gets a fresh folder, so an old draft cannot pass for it.
    const changed = leadProbeFinding(
      "portal",
      { id: "conv_123", title: "Asked again", name: "Jordan Lee", fingerprint: "v2" },
      "/state",
      NOW,
    );
    expect(changed.acceptance[0]?.target).not.toBe(check?.target);
  });

  it("checks writer evidence and the independent verdict on disk", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "draft check '"));
    const bin = NodePath.join(root, "bin");
    NodeFS.mkdirSync(bin);
    // Stands in for the real linter: fails a draft that says "Dear".
    NodeFS.writeFileSync(
      NodePath.join(bin, "email-voice-lint"),
      '#!/bin/sh\nif grep -q Dear "$2"; then echo "voice: Dear"; exit 1; fi\n',
      { mode: 0o755 },
    );
    const finding = leadProbeFinding(
      "portal",
      { id: "conv_1", title: "Question", fingerprint: "v1", review: true },
      root,
      NOW,
    );
    const folder = leadDraftFolder(NodePath.join(root, "director-drafts"), finding.key, "v1", NOW);
    expect(
      leadDraftFolder(NodePath.join(root, "director-drafts"), finding.key, "v1", NOW + HOUR),
    ).not.toBe(folder);
    const reviewCheck = finding.review!.acceptance[0]!.target;
    const check = (draft: string | null, record: string | null, verdict?: string | null) => {
      NodeFS.rmSync(folder, { recursive: true, force: true });
      NodeFS.mkdirSync(folder, { recursive: true });
      if (draft !== null) NodeFS.writeFileSync(NodePath.join(folder, "draft.txt"), draft);
      if (record !== null) NodeFS.writeFileSync(NodePath.join(folder, "record.md"), record);
      if (verdict != null) NodeFS.writeFileSync(NodePath.join(folder, "review.md"), verdict);
      const result = NodeChildProcess.spawnSync(
        "bash",
        ["-c", verdict === undefined ? leadDraftCheck(folder) : reviewCheck],
        {
          env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
          encoding: "utf8",
        },
      );
      return { code: result.status, stderr: result.stderr + result.stdout };
    };
    const record = "Draft location: Missive draft to Jordan\nSource: name from conversation\n";
    try {
      expect(check("Hi Jordan, thank you for asking.", record).code).toBe(0);
      expect(check(null, record).stderr).toContain("No draft body");
      expect(check("Hi Jordan.", "Review: passed\n").stderr).toContain("Missing draft location");
      expect(check("Hi Jordan.", "Draft location: portal\n").stderr).toContain(
        "Missing sourced facts",
      );
      expect(check("Hi Jordan.", record, null).code).toBe(1);
      expect(check("Hi Jordan.", record, "Notes\nVerdict: Pass").code).toBe(1);
      expect(check("Hi Jordan.", record, "Verdict: Pass\nVerdict: Fail").code).toBe(1);
      expect(check("Hi Jordan.", record, "Verdict: Pass with changes").code).toBe(1);
      expect(check("Hi Jordan.", record, "Verdict: Pass\n").code).toBe(0);
      expect(check("Dear Jordan.", record, "Verdict: Fail\n").code).toBe(0);
      expect(check("Dear Jordan.", record, "Verdict: Pass\n").code).toBe(1);
      const linted = check("Dear Jordan.", record);
      expect(linted.code).toBe(1);
      expect(linted.stderr).toContain("voice: Dear");
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("goals", () => {
  const goal = (overrides: Partial<ScoutGoalView> = {}): ScoutGoalView => ({
    id: "g1",
    agentId: "agent-1",
    agentName: "Career Apply",
    title: "Land a remote product role",
    outcome: "Five strong applications a week",
    status: "active",
    pausedReason: null,
    lastRunAt: null,
    lastCheckIn: null,
    ...overrides,
  });

  it("keeps private owners and standing goal IDs out of initiatives and planner text", () => {
    const hidden = [
      goal({ id: "opaque", agentId: "org:finance-admin" }),
      goal({ id: "org:finance-admin", lastCheckIn: { at: NOW, summary: "Private" } }),
    ];
    expect(goalInitiatives(hidden)).toEqual([]);
    expect(goalsNeedingSteps(hidden, new Map(), new Set(), NOW)).toEqual([]);
    for (const entry of hidden) expect(goalPlannerAsk(entry, "old")).toBeNull();
  });

  it("keeps one outcome per goal in step with its status", () => {
    expect(
      goalInitiatives([goal(), goal({ id: "g2", status: "done" })]).map((i) => [
        i.goalId,
        i.status,
      ]),
    ).toEqual([
      ["g1", "active"],
      ["g2", "done"],
    ]);
  });

  it("asks for next steps after the 4-hour rolling cooldown when no active work is open", () => {
    const asked = goalsNeedingSteps(
      [
        goal(),
        goal({ id: "open" }),
        goal({ id: "asked" }),
        goal({ id: "paused", status: "paused" }),
        goal({ id: "ran", lastRunAt: NOW - HOUR }),
        goal({ id: "ready-again", lastRunAt: NOW - 5 * HOUR }),
      ],
      new Map([["open", 1]]),
      new Set(["asked"]),
      NOW,
    );
    expect(asked.map((g) => g.id)).toEqual(["g1", "ready-again"]);
  });
});

describe("finding jobKind defaults", () => {
  it("tags threads and health findings as build and lead drafts as copy", () => {
    const [stopped] = findingsOf(stoppedThreadFindings([thread()], NOW));
    const [pullRequest] = findingsOf(pullRequestFindings([pr()], NOW));
    const [agentState] = findingsOf(
      agentStateFindings(
        [
          {
            name: "agent-box--build",
            project: "workbench",
            updatedAt: NOW - 48 * HOUR,
            current: "Next: finish tests",
            handover: null,
          },
        ],
        "agent-box",
        NOW,
      ),
    );
    const [spike] = findingsOf(
      failureSpikeFindings(
        Array.from({ length: 5 }, (_, index) =>
          thread({ id: `spike-${index}`, latestRunCompletedAt: NOW - 10 * 60_000 }),
        ),
        NOW,
      ),
    );
    const [schedule] = findingsOf(
      scheduleFindings([
        {
          id: "sched-1",
          title: "Nightly check",
          enabled: true,
          lastRunStatus: "failed",
          lastRunAt: NOW - HOUR,
          lastRunError: "exit 1",
          projectId: project,
          threadId: null,
        },
      ]),
    );
    const [provider] = findingsOf(
      providerFindings([
        {
          instanceId: "antigravity_rm",
          enabled: true,
          status: "error",
          authStatus: "authenticated",
          message: "503",
        },
      ]),
    );
    const healthProbe = healthProbeFinding("audit-platform", {
      id: "disk-1",
      title: "Disk usage high",
    });
    const leadRoutine = leadProbeFinding(
      "portal",
      { id: "lead-1", title: "Wedding inquiry" },
      "/tmp/scout-test",
      NOW,
    );
    const leadReviewed = leadProbeFinding(
      "portal",
      { id: "lead-2", title: "Billing dispute", review: true },
      "/tmp/scout-test",
      NOW,
    );

    for (const buildFinding of [
      stopped,
      pullRequest,
      agentState,
      spike,
      schedule,
      provider,
      healthProbe,
    ]) {
      expect(buildFinding?.jobKind).toBe("build");
    }
    expect(leadRoutine.jobKind).toBe("copy");
    expect(leadReviewed.jobKind).toBe("copy");
  });
});
