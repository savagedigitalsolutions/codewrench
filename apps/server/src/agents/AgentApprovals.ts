import {
  AGENT_APPROVALS_MAX_PENDING_PER_AGENT,
  AGENT_SECRET_VALUE_MIN_LENGTH,
  AgentApproval,
  AgentApprovalError,
  AgentSecretError,
  SIGN_IN_URL_MAX,
  SPEND_EXPIRY_DEFAULT_MINUTES,
  SPEND_NOTE_MAX,
  SPEND_TEXT_MAX,
  ThreadId,
  type OrchestrationV2ThreadShell,
  containsCardNumber,
  SHARED_BROWSER_AGENT_ID,
  type SignInBrowser,
  signInCardPlace,
  signInDoneMessage,
  signInSeenMessage,
  spendAnsweredMessage,
  type AgentApprovalAnswerInput,
  type AgentApprovalAnswerResult,
  type AgentApprovalList,
  type SignInNeededMcpInput,
  type SignInNeededMcpResult,
  type SpendRequestMcpInput,
  type SpendRequestMcpResult,
  type SpendStatus,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as AgentSecrets from "./AgentSecrets.ts";
import * as AgentWorkspace from "./AgentWorkspace.ts";
import { loadThreadContextMapBestEffort, pickThreadContext } from "./threadContextEnrichment.ts";
import { queueThreadNotice } from "./agentThreadNotice.ts";

/**
 * The owner's approval cards: "ask each time" secret uses (kept by `AgentSecrets`, which enforces
 * them where the value is handed over), spend requests and sign-in walls.
 *
 * A spend approval records the owner's answer and nothing else. Nothing here can pay, and no card
 * number, security code or ID number is accepted in any field. Answers come only from the owner's
 * client (RPC); no agent tool can answer a card.
 */
export class AgentApprovals extends Context.Service<
  AgentApprovals,
  {
    readonly list: Effect.Effect<AgentApprovalList, AgentApprovalError>;
    /** Emits the waiting cards on subscribe and after every change. */
    readonly subscribe: Stream.Stream<AgentApprovalList, AgentApprovalError>;
    readonly answer: (
      input: AgentApprovalAnswerInput,
    ) => Effect.Effect<AgentApprovalAnswerResult, AgentApprovalError | AgentSecretError>;
    readonly requestSpend: (
      threadId: ThreadId,
      input: SpendRequestMcpInput,
    ) => Effect.Effect<SpendRequestMcpResult, AgentApprovalError>;
    /** Only the agent that asked can read its request. */
    readonly spendStatus: (
      threadId: ThreadId,
      requestId: string,
    ) => Effect.Effect<SpendRequestMcpResult, AgentApprovalError>;
    readonly requestSignIn: (
      threadId: ThreadId,
      input: SignInNeededMcpInput,
    ) => Effect.Effect<SignInNeededMcpResult, AgentApprovalError>;
    /**
     * Waiting cards whose browser the server can look at (an agent's computer or the shared
     * browser), each with the browser it points at now. Cards for a device's own tab are not here.
     */
    readonly watchableSignIns: Effect.Effect<ReadonlyArray<WatchableSignIn>, AgentApprovalError>;
    /**
     * Closes a waiting card because its browser is past the sign-in page, with every conversation
     * sharing it, and resumes their agents. False when it was no longer waiting.
     */
    readonly closeSignedIn: (id: string) => Effect.Effect<boolean, AgentApprovalError>;
  }
>()("t3/agents/AgentApprovals") {}

export interface WatchableSignIn {
  readonly id: string;
  readonly threadId: string;
  readonly host: string;
  /** The computer whose browser the card points at: the shared browser when that is on. */
  readonly computerAgentId: string;
}

const failure = (reason: AgentApprovalError["reason"]) => new AgentApprovalError({ reason });
const storage = () => failure("storage");
const nowMillis = Effect.map(DateTime.now, DateTime.toEpochMillis);
const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));
const decodeApproval = Schema.decodeUnknownEffect(AgentApproval);

// oxlint-disable-next-line no-control-regex
const HIDDEN_CHARACTERS = /[\u0000-\u001F\u007F-\u009F​-‏‪-‮⁦-⁩]/g;
/** Text an agent wrote, made safe to show: one line, no control or bidi characters, bounded. */
const clean = (text: string, max: number) =>
  text
    .replace(/[\t\r\n]+/g, " ")
    .replace(HIDDEN_CHARACTERS, "")
    .trim()
    .slice(0, max)
    .trim();

