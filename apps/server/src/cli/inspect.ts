/**
 * Commands that show what the running app is doing: `codewrench status`, `agents list`,
 * `worktree list`, `session open`, `file diff` and `evidence list`. All of them only read.
 */
import {
  AuthOrchestrationReadScope,
  AuthReviewWriteScope,
  type DirectorEvent,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
  type ReviewDiffPreviewResult,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/unstable/cli";

import * as ExternalLauncher from "../process/externalLauncher.ts";
import { baseDirFlag } from "./config.ts";
import {
  type InspectConnection,
  plainLines,
  reportFailure,
  withInspectConnection,
} from "./inspectSession.ts";

const CANDIDATES_SHOWN = 10;
const EVENTS_PAGE_SIZE = 200;
const EVENTS_MAX_PAGES = 10;

const Candidate = Schema.Struct({ id: Schema.String, label: Schema.String });

class InspectTargetNotFoundError extends Schema.TaggedError<InspectTargetNotFoundError>()(
  "InspectTargetNotFoundError",
  { target: Schema.Literals(["thread", "worktree"]), query: Schema.String },
) {
  override get message(): string {
    return this.target === "thread"
      ? `No thread matches "${this.query}". Archived threads are not searched.`
      : `No open thread uses a worktree matching "${this.query}". See \`codewrench worktree list\`.`;
  }
}

class InspectTargetAmbiguousError extends Schema.TaggedError<InspectTargetAmbiguousError>()(
  "InspectTargetAmbiguousError",
  {
    target: Schema.Literals(["thread", "worktree"]),
    query: Schema.String,
    candidates: Schema.Array(Candidate),
  },
) {
  override get message(): string {
    const hidden = this.candidates.length - CANDIDATES_SHOWN;
    return [
      `"${this.query}" matches ${this.candidates.length} ${this.target}s. Use one of these instead:`,
      ...this.candidates
        .slice(0, CANDIDATES_SHOWN)
        .map((candidate) => `  ${candidate.id}  ${candidate.label}`),
      ...(hidden > 0 ? [`  and ${hidden} more`] : []),
    ].join("\n");
  }
}

class InspectDiffTargetError extends Schema.TaggedError<InspectDiffTargetError>()(
  "InspectDiffTargetError",
  {},
) {
  override get message(): string {
    return "Name either a thread or a worktree: `codewrench file diff <thread>` or `codewrench file diff --worktree <path or branch>`.";
  }
}

/** Titles and summaries come from agents; keep them from steering the terminal or breaking lines. */
const plain = (text: string) => plainLines(text.replace(/\s+/g, " ")).trim();

const ago = (now: number, at: string) => {
  const minutes = Math.max(0, Math.floor((now - Date.parse(at)) / 60_000));
  if (Number.isNaN(minutes)) return at;
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / (24 * 60))}d ago`;
};

const count = (total: number, noun: string) => `${total} ${noun}${total === 1 ? "" : "s"}`;

const agentActivity = (thread: OrchestrationV2ThreadShell) => {
  const running =
    thread.activityRunStatus === undefined
      ? thread.activeRunId !== null
      : thread.activityRunStatus !== null && thread.activityRunStatus !== "waiting";
  const request = thread.pendingRuntimeRequest;
  // A question an agent asked while it carries on does not stop it.
  if (request !== null && !(running && request.executionBlocked === false)) {
    return {
      state: "waiting",
      waitingFor: `answer (${request.kind.replaceAll("_", " ")})`,
    } as const;
  }
  if (running) return { state: "running", waitingFor: null } as const;
  if (thread.pendingAccessRequest) {
    const kind = thread.pendingAccessRequest.kind.replaceAll("_", " ");
    return { state: "waiting", waitingFor: `answer (${kind})` } as const;
  }
  if (thread.activityRunStatus === "waiting") {
    return { state: "waiting", waitingFor: thread.activityRunHoldReason ?? "its turn" } as const;
  }
  if ((thread.pendingBackgroundTasks?.length ?? 0) > 0) {
    return { state: "waiting", waitingFor: "background work" } as const;
  }
  if (thread.hasActionableProposedPlan) {
    return { state: "waiting", waitingFor: "plan review" } as const;
  }
  if (thread.stoppedByRestart === true) {
    return { state: "waiting", waitingFor: "someone to continue it after a restart" } as const;
  }
  return null;
};

const projectTitles = (snapshot: OrchestrationV2ShellSnapshot) =>
  new Map(snapshot.projects.map((project) => [project.id, project.title]));

const listAgents = (snapshot: OrchestrationV2ShellSnapshot) => {
  const projects = projectTitles(snapshot);
  return snapshot.threads.flatMap((thread) => {
    const activity = agentActivity(thread);
    if (activity === null) return [];
    return [
      {
        threadId: thread.id,
        title: thread.title,
        project: projects.get(thread.projectId) ?? null,
        provider: thread.providerInstanceId,
        model: thread.modelSelection.model,
        ...activity,
        worktreePath: thread.worktreePath,
        updatedAt: DateTime.formatIso(thread.updatedAt),
      },
    ];
  });
};

type Agent = ReturnType<typeof listAgents>[number];

const threadDecisions = (snapshot: OrchestrationV2ShellSnapshot) =>
  snapshot.threads.flatMap((thread) => {
    const decision = (id: string, kind: string, since: string) => ({
      source: "thread" as const,
      id,
      threadId: thread.id as string | null,
      title: thread.title,
      kind,
      question: null as string | null,
      choices: [] as ReadonlyArray<string>,
      since: since as string | null,
    });
    const request = thread.pendingRuntimeRequest;
    const access = thread.pendingAccessRequest ?? null;
    return [
      ...(request === null
        ? []
        : [decision(request.id, request.kind, DateTime.formatIso(request.createdAt))]),
      ...(access === null ? [] : [decision(access.id, access.kind, access.createdAt)]),
      ...(thread.hasActionableProposedPlan
        ? [decision(thread.id, "plan_review", DateTime.formatIso(thread.updatedAt))]
        : []),
    ];
  });

const renderAgents = (agents: ReadonlyArray<Agent>, now: number) =>
  agents.length === 0
    ? ["No agents are running or waiting."]
    : agents.flatMap((agent) => [
        `${agent.state === "running" ? "running" : `waiting for ${plain(agent.waitingFor)}`}  ${plain(agent.title)}`,
        `  ${plain(agent.project ?? "no project")} | ${agent.provider} ${agent.model} | ${ago(now, agent.updatedAt)} | ${agent.threadId}`,
      ]);

const print = (json: boolean, value: unknown, lines: ReadonlyArray<string>) =>
  Console.log(json ? JSON.stringify(value, null, 2) : plainLines(lines.join("\n")));

const readShell = (connection: InspectConnection, threads: "all" | "unsettled") =>
  connection.request(
    connection.client.orchestration.shellSnapshot({
      headers: connection.orchestrationHeaders,
      query: threads === "all" ? {} : { threads },
    }),
  );

const matchOne = <A>(
  target: "thread" | "worktree",
  query: string,
  /** Tried in order: a better kind of match hides the weaker ones. */
  tiers: ReadonlyArray<ReadonlyArray<A>>,
  describe: (match: A) => typeof Candidate.Type,
) => {
  const matches = tiers.find((tier) => tier.length > 0) ?? [];
  const [first] = matches;
  if (first === undefined) return Effect.fail(new InspectTargetNotFoundError({ target, query }));
  if (matches.length === 1) return Effect.succeed(first);
  return Effect.fail(
    new InspectTargetAmbiguousError({ target, query, candidates: matches.map(describe) }),
  );
};

const resolveThread = (snapshot: OrchestrationV2ShellSnapshot, query: string) => {
  const wanted = query.trim().toLowerCase();
  const { threads } = snapshot;
  return matchOne(
    "thread",
    query,
    wanted === ""
      ? []
      : [
          threads.filter((thread) => thread.id.toLowerCase() === wanted),
          threads.filter((thread) => thread.title.trim().toLowerCase() === wanted),
          threads.filter(
            (thread) =>
              thread.id.toLowerCase().startsWith(wanted) ||
              thread.title.toLowerCase().includes(wanted),
          ),
        ],
    (thread) => ({ id: thread.id, label: plain(thread.title) }),
  );
};

const listWorktrees = (snapshot: OrchestrationV2ShellSnapshot) => {
  const projects = projectTitles(snapshot);
  const groups = Map.groupBy(
    snapshot.threads.filter((thread) => thread.worktreePath !== null),
    (thread) => thread.worktreePath ?? "",
  );
  return [...groups].map(([path, [first, ...rest]]) => ({
    path,
    branch: first?.branch ?? null,
    project: (first && projects.get(first.projectId)) ?? null,
    threads: (first === undefined ? [] : [first, ...rest]).map((thread) => ({
      threadId: thread.id,
      title: thread.title,
    })),
  }));
};

const resolveWorktreeThread = Effect.fn("inspect.resolveWorktreeThread")(function* (
  snapshot: OrchestrationV2ShellSnapshot,
  query: string,
) {
  const path = yield* Path.Path;
  const wanted = query.trim();
  const absolute = path.resolve(wanted);
  const worktrees = listWorktrees(snapshot);
  const worktree = yield* matchOne(
    "worktree",
    query,
    wanted === ""
      ? []
      : [
          worktrees.filter((candidate) => path.resolve(candidate.path) === absolute),
          worktrees.filter((candidate) => candidate.branch === wanted),
          worktrees.filter((candidate) => path.basename(candidate.path) === wanted),
        ],
    (candidate) => ({ id: candidate.path, label: plain(candidate.branch ?? "no branch") }),
  );
  const thread = snapshot.threads.find((candidate) => candidate.worktreePath === worktree.path);
  return thread ?? (yield* new InspectTargetNotFoundError({ target: "worktree", query }));
});

const renderChanges = (title: string, changes: ReviewDiffPreviewResult) => {
  const changed = changes.sources.filter(
    (source) => source.diff !== "" || (source.files?.length ?? 0) > 0,
  );
  const heading = `${plain(title)}\n${changes.cwd}`;
  if (changes.sources.length === 0) return [heading, "", "This folder has no version control."];
  if (changed.length === 0) return [heading, "", "No changes."];
  return [
    heading,
    ...changed.flatMap((source) => [
      "",
      source.baseRef === null ? source.title : `${source.title} (against ${source.baseRef})`,
      ...(source.files ?? []).map(
        (file) => `  +${file.additions} -${file.deletions}  ${plain(file.path)}`,
      ),
      ...(source.truncated ? ["  The patch below is cut short because it is large."] : []),
      "",
      source.diff.trimEnd(),
    ]),
  ];
};

const decodeEventFacts = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      reason: Schema.optionalKey(Schema.Unknown),
      kind: Schema.optionalKey(Schema.Unknown),
    }),
  ),
);

/** What a Director timeline event says about an item's evidence; null when it says nothing. */
const evidenceVerdict = (event: DirectorEvent) => {
  const facts = Option.getOrUndefined(decodeEventFacts(event.detail));
  switch (event.kind) {
    case "item.complete":
      return "passed";
    case "item.requeue":
      return facts?.reason === "evidence_failed" ? "failed" : null;
    case "item.evidence_pending":
    case "item.keep_waiting":
      return "pending";
    case "item.evidence_ambiguous":
      return "unclear";
    case "item.escalate":
      return facts?.kind === "confirm_done" ? "needs_review" : null;
    case "planner.requested":
      if (facts?.reason === "evidence_blocked") return "blocked";
      if (facts?.reason === "item_failed_final") return "out_of_attempts";
      return facts?.reason === "director_review" ? "needs_review" : null;
    default:
      return null;
  }
};

const readEvidence = Effect.fn("inspect.readEvidence")(function* (
  connection: InspectConnection,
  limit: number,
) {
  const scan = Effect.fn("inspect.scanEvidence")(function* (kindPrefix: string) {
    const results = [];
    let beforeSequence: number | null = null;
    for (let page = 0; page < EVENTS_MAX_PAGES && results.length < limit; page += 1) {
      const query: { kindPrefix: string; limit: number; beforeSequence?: number } = {
        kindPrefix,
        limit: EVENTS_PAGE_SIZE,
        ...(beforeSequence === null ? {} : { beforeSequence }),
      };
      const { events, nextBeforeSequence } = yield* connection.request(
        connection.client.director.events({ headers: connection.headers, query }),
      );
      for (const event of events) {
        const verdict = evidenceVerdict(event);
        if (verdict === null) continue;
        results.push({
          sequence: event.sequence,
          at: event.at,
          itemId: event.itemId,
          verdict,
          summary: event.summary,
        });
      }
      beforeSequence = nextBeforeSequence;
      if (beforeSequence === null) break;
    }
    /** Null once the whole timeline was read; otherwise everything from here on was. */
    return { results, readBackTo: beforeSequence };
  });

  const streams = yield* Effect.all([scan("item."), scan("planner.")], { concurrency: 2 });
  // Below the point where either scan stopped, the merged list would have gaps.
  const floor = Math.max(0, ...streams.map((stream) => stream.readBackTo ?? 0));
  const merged = streams
    .flatMap((stream) => stream.results)
    .filter((result) => result.sequence >= floor)
    .sort((left, right) => right.sequence - left.sequence);
  return {
    results: merged.slice(0, limit),
    complete: merged.length <= limit && streams.every((stream) => stream.readBackTo === null),
  };
});

const inspectFlags = {
  baseDir: baseDirFlag,
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Emit JSON instead of human-readable output."),
    Flag.withDefault(false),
  ),
};

export const statusCommand = Command.make("status", inspectFlags).pipe(
  Command.withDescription("Show active work and the decisions waiting for you."),
  Command.withHandler((flags) =>
    withInspectConnection(
      flags.baseDir,
      Effect.fnUntraced(function* (connection) {
        const [snapshot, board] = yield* Effect.all(
          [
            readShell(connection, "unsettled"),
            connection.request(connection.client.director.board({ headers: connection.headers })),
          ],
          { concurrency: 2 },
        );
        const agents = listAgents(snapshot);
        const decisions = [
          ...threadDecisions(snapshot),
          ...board.items
            .filter((item) => item.state === "needs_owner")
            .map((item) => ({
              source: "director" as const,
              id: item.id,
              threadId: item.threadId,
              title: item.title,
              kind: item.questionKind ?? "question",
              question: item.question,
              choices: item.questionChoices ?? [],
              since: null,
            })),
        ];
        const now = yield* Clock.currentTimeMillis;
        const running = agents.filter((agent) => agent.state === "running").length;
        yield* print(flags.json, { server: connection.server, agents, decisions }, [
          `${plain(connection.server.label)} (${connection.server.origin})`,
          "",
          `Active Work: ${running} running, ${agents.length - running} waiting`,
          ...renderAgents(agents, now),
          "",
          `Pending Decisions: ${decisions.length}`,
          ...(decisions.length === 0
            ? ["No thread or Director question is waiting for an answer."]
            : []),
          ...decisions.flatMap((decision) => [
            `${plain(decision.title)}  (${decision.source}, ${plain(decision.kind).replaceAll("_", " ")}${decision.since === null ? "" : `, ${ago(now, decision.since)}`})`,
            ...(decision.question === null ? [] : [`  ${plain(decision.question)}`]),
            ...(decision.choices.length === 0
              ? []
              : [`  choices: ${decision.choices.map(plain).join(" / ")}`]),
            `  ${decision.threadId === null ? `item ${decision.id}` : `thread ${decision.threadId}`}`,
          ]),
        ]);
      }),
    ).pipe(reportFailure),
  ),
);

const agentsListCommand = Command.make("list", inspectFlags).pipe(
  Command.withDescription("List the agents that are running or waiting."),
  Command.withHandler((flags) =>
    withInspectConnection(
      flags.baseDir,
      Effect.fnUntraced(function* (connection) {
        const agents = listAgents(yield* readShell(connection, "unsettled"));
        const now = yield* Clock.currentTimeMillis;
        yield* print(flags.json, { agents }, renderAgents(agents, now));
      }),
    ).pipe(reportFailure),
  ),
);

export const agentsCommand = Command.make("agents").pipe(
  Command.withDescription("Inspect agents."),
  Command.withSubcommands([agentsListCommand]),
);

const worktreeListCommand = Command.make("list", inspectFlags).pipe(
  Command.withDescription("List the worktrees that open threads use."),
  Command.withHandler((flags) =>
    withInspectConnection(
      flags.baseDir,
      Effect.fnUntraced(function* (connection) {
        const worktrees = listWorktrees(yield* readShell(connection, "all"));
        yield* print(
          flags.json,
          { worktrees },
          worktrees.length === 0
            ? ["No open thread uses a worktree."]
            : worktrees.flatMap((worktree) => [
                `${worktree.path}  (${plain(worktree.branch ?? "no branch")})`,
                ...worktree.threads.map((thread) => `  ${thread.threadId}  ${plain(thread.title)}`),
              ]),
        );
      }),
    ).pipe(reportFailure),
  ),
);

export const worktreeCommand = Command.make("worktree").pipe(
  Command.withDescription("Inspect worktrees."),
  Command.withSubcommands([worktreeListCommand]),
);

const threadDescription = "Thread id, the start of one, or part of its title.";

const sessionOpenCommand = Command.make("open", {
  ...inspectFlags,
  thread: Argument.String("thread").pipe(Argument.withDescription(threadDescription)),
  browser: Flag.Boolean("browser").pipe(
    Flag.withDescription("Also open the link in this computer's default browser."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Print the link to a thread."),
  Command.withHandler((flags) =>
    withInspectConnection(
      flags.baseDir,
      Effect.fnUntraced(function* (connection) {
        const thread = yield* resolveThread(yield* readShell(connection, "all"), flags.thread);
        const url = new URL(
          `/${encodeURIComponent(connection.server.environmentId)}/${encodeURIComponent(thread.id)}`,
          connection.webBaseUrl,
        ).toString();
        if (flags.browser) {
          const launcher = yield* ExternalLauncher.ExternalLauncher;
          yield* launcher.launchBrowser(url);
        }
        yield* print(
          flags.json,
          { threadId: thread.id, title: thread.title, url, opened: flags.browser },
          [url],
        );
      }),
    ).pipe(Effect.provide(ExternalLauncher.layer), reportFailure),
  ),
);

export const sessionCommand = Command.make("session").pipe(
  Command.withDescription("Navigate to a thread."),
  Command.withSubcommands([sessionOpenCommand]),
);

const fileDiffCommand = Command.make("diff", {
  ...inspectFlags,
  thread: Argument.String("thread").pipe(
    Argument.withDescription(threadDescription),
    Argument.optional,
  ),
  worktree: Flag.String("worktree").pipe(
    Flag.withDescription("Path, branch or folder name of a worktree that an open thread uses."),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription("Show the changes in the workspace of a thread or worktree."),
  Command.withHandler(
    Effect.fnUntraced(function* (flags) {
      if (Option.isSome(flags.thread) === Option.isSome(flags.worktree)) {
        return yield* new InspectDiffTargetError();
      }
      yield* withInspectConnection(
        flags.baseDir,
        Effect.fnUntraced(function* (connection) {
          const snapshot = yield* readShell(connection, "all");
          const thread = Option.isSome(flags.worktree)
            ? yield* resolveWorktreeThread(snapshot, flags.worktree.value)
            : yield* resolveThread(
                snapshot,
                Option.getOrElse(flags.thread, () => ""),
              );
          const changes = yield* connection.request(
            connection.client.review.threadChanges({
              headers: connection.headers,
              params: { threadId: thread.id },
            }),
          );
          yield* print(
            flags.json,
            {
              threadId: thread.id,
              title: thread.title,
              cwd: changes.cwd,
              sources: changes.sources,
            },
            renderChanges(thread.title, changes),
          );
        }),
        // Reading a diff takes the review permission everywhere; it allows nothing else.
        [AuthOrchestrationReadScope, AuthReviewWriteScope],
      );
    }, reportFailure),
  ),
);

export const fileCommand = Command.make("file").pipe(
  Command.withDescription("Inspect changed files."),
  Command.withSubcommands([fileDiffCommand]),
);

const evidenceListCommand = Command.make("list", {
  ...inspectFlags,
  limit: Flag.Int("limit").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
    Flag.withDescription("How many results to show, newest first (1-200, default 20)."),
    Flag.withDefault(20),
  ),
}).pipe(
  Command.withDescription("List the Director's latest verification results."),
  Command.withHandler((flags) =>
    withInspectConnection(
      flags.baseDir,
      Effect.fnUntraced(function* (connection) {
        const evidence = yield* readEvidence(connection, flags.limit);
        const now = yield* Clock.currentTimeMillis;
        yield* print(flags.json, evidence, [
          ...(evidence.results.length === 0
            ? ["No verification results found."]
            : evidence.results.flatMap((result) => [
                `${result.verdict.replaceAll("_", " ")}  ${plain(result.summary)}`,
                `  ${ago(now, result.at)}${result.itemId === null ? "" : ` | item ${result.itemId}`}`,
              ])),
          ...(evidence.complete
            ? []
            : [
                "",
                `Showing the latest ${count(evidence.results.length, "result")}; older ones exist or were not read.`,
              ]),
        ]);
      }),
    ).pipe(reportFailure),
  ),
);

export const evidenceCommand = Command.make("evidence").pipe(
  Command.withDescription("Inspect verification results."),
  Command.withSubcommands([evidenceListCommand]),
);