const AMOUNT = /^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/;
const CURRENCY = /^[A-Z]{3}$/;

/** An https link (or http on localhost), or null when the text is not one. */
const safeUrl = (raw: string): URL | null => {
  try {
    const url = new URL(raw.trim());
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return null;
    // Credentials in a link would land in the card and the database.
    if (url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
};

interface SpendRow {
  readonly id: string;
  readonly agent_id: string;
  readonly thread_id: string;
  readonly amount: string;
  readonly currency: string;
  readonly payee: string;
  readonly purpose: string;
  readonly link: string | null;
  readonly status: string;
  readonly created_at: string;
  readonly expires_at: string;
  readonly resolved_at: string | null;
  readonly owner_note: string | null;
}

interface SignInRow {
  readonly id: string;
  readonly agent_id: string;
  readonly thread_id: string;
  readonly url: string;
  readonly host: string;
  readonly tab_id: string | null;
  /** Insertion order, so the card's identity stays put when a later row is renewed. */
  readonly seq?: number;
  /** Added by the ComputerActions migration; absent on rows read through older queries. */
  readonly computer_agent_id?: string | null;
  readonly wall: string;
  readonly status: string;
  readonly created_at: string;
  readonly resolved_at: string | null;
}

const SIGN_IN_IDLE_MS = 24 * 60 * 60 * 1000;

/**
 * Why a waiting sign-in card closes with the thread that asked, or null while that thread may
 * still use it: the thread is gone, archived, settled, or idle for more than 24 hours.
 */
export function signInCloseReason(input: {
  readonly thread: Pick<
    OrchestrationV2ThreadShell,
    | "archivedAt"
    | "settledOverride"
    | "settledAt"
    | "activityRunStatus"
    | "latestUserMessageAt"
    | "latestRunRequestedAt"
    | "latestRunStartedAt"
    | "latestRunCompletedAt"
  > | null;
  readonly askedAtMs: number;
  readonly nowMs: number;
}): string | null {
  const { thread } = input;
  if (thread === null) return "Closed: Thread Removed";
  if (thread.archivedAt != null) return "Closed: Thread Archived";
  const settled =
    thread.settledOverride === "settled" ||
    (thread.settledAt != null && thread.settledOverride !== "active");
  if (settled) return "Closed: Thread Settled";
  if (thread.activityRunStatus != null) return null;
  const activity = [
    thread.latestUserMessageAt,
    thread.latestRunRequestedAt,
    thread.latestRunStartedAt,
    thread.latestRunCompletedAt,
  ]
    .map((value) => (value == null ? Number.NaN : DateTime.toEpochMillis(value)))
    .filter((value) => !Number.isNaN(value));
  const lastMs = Math.max(input.askedAtMs, ...activity);
  return input.nowMs - lastMs > SIGN_IN_IDLE_MS ? "Closed: Thread Idle for 24 Hours" : null;
}

const signInGroupKey = (row: SignInRow): string => `${row.host}|${row.computer_agent_id ?? ""}`;

const signInBrowser = (computerAgentId: string | null | undefined): SignInBrowser =>
  computerAgentId === SHARED_BROWSER_AGENT_ID
    ? "shared"
    : computerAgentId != null
      ? "computer"
      : "tab";

const spendStatusOf = (row: SpendRow, now: number): SpendStatus =>
  row.status === "pending" && Date.parse(row.expires_at) <= now
    ? "expired"
    : (row.status as SpendStatus);

const toSpendResult = (row: SpendRow, now: number): SpendRequestMcpResult => ({
  requestId: row.id,
  status: spendStatusOf(row, now),
  expiresAt: row.expires_at,
  ...(row.resolved_at === null ? {} : { decidedAt: row.resolved_at }),
  ...(row.owner_note === null ? {} : { ownerNote: row.owner_note }),
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const crypto = yield* Crypto.Crypto;
  const secrets = yield* AgentSecrets.AgentSecrets;
  const agents = yield* AgentWorkspace.AgentWorkspace;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const settings = yield* Effect.serviceOption(ServerSettingsService);
  const changes = yield* PubSub.sliding<void>(1);
  const notifyChanged = PubSub.publish(changes, undefined).pipe(Effect.asVoid);

  const sharedBrowserOn = Option.match(settings, {
    onNone: () => Effect.succeed(false),
    onSome: (service) =>
      service.getSettings.pipe(
        Effect.map((current) => current.director2.sharedBrowser),
        Effect.orElseSucceed(() => false),
      ),
  });
  // Preview tools open every web address in the shared browser when it is on, so a sign-in in the
  // thread's own computer or a device tab would never reach them. Read here, not stored, so cards
  // already waiting follow the switch too.
  const cardComputer = (row: SignInRow, sharedOn: boolean) =>
    sharedOn ? SHARED_BROWSER_AGENT_ID : (row.computer_agent_id ?? null);

  const randomId = (prefix: string) =>
    crypto.randomUUIDv4.pipe(
      Effect.map((uuid) => `${prefix}:${uuid}`),
      Effect.mapError(storage),
    );

  const agentFor = (threadId: ThreadId) =>
    secrets
      .agentForThread(threadId)
      .pipe(
        Effect.mapError((error) =>
          error.reason === "not_an_agent_thread" ? failure("not_an_agent_thread") : storage(),
        ),
      );

  const labelFor = (agentId: string, threadId: string) =>
    AgentSecrets.threadOfSecretOwner(agentId) !== null
      ? threads.getThreadShell(ThreadId.make(threadId)).pipe(
          Effect.map((shell) => shell?.title || "This session"),
          Effect.orElseSucceed(() => "This session"),
        )
      : agents.read(agentId).pipe(
          Effect.map((agent) => agent.profile.name || "Unnamed agent"),
          Effect.orElseSucceed(() => "An agent"),
        );

  /** Masks every value the asking agent holds in text it wrote; drops the text if they cannot be read. */
  const maskFor = (threadId: ThreadId, texts: ReadonlyArray<string>) =>
    secrets.valuesForThread(threadId).pipe(
      Effect.map((values) => {
        const needles = values
          .map((value) => Redacted.value(value))
          .filter((value) => value.trim().length >= AGENT_SECRET_VALUE_MIN_LENGTH)
          .flatMap((value) => [...new Set([value, value.trim()])])
          .toSorted((a, b) => b.length - a.length);
        return texts.map((text) =>
          needles.reduce((current, needle) => current.split(needle).join("[secret]"), text),
        );
      }),
      Effect.mapError(storage),
    );

  const pendingCount = (agentId: string, now: number) =>
    sql<{ readonly n: number }>`
      SELECT
        (SELECT COUNT(*) FROM workbench_spend_requests
          WHERE agent_id = ${agentId} AND status = 'pending' AND expires_at > ${iso(now)})
        + (SELECT COUNT(*) FROM workbench_sign_in_requests
          WHERE agent_id = ${agentId} AND status = 'pending') AS n
    `.pipe(
      Effect.map((rows) => rows[0]?.n ?? 0),
      Effect.mapError(storage),
    );

  const expireDueSpendRequests = (now: number) =>
    sql`UPDATE workbench_spend_requests SET status = 'expired', resolved_at = expires_at
        WHERE status = 'pending' AND expires_at <= ${iso(now)}`.pipe(Effect.mapError(storage));

  // Also clears cards that were already pending before the window existed.
  const expireStaleSignIns = (now: number) =>
    sql<{ readonly id: string }>`
      UPDATE workbench_sign_in_requests SET status = 'expired', resolved_at = ${iso(now)}
      WHERE status = 'pending' AND created_at <= ${iso(now - AgentSecrets.SIGN_IN_WINDOW_MS)}
      RETURNING id
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.mapError(storage),
    );

  // A card whose thread was put away, or went quiet, closes with it and says why.
  const closeSignInsWithThread = (now: number) =>
    Effect.gen(function* () {
      const waiting = yield* sql<{
        readonly id: string;
        readonly thread_id: string;
        readonly created_at: string;
      }>`SELECT id, thread_id, created_at FROM workbench_sign_in_requests WHERE status = 'pending'`;
      let closed = false;
      for (const row of waiting) {
        if (!row.thread_id) continue;
        const thread = yield* threads
          .getThreadShell(ThreadId.make(row.thread_id))
          .pipe(Effect.orElseSucceed(() => undefined));
        // A failed lookup is not a removed thread: keep the card.
        if (thread === undefined) continue;
        const reason = signInCloseReason({
          thread: thread === null || thread.deletedAt != null ? null : thread,
          askedAtMs: Date.parse(row.created_at),
          nowMs: now,
        });
        if (reason === null) continue;
        yield* sql`
          UPDATE workbench_sign_in_requests
          SET status = 'dismissed', resolved_at = ${iso(now)}, closed_reason = ${reason}
          WHERE id = ${row.id} AND status = 'pending'
        `;
        closed = true;
      }
      return closed;
    }).pipe(Effect.mapError(storage));

  const list: AgentApprovals["Service"]["list"] = Effect.gen(function* () {
    const now = yield* nowMillis;
    yield* expireDueSpendRequests(now);
    const closedWithThread = yield* closeSignInsWithThread(now);
    if ((yield* expireStaleSignIns(now)) || closedWithThread) yield* notifyChanged;
    const uses = yield* secrets.listUseRequests.pipe(Effect.mapError(storage));
    const spends = yield* sql<SpendRow>`
      SELECT * FROM workbench_spend_requests
      WHERE status = 'pending' AND expires_at > ${iso(now)} ORDER BY created_at, rowid
    `.pipe(Effect.mapError(storage));
    const sharedOn = yield* sharedBrowserOn;
    const signIns = (yield* sql<SignInRow>`
      SELECT *, rowid AS seq FROM workbench_sign_in_requests WHERE status = 'pending'
      ORDER BY created_at, rowid
    `.pipe(Effect.mapError(storage))).map((row) => ({
      ...row,
      computer_agent_id: cardComputer(row, sharedOn),
    }));
    const threadContexts = yield* loadThreadContextMapBestEffort(sql, [
      ...spends.map((row) => row.thread_id),
      ...signIns.map((row) => row.thread_id),
    ]);
    const spendCards = yield* Effect.forEach(spends, (row) =>
      Effect.flatMap(labelFor(row.agent_id, row.thread_id), (agentLabel) =>
        decodeApproval({
          _tag: "spend",
          id: row.id,
          agentId: row.agent_id,
          agentLabel,
          threadId: row.thread_id,
          ...pickThreadContext(threadContexts.get(row.thread_id)),
          amount: row.amount,
          currency: row.currency,
          payee: row.payee,
          purpose: row.purpose,
          link: row.link,
          createdAt: row.created_at,
          expiresAt: row.expires_at,
        }).pipe(Effect.mapError(storage)),
      ),
    );
    // One card per site: conversations waiting on the same site (and the same computer, if the
    // page is on one) share the card of the one that asked first. Other sites never merge.
    const groups = new Map<string, SignInRow[]>();
    for (const row of signIns) {
      const key = signInGroupKey(row);
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    const signInCards = yield* Effect.forEach(
      [...groups.values()].flatMap((rows) => {
        const [row, ...rest] = rows.toSorted((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
        if (row === undefined) return [];
        const also = [
          ...new Set(rest.map((entry) => entry.thread_id).filter((id) => id !== row.thread_id)),
        ];
        return [{ row, also }];
      }),
      ({ row, also }) =>
        Effect.flatMap(labelFor(row.agent_id, row.thread_id), (agentLabel) =>
          decodeApproval({
            _tag: "sign_in",
            id: row.id,
            agentId: row.agent_id,
            agentLabel,
            threadId: row.thread_id,
            ...pickThreadContext(threadContexts.get(row.thread_id)),
            url: row.url,
            host: row.host,
            tabId: row.tab_id,
            computerAgentId: row.computer_agent_id ?? null,
            wall: row.wall,
            createdAt: row.created_at,
            ...(also.length === 0 ? {} : { alsoThreadIds: also }),
          }).pipe(Effect.mapError(storage)),
        ),
    );
    return {
      approvals: [...uses, ...spendCards, ...signInCards].toSorted((left, right) =>
        left.createdAt.localeCompare(right.createdAt),
      ),
    };
  }).pipe(Effect.withSpan("AgentApprovals.list"));

  // Spend expiry passes on its own, so the list is also re-read once a minute.
  const subscribe: AgentApprovals["Service"]["subscribe"] = Stream.unwrap(
    Effect.gen(function* () {
      const own = yield* PubSub.subscribe(changes);
      return Stream.concat(
        Stream.fromEffect(list),
        Stream.mergeAll(
          [
            Stream.fromSubscription(own),
            secrets.useRequestChanges,
            Stream.tick(Duration.minutes(1)).pipe(Stream.drop(1)),
          ],
          { concurrency: "unbounded" },
        ).pipe(Stream.mapEffect(() => list)),
      );
    }),
  );

  const answerSpend = (input: Extract<AgentApprovalAnswerInput, { _tag: "spend" }>) =>
    Effect.gen(function* () {
      const row =
        (yield* sql<SpendRow>`SELECT * FROM workbench_spend_requests WHERE id = ${input.id}`.pipe(
          Effect.mapError(storage),
        ))[0];
      if (row === undefined) return yield* failure("not_found");
      const now = yield* nowMillis;
      const current = spendStatusOf(row, now);
      if (current === "expired") return yield* failure("expired");
      if (current !== "pending") return yield* failure("resolved");
      const note = input.note === undefined ? null : clean(input.note, SPEND_NOTE_MAX) || null;
      if (note !== null && containsCardNumber(note)) return yield* failure("card_data");
      const status = input.decision === "approve" ? "approved" : "denied";
      // Only one answer can win, and only before the request runs out.
      const updated = yield* sql<SpendRow>`
        UPDATE workbench_spend_requests
        SET status = ${status}, resolved_at = ${iso(now)}, owner_note = ${note}
        WHERE id = ${row.id} AND status = 'pending' AND expires_at > ${iso(now)}
        RETURNING *
      `.pipe(Effect.mapError(storage));
      if (updated[0] === undefined) return yield* failure("resolved");
      yield* notifyChanged;
      yield* queueThreadNotice(threads, {
        threadId: ThreadId.make(row.thread_id),
        key: `agent-spend-${status}:${row.id}`,
        text: spendAnsweredMessage(row.id, status, note),
      });
      return { kind: "spend" as const, id: row.id, status };
    });

  /**
   * Resolves a waiting card and every conversation sharing it. `done` resumes each agent with the
   * given notice; dismissing only takes the card away. Null when it was no longer waiting.
   */
  const resolveSignIn = (
    id: string,
    status: "done" | "dismissed",
    notice: (host: string, browser: SignInBrowser) => string,
    noticeKey: string,
  ) =>
    Effect.gen(function* () {
      const now = yield* nowMillis;
      const updated = yield* sql<SignInRow>`
        UPDATE workbench_sign_in_requests SET status = ${status}, resolved_at = ${iso(now)}
        WHERE id = ${id} AND status = 'pending'
        RETURNING *
      `.pipe(Effect.mapError(storage));
      const row = updated[0];
      if (row === undefined) return null;
      // The card stands for every conversation waiting on this site: resolve them together.
      const sharedOn = yield* sharedBrowserOn;
      const siblings = yield* sql<SignInRow>`
        UPDATE workbench_sign_in_requests SET status = ${status}, resolved_at = ${iso(now)}
        WHERE status = 'pending' AND host = ${row.host}
          AND (${sharedOn ? 1 : 0} = 1 OR computer_agent_id IS ${row.computer_agent_id ?? null})
        RETURNING *
      `.pipe(Effect.mapError(storage));
      yield* notifyChanged;
      if (status === "done") {
        for (const resolved of [row, ...siblings]) {
          yield* queueThreadNotice(threads, {
            threadId: ThreadId.make(resolved.thread_id),
            key: `${noticeKey}:${resolved.id}`,
            text: notice(resolved.host, signInBrowser(cardComputer(resolved, sharedOn))),
          });
        }
      }
      return row;
    });

  const answerSignIn = (input: Extract<AgentApprovalAnswerInput, { _tag: "sign_in" }>) =>
    Effect.gen(function* () {
      const status = input.decision === "done" ? "done" : "dismissed";
      const row = yield* resolveSignIn(input.id, status, signInDoneMessage, "agent-sign-in-done");
      if (row === null) {
        const exists = yield* sql<{ readonly id: string }>`
          SELECT id FROM workbench_sign_in_requests WHERE id = ${input.id}
        `.pipe(Effect.mapError(storage));
        return yield* failure(exists[0] === undefined ? "not_found" : "resolved");
      }
      return { kind: "sign_in" as const, id: row.id, status };
    });

  const watchableSignIns: AgentApprovals["Service"]["watchableSignIns"] = Effect.gen(function* () {
    const now = yield* nowMillis;
    const sharedOn = yield* sharedBrowserOn;
    const rows = yield* sql<SignInRow>`
      SELECT * FROM workbench_sign_in_requests WHERE status = 'pending'
        AND created_at > ${iso(now - AgentSecrets.SIGN_IN_WINDOW_MS)}
      ORDER BY created_at, rowid
    `.pipe(Effect.mapError(storage));
    return rows.flatMap((row) => {
      const computerAgentId = cardComputer(row, sharedOn);
      return computerAgentId === null
        ? []
        : [{ id: row.id, threadId: row.thread_id, host: row.host, computerAgentId }];
    });
  });

  const closeSignedIn: AgentApprovals["Service"]["closeSignedIn"] = (id) =>
    resolveSignIn(id, "done", signInSeenMessage, "agent-sign-in-seen").pipe(
      Effect.map((row) => row !== null),
    );

  const answer: AgentApprovals["Service"]["answer"] = Effect.fn("AgentApprovals.answer")(
    function* (input) {
      switch (input._tag) {
        case "secret_use": {
          const result = yield* secrets.answerUse({ id: input.id, decision: input.decision });
          return { kind: "secret_use" as const, id: input.id, status: result.status };
        }
        case "spend":
          return yield* answerSpend(input);
        case "sign_in":
          return yield* answerSignIn(input);
      }
    },
  );

  const requestSpend: AgentApprovals["Service"]["requestSpend"] = Effect.fn(
    "AgentApprovals.requestSpend",
  )(function* (threadId, input) {
    const agent = yield* agentFor(threadId);
    const amount = input.amount.trim();
    if (!AMOUNT.test(amount) || Number(amount) <= 0) return yield* failure("invalid_amount");
    const currency = input.currency.trim().toUpperCase();
    if (!CURRENCY.test(currency)) return yield* failure("invalid_currency");
    const payee = clean(input.payee, SPEND_TEXT_MAX) || "Not given";
    const purpose = clean(input.purpose, SPEND_TEXT_MAX) || "Not given";
    const link = input.link === undefined || input.link.trim() === "" ? null : safeUrl(input.link);
    if (input.link !== undefined && input.link.trim() !== "" && link === null)
      return yield* failure("invalid_url");
    // Only where the link points: a query or fragment can carry a session id or a token.
    const linkText =
      link === null ? null : `${link.origin}${link.pathname}`.slice(0, SIGN_IN_URL_MAX);
    // No card data in any field, including a link's query.
    const decodedLink = (() => {
      try {
        return decodeURIComponent(linkText ?? "");
      } catch {
        return linkText ?? "";
      }
    })();
    if ([payee, purpose, input.link ?? "", linkText ?? "", decodedLink].some(containsCardNumber))
      return yield* failure("card_data");
    const [maskedPayee = payee, maskedPurpose = purpose, maskedLink = linkText ?? ""] =
      yield* maskFor(threadId, [payee, purpose, linkText ?? ""]);
    // Serialize matching and insertion so simultaneous retries share one owner decision.
    const row = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const now = yield* nowMillis;
          yield* expireDueSpendRequests(now);
          const candidates = yield* sql<SpendRow>`
            SELECT * FROM workbench_spend_requests
            WHERE status = 'pending' AND thread_id = ${threadId}
              AND CAST(amount AS NUMERIC) = CAST(${amount} AS NUMERIC) AND currency = ${currency}
            ORDER BY created_at, rowid
          `.pipe(Effect.mapError(storage));
          // SQLite NOCASE folds ASCII only. Payees may contain international names.
          const payeeKey = maskedPayee.trim().toLowerCase();
          const pending = candidates.find(
            (candidate) => candidate.payee.trim().toLowerCase() === payeeKey,
          );
          if (pending) return { result: toSpendResult(pending, now), created: false };
          if ((yield* pendingCount(agent.agentId, now)) >= AGENT_APPROVALS_MAX_PENDING_PER_AGENT)
            return yield* failure("limit");
          const id = yield* randomId("spend");
          const expiresAt = iso(
            now + (input.expiresInMinutes ?? SPEND_EXPIRY_DEFAULT_MINUTES) * 60_000,
          );
          const rows = yield* sql<SpendRow>`
            INSERT INTO workbench_spend_requests
              (id, agent_id, thread_id, amount, currency, payee, purpose, link, status, created_at,
               expires_at, resolved_at, owner_note)
            VALUES (${id}, ${agent.agentId}, ${threadId}, ${amount}, ${currency}, ${maskedPayee},
              ${maskedPurpose}, ${linkText === null ? null : maskedLink}, 'pending', ${iso(now)},
              ${expiresAt}, NULL, NULL)
            RETURNING *
          `.pipe(Effect.mapError(storage));
          if (rows[0] === undefined) return yield* storage();
          return { result: toSpendResult(rows[0], now), created: true };
        }),
      )
      .pipe(Effect.catchTag("SqlError", () => Effect.fail(storage())));
    if (row.created) yield* notifyChanged;
    return row.result;
  });

  const spendStatus: AgentApprovals["Service"]["spendStatus"] = Effect.fn(
    "AgentApprovals.spendStatus",
  )(function* (threadId, requestId) {
    const agent = yield* agentFor(threadId);
    const row = (yield* sql<SpendRow>`
      SELECT * FROM workbench_spend_requests WHERE id = ${requestId} AND agent_id = ${agent.agentId}
    `.pipe(Effect.mapError(storage)))[0];
    if (row === undefined) return yield* failure("not_found");
    return toSpendResult(row, yield* nowMillis);
  });

  const requestSignIn: AgentApprovals["Service"]["requestSignIn"] = Effect.fn(
    "AgentApprovals.requestSignIn",
  )(function* (threadId, input) {
    const agent = yield* agentFor(threadId);
    const url = safeUrl(input.url);
    if (url === null) return yield* failure("invalid_url");
    const now = yield* nowMillis;
    yield* expireStaleSignIns(now);
    // One card per conversation and site: asking again while it waits returns the same card.
    const same = (yield* sql<SignInRow>`
      SELECT * FROM workbench_sign_in_requests
      WHERE thread_id = ${threadId} AND host = ${url.host} AND status = 'pending'
    `.pipe(Effect.mapError(storage)))[0];
    const sharedOn = yield* sharedBrowserOn;
    if (same !== undefined) {
      yield* sql`
        UPDATE workbench_sign_in_requests SET created_at = ${iso(now)} WHERE id = ${same.id}
      `.pipe(Effect.mapError(storage));
      return {
        requestId: same.id,
        status: "waiting" as const,
        host: same.host,
        ownerSees: signInCardPlace(signInBrowser(cardComputer(same, sharedOn))),
      };
    }
    if ((yield* pendingCount(agent.agentId, now)) >= AGENT_APPROVALS_MAX_PENDING_PER_AGENT)
      return yield* failure("limit");
    const id = yield* randomId("signin");
    // Only the site: a path or query can carry a reset or magic-link token, so neither is kept.
    if (containsCardNumber(input.url)) return yield* failure("card_data");
    const shown = url.origin.slice(0, SIGN_IN_URL_MAX);
    const onComputer = input.computer === true;
    const tabId = onComputer || input.tabId === undefined ? null : clean(input.tabId, 240) || null;
    const computerAgentId = onComputer ? agent.agentId : null;
    yield* sql`
      INSERT INTO workbench_sign_in_requests
        (id, agent_id, thread_id, url, host, tab_id, computer_agent_id, wall, status, created_at, resolved_at)
      VALUES (${id}, ${agent.agentId}, ${threadId}, ${shown}, ${url.host}, ${tabId},
        ${computerAgentId}, ${input.wall ?? "login"}, 'pending', ${iso(now)}, NULL)
    `.pipe(Effect.mapError(storage));
    yield* notifyChanged;
    return {
      requestId: id,
      status: "waiting" as const,
      host: url.host,
      ownerSees: signInCardPlace(sharedOn ? "shared" : signInBrowser(computerAgentId)),
    };
  });

  return AgentApprovals.of({
    list,
    subscribe,
    answer,
    requestSpend,
    spendStatus,
    requestSignIn,
    watchableSignIns,
    closeSignedIn,
  });
});

export const layer = Layer.effect(AgentApprovals, make);
