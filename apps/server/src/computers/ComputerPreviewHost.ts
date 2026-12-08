/**
 * ComputerPreviewHost - answers an agent's `preview_*` tools in the Chromium of its own computer.
 *
 * The preview broker hands requests to any host in the environment and has no notion of which
 * agent a host belongs to, so an agent's computer is not registered there: an agent's preview
 * calls are routed here instead (see the preview toolkit's `invoke`), and only to that agent's
 * own computer. Pages are driven through the computer's DevTools pipe with the same page agent and
 * Playwright selector engine as the phone's browser, so locators and results mean the same thing.
 *
 * Supported: status, open, navigate, snapshot, click, type, press, scroll, evaluate, waitFor.
 * Recording, resize and appearance are not; the screen itself is the `computer` tool's job.
 * Input is synthetic DOM events, as on the phone; a page that only accepts trusted input needs the
 * `computer` tool.
 *
 * With `director2.sharedBrowser` on, a web address (`url` target) opens in one shared computer
 * whose Chromium keeps the owner's sign-ins. Every thread gets its own tabs there: a thread sees,
 * names and drives only the tabs it opened, and never falls back to another thread's tab.
 * Dev-server previews, recording and resize stay on the existing route.
 *
 * Tabs in the shared browser do not pile up: each costs a renderer process with some 40 threads,
 * and on 2026-11-11 22 of them used up the container's pids limit, after which Chromium could not
 * start a thread and every preview call timed out. A thread keeps at most
 * `MAX_SHARED_TABS_PER_THREAD` tabs, a tab nobody used for `SHARED_TAB_IDLE` is closed, and so is
 * a tab no thread owns (left by an earlier server process, whose ownership was only in memory)
 * once it has been seen for `UNOWNED_TAB_IDLE`. Sign-ins live in the profile, not the tab, so
 * closing a tab never signs anyone out. See `reapTabs` for what is never closed.
 *
 * @module ComputerPreviewHost
 */
import { ThreadId } from "@t3tools/contracts";
import type {
  PreviewAutomationError,
  PreviewAutomationOperation,
  PreviewAutomationStatus,
} from "@t3tools/contracts";
import { PLAYWRIGHT_INJECTED_SOURCE } from "@t3tools/shared/playwrightInjectedSource";
import {
  previewPageAgentScript,
  previewPlaywrightInstallScript,
} from "@t3tools/shared/previewPageAgent";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as AgentSecrets from "../agents/AgentSecrets.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { classifyResponseError } from "../mcp/PreviewAutomationBroker.ts";
import { type CdpClient, makeCdpClient } from "./ComputerCdp.ts";
import * as ServerSettings from "../serverSettings.ts";
import { computerIdFor, SHARED_BROWSER_AGENT_ID } from "./computerLayout.ts";
import { ComputerService } from "./ComputerService.ts";
import { CDP_UPGRADE } from "./ComputerSocketProxy.ts";
import { isSignInPage, PAGE_STATE, type PageState } from "./signInPage.ts";

const SUPPORTED: ReadonlySet<PreviewAutomationOperation> = new Set([
  "status",
  "open",
  "navigate",
  "snapshot",
  "click",
  "type",
  "press",
  "scroll",
  "evaluate",
  "waitFor",
]);
const DEFAULT_TIMEOUT_MS = 15_000;
/** Opening one more closes the thread's least recently used tab in the shared browser. */
export const MAX_SHARED_TABS_PER_THREAD = 4;
/** A thread's tab in the shared browser is closed after this long without a call that used it. */
export const SHARED_TAB_IDLE = Duration.hours(2);
/** A shared-browser tab no thread owns is closed this long after this process first saw it. */
const UNOWNED_TAB_IDLE = Duration.hours(2);
/** Closed tab ids kept per thread, so naming one gets a clear answer instead of "not open". */
const CLOSED_TABS_REMEMBERED = 32;
const REAP_TIMEOUT = Duration.seconds(20);
const READY_POLL = Duration.millis(100);

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const PLAYWRIGHT_INSTALL = previewPlaywrightInstallScript(PLAYWRIGHT_INJECTED_SOURCE);
const PAGE_AGENT = previewPageAgentScript();

const Targets = Schema.Struct({
  targetInfos: Schema.Array(
    Schema.Struct({
      targetId: Schema.String,
      type: Schema.String,
      url: Schema.String,
      title: Schema.String,
    }),
  ),
});
const decodeTargets = Schema.decodeUnknownOption(Targets);
const decodeTargetId = Schema.decodeUnknownOption(Schema.Struct({ targetId: Schema.String }));
const decodeSession = Schema.decodeUnknownOption(Schema.Struct({ sessionId: Schema.String }));
const EvaluateReply = Schema.Struct({
  result: Schema.Struct({ value: Schema.optional(Schema.Unknown) }),
  exceptionDetails: Schema.optional(Schema.Unknown),
});
const decodeEvaluate = Schema.decodeUnknownOption(EvaluateReply);
const AgentReply = Schema.Struct({
  ok: Schema.Boolean,
  value: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.Struct({ tag: Schema.String, message: Schema.String })),
});
const decodeAgentReply = Schema.decodeUnknownOption(AgentReply);
const decodeScreenshot = Schema.decodeUnknownOption(Schema.Struct({ data: Schema.String }));

export interface ComputerPreviewInvokeInput {
  readonly scope: McpInvocationContext.McpInvocationScope;
  readonly agentId: string;
  readonly operation: PreviewAutomationOperation;
  readonly input: unknown;
  readonly tabId?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

export class ComputerPreviewHost extends Context.Service<
  ComputerPreviewHost,
  {
    /**
     * The calling agent when its preview tools should use its own computer: it holds the
     * `computer` capability and the thread is an agent's. Null otherwise.
     */
    readonly agentFor: (
      scope: McpInvocationContext.McpInvocationScope,
    ) => Effect.Effect<string | null>;
    /**
     * Where one preview call goes: the shared browser (its agent id), the calling agent's own
     * computer, or null for the broker. Shared only for web addresses and for tabs the thread owns.
     */
    readonly routeFor: (
      scope: McpInvocationContext.McpInvocationScope,
      request: { readonly input: unknown; readonly tabId?: string | undefined },
    ) => Effect.Effect<string | null>;
    /**
     * Whether a computer's browser shows a sign-in page, for closing a sign-in card once it does
     * not. In the shared browser only the thread's own tabs count. `unknown` when the computer is
     * off, no tab is open, a page is still loading or the browser does not answer.
     */
    readonly signInState: (computerAgentId: string, threadId: string) => Effect.Effect<SignInState>;
    /** Closes the thread's tabs in the shared browser, for example when the thread ends. */
    readonly releaseThread: (threadId: string) => Effect.Effect<void>;
    /**
     * Closes the shared browser's tabs of ended threads, tabs unused past the idle limit and tabs
     * no thread owns. Runs every minute on its own.
     */
    readonly reapTabs: Effect.Effect<void>;
    readonly invoke: (
      input: ComputerPreviewInvokeInput,
    ) => Effect.Effect<
      { readonly result: unknown; readonly tabId: string | null },
      PreviewAutomationError
    >;
  }
>()("t3/computers/ComputerPreviewHost") {}

/**
 * Builds the error an agent sees. `server` messages (lease holder, owner in control, computer off)
 * are shown to it; `page` ones come from page output and stay only in the cause.
 */
type HostError = (
  tag: string,
  message: string,
  source?: "server" | "page",
) => PreviewAutomationError;

export type SignInState = "signing_in" | "signed_in" | "unknown";

interface Page {
  readonly targetId: string;
  readonly url: string;
  readonly title: string;
}

let requestSequence = 0;

const make = Effect.gen(function* () {
  const computers = yield* ComputerService;
  const secrets = yield* AgentSecrets.AgentSecrets;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  /** The tab each agent (or, in the shared browser, each thread) last used. */
  const currentTab = new Map<string, string>();
  /** The shared browser's tabs by the thread that opened them. */
  const ownedTabs = new Map<string, Set<string>>();
  /** When each owned tab in the shared browser was last the target of a call. */
  const tabUsedAt = new Map<string, number>();
  /** When this process first saw each shared-browser tab that no thread owns. */
  const unownedSince = new Map<string, number>();
  /** Tabs closed for a thread by the limits below, so it is told why the id no longer works. */
  const closedTabs = new Map<string, Set<string>>();
  /**
   * Conversations drive the shared browser at the same time, each in its own tabs. Clicks and
   * typing run inside the page, so a background tab takes them; only a screenshot needs its tab
   * in front, so that step takes turns.
   */
  const frontTab = yield* Semaphore.make(1);

  const agentFor = (scope: McpInvocationContext.McpInvocationScope) =>
    scope.capabilities.has("computer")
      ? secrets.agentForThread(scope.threadId).pipe(
          Effect.map((agent) => (agent.archived ? null : agent.agentId)),
          Effect.orElseSucceed(() => null),
        )
      : Effect.succeed(null);

  const sharedOn = serverSettings.getSettings.pipe(
    Effect.map((current) => current.director2.sharedBrowser),
    Effect.orElseSucceed(() => false),
  );

  const routeFor: ComputerPreviewHost["Service"]["routeFor"] = (scope, request) =>
    sharedOn.pipe(
      Effect.flatMap((on) => {
        if (!on) return agentFor(scope);
        const owned = ownedTabs.get(scope.threadId);
        const toShared =
          request.tabId !== undefined
            ? owned?.has(request.tabId) === true ||
              closedTabs.get(scope.threadId)?.has(request.tabId) === true
            : urlOf(request.input) !== undefined ||
              ((owned?.size ?? 0) > 0 && !asksForOtherTarget(request.input));
        return toShared ? Effect.succeed(SHARED_BROWSER_AGENT_ID) : agentFor(scope);
      }),
    );

  const releaseThread = (threadId: string) =>
    Effect.gen(function* () {
      const owned = ownedTabs.get(threadId);
      ownedTabs.delete(threadId);
      closedTabs.delete(threadId);
      currentTab.delete(`thread:${threadId}`);
      if (owned === undefined || owned.size === 0) return;
      for (const targetId of owned) tabUsedAt.delete(targetId);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const socket = yield* computers.openStream(SHARED_BROWSER_AGENT_ID, CDP_UPGRADE);
          const cdp = yield* makeCdpClient(socket);
          for (const targetId of owned) {
            yield* cdp.send("Target.closeTarget", { targetId }).pipe(Effect.ignore);
          }
        }),
      );
    }).pipe(Effect.ignore);

  /**
   * Closes the tabs of threads that were archived or deleted. A sweep rather than an event: tabs
   * are only held in memory here, so a thread this process never saw has none to close.
   */
  const sweepEndedThreads = Effect.suspend(() =>
    Effect.forEach(
      [...ownedTabs.keys()],
      (threadId) =>
        threads.getThreadShell(ThreadId.make(threadId)).pipe(
          Effect.flatMap((shell) =>
            shell === null || shell.archivedAt != null ? releaseThread(threadId) : Effect.void,
          ),
          Effect.ignore,
        ),
      { discard: true },
    ),
  );

  /**
   * Brings the three tab maps in line with what the shared browser has open: closed tabs are
   * forgotten, and a tab no thread owns starts its clock the first time it is seen.
   */
  const noteSharedPages = (pages: ReadonlyArray<Page>, now: number) => {
    const open = new Set(pages.map((page) => page.targetId));
    const owned = new Set<string>();
    for (const tabs of ownedTabs.values()) {
      for (const id of tabs) {
        if (open.has(id)) owned.add(id);
        else tabs.delete(id);
      }
    }
    for (const id of tabUsedAt.keys()) if (!owned.has(id)) tabUsedAt.delete(id);
    // An owned tab always has a clock, or it could never be found idle.
    for (const id of owned) if (!tabUsedAt.has(id)) tabUsedAt.set(id, now);
    for (const id of unownedSince.keys()) {
      if (!open.has(id) || owned.has(id)) unownedSince.delete(id);
    }
    for (const id of open) {
      if (!owned.has(id) && !unownedSince.has(id)) unownedSince.set(id, now);
    }
  };

  /** A waiting sign-in card keeps every tab of its thread. Unreadable cards count as waiting. */
  const signInOpen = (threadId: string) =>
    secrets.signInPending(ThreadId.make(threadId)).pipe(Effect.orElseSucceed(() => true));

  /** Closes one shared-browser tab. `threadId` is its owner, or null for a tab nobody owns. */
  const closeTab = (cdp: CdpClient, targetId: string, threadId: string | null) =>
    cdp.send("Target.closeTarget", { targetId }).pipe(
      Effect.ignore,
      Effect.andThen(
        Effect.sync(() => {
          tabUsedAt.delete(targetId);
          unownedSince.delete(targetId);
          if (threadId === null) return;
          ownedTabs.get(threadId)?.delete(targetId);
          if (currentTab.get(`thread:${threadId}`) === targetId) {
            currentTab.delete(`thread:${threadId}`);
          }
          const closed = closedTabs.get(threadId) ?? new Set<string>();
          closed.add(targetId);
          for (const id of closed) {
            if (closed.size <= CLOSED_TABS_REMEMBERED) break;
            closed.delete(id);
          }
          closedTabs.set(threadId, closed);
        }),
      ),
    );

  /** After a thread opened `keep`: closes its least recently used tabs beyond the limit. */
  const closeOverLimit = (cdp: CdpClient, threadId: string, owned: Set<string>, keep: string) =>
    Effect.gen(function* () {
      if (owned.size <= MAX_SHARED_TABS_PER_THREAD) return;
      if (yield* signInOpen(threadId)) return;
      const oldestFirst = [...owned]
        .filter((id) => id !== keep)
        .sort((left, right) => (tabUsedAt.get(left) ?? 0) - (tabUsedAt.get(right) ?? 0));
      for (const id of oldestFirst.slice(0, owned.size - MAX_SHARED_TABS_PER_THREAD)) {
        yield* closeTab(cdp, id, threadId);
      }
    });

  /**
   * The shared browser's housekeeping. Never closed: a tab of a thread with a waiting sign-in
   * card, a tab nobody owns that shows a sign-in page (the owner may be in the middle of it), any
   * unowned tab while the owner holds control in the live view (their clock restarts), and the
   * last tab, which would close the window. A thread's tab is only ever closed for that thread.
   * The browser is only contacted when something is due, and a tab that is due but kept starts
   * its clock again, so this does not keep an idle shared browser awake.
   */
  const reaping = yield* Semaphore.make(1);
  const reapTabsOnce = Effect.gen(function* () {
    yield* sweepEndedThreads;
    const now = yield* Clock.currentTimeMillis;
    if (computers.humanInControl(SHARED_BROWSER_AGENT_ID)) {
      for (const id of unownedSince.keys()) unownedSince.set(id, now);
    }
    const idleMs = Duration.toMillis(SHARED_TAB_IDLE);
    const unownedMs = Duration.toMillis(UNOWNED_TAB_IDLE);
    const due =
      [...tabUsedAt.values()].some((at) => now - at >= idleMs) ||
      [...unownedSince.values()].some((at) => now - at >= unownedMs);
    if (!due) return;
    yield* Effect.scoped(
      Effect.gen(function* () {
        // A raw stream only reaches a running computer: housekeeping never starts one.
        const socket = yield* computers.openStream(SHARED_BROWSER_AGENT_ID, CDP_UPGRADE).pipe(
          Effect.tapError(() =>
            // The browser is off, so every tab id it had is gone.
            Effect.sync(() => {
              tabUsedAt.clear();
              unownedSince.clear();
            }),
          ),
        );
        const cdp = yield* makeCdpClient(socket);
        const pages = yield* listPages(cdp);
        noteSharedPages(pages, now);
        let left = pages.length;
        let idleClosed = 0;
        let unownedClosed = 0;
        for (const [threadId, tabs] of ownedTabs) {
          const idle = [...tabs].filter((id) => now - (tabUsedAt.get(id) ?? now) >= idleMs);
          if (idle.length === 0) continue;
          const keepAll = yield* signInOpen(threadId);
          for (const id of idle) {
            if (keepAll || left <= 1) {
              tabUsedAt.set(id, now);
              continue;
            }
            yield* closeTab(cdp, id, threadId);
            left -= 1;
            idleClosed += 1;
          }
        }
        for (const page of pages) {
          const since = unownedSince.get(page.targetId);
          if (since === undefined || now - since < unownedMs) continue;
          const sessionId = yield* attach(cdp, page);
          const probe = (yield* evaluate(cdp, sessionId, PAGE_STATE).pipe(
            Effect.orElseSucceed(() => undefined),
          )) as PageState | undefined;
          if (left <= 1 || isSignInPage(probe, page.url)) {
            unownedSince.set(page.targetId, now);
            continue;
          }
          yield* closeTab(cdp, page.targetId, null);
          left -= 1;
          unownedClosed += 1;
        }
        if (idleClosed + unownedClosed > 0) {
          yield* Effect.logInfo("closed unused tabs in the shared browser", {
            idle: idleClosed,
            unowned: unownedClosed,
            left,
          });
        }
      }),
    ).pipe(
      Effect.timeoutOrElse({ duration: REAP_TIMEOUT, orElse: () => Effect.void }),
      Effect.ignore,
    );
  });
  const reapTabs = reaping.withPermits(1)(reapTabsOnce);
  yield* reapTabs.pipe(
    Effect.catchCause((cause) => Effect.logWarning("shared browser tab cleanup failed", { cause })),
    Effect.repeat(Schedule.spaced(Duration.minutes(1))),
    Effect.forkScoped,
  );

  const signInState: ComputerPreviewHost["Service"]["signInState"] = (computerAgentId, threadId) =>
    Effect.scoped(
      Effect.gen(function* () {
        // A raw stream only reaches a running computer: a card never starts one.
        const socket = yield* computers.openStream(computerAgentId, CDP_UPGRADE);
        const cdp = yield* makeCdpClient(socket);
        const allPages = yield* listPages(cdp);
        const owned = ownedTabs.get(threadId);
        const pages =
          computerAgentId === SHARED_BROWSER_AGENT_ID
            ? allPages.filter((page) => owned?.has(page.targetId) === true)
            : allPages;
        if (pages.length === 0) return "unknown" as const;
        let state: SignInState = "signed_in";
        for (const page of pages) {
          const sessionId = yield* attach(cdp, page);
          const probe = (yield* evaluate(cdp, sessionId, PAGE_STATE).pipe(
            Effect.orElseSucceed(() => undefined),
          )) as PageState | undefined;
          if (probe === undefined || probe.ready !== "complete") return "unknown" as const;
          if (isSignInPage(probe, page.url)) state = "signing_in";
        }
        return state;
      }),
    ).pipe(
      Effect.timeoutOrElse({
        duration: Duration.seconds(5),
        orElse: () => Effect.succeed("unknown" as const),
      }),
      Effect.orElseSucceed(() => "unknown" as const),
    );

  const invoke = (request: ComputerPreviewInvokeInput) => {
    const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const context = {
      operation: request.operation,
      environmentId: request.scope.environmentId,
      threadId: request.scope.threadId,
      providerSessionId: request.scope.providerSessionId,
      providerInstanceId: request.scope.providerInstanceId,
      clientId: `computer:${computerIdFor(request.agentId)}`.slice(0, 128),
      connectionId: "computer",
      requestId: `computer-${++requestSequence}`,
      ...(request.tabId === undefined ? {} : { tabId: request.tabId as never }),
      timeoutMs,
    };
    // These messages are the server's own words, so the agent is told them; a page's are not.
    const hostError: HostError = (tag, message, source = "server") =>
      classifyResponseError(
        context as never,
        { _tag: tag, message },
        { serverReason: source === "server" },
      );

    const run = Effect.gen(function* () {
      if (!SUPPORTED.has(request.operation)) {
        return yield* hostError(
          "PreviewAutomationUnsupportedClientError",
          `Your own computer's browser cannot run ${request.operation}. Use the computer tool to look at the screen.`,
        );
      }
      if (request.operation !== "status" && computers.humanInControl(request.agentId)) {
        return yield* hostError(
          "PreviewAutomationUnavailableError",
          "The owner has taken control of your computer in the live view. Wait until they hand it back.",
        );
      }
      yield* computers
        .socketFor(request.agentId)
        .pipe(
          Effect.mapError((error) => hostError("PreviewAutomationUnavailableError", error.message)),
        );
      const socket = yield* computers
        .openStream(request.agentId, CDP_UPGRADE)
        .pipe(
          Effect.mapError((error) => hostError("PreviewAutomationUnavailableError", error.message)),
        );
      const cdp = yield* makeCdpClient(socket);
      return yield* operate(cdp, request, timeoutMs, hostError);
    });

    return Effect.scoped(run).pipe(
      Effect.catchTag("ComputerError", (error) =>
        Effect.fail(hostError("PreviewAutomationExecutionError", error.message)),
      ),
      Effect.timeoutOrElse({
        duration: Duration.millis(timeoutMs + 2_000),
        orElse: () =>
          Effect.fail(
            hostError(
              "PreviewAutomationTimeoutError",
              `The page did not answer within ${timeoutMs} ms.`,
            ),
          ),
      }),
    );
  };

  const operate = (
    cdp: CdpClient,
    request: ComputerPreviewInvokeInput,
    timeoutMs: number,
    hostError: HostError,
  ) =>
    Effect.gen(function* () {
      const shared = request.agentId === SHARED_BROWSER_AGENT_ID;
      const threadId = request.scope.threadId;
      const now = yield* Clock.currentTimeMillis;
      const allPages = yield* listPages(cdp);
      // In the shared browser a thread sees only its own tabs; tabs that closed are forgotten.
      const owned = ownedTabs.get(threadId) ?? new Set<string>();
      if (shared) {
        ownedTabs.set(threadId, owned);
        noteSharedPages(allPages, now);
      }
      // Which browser this is, and whether a sign-in card raised from it would open another one.
      const browser: PreviewBrowser = shared ? "shared" : "computer";
      const cardOpensShared = !shared && (yield* sharedOn);
      const pages = shared ? allPages.filter((page) => owned.has(page.targetId)) : allPages;
      const memoryKey = shared ? `thread:${threadId}` : request.agentId;
      const remembered = currentTab.get(memoryKey);
      const named =
        request.tabId === undefined
          ? undefined
          : pages.find((page) => page.targetId === request.tabId);
      if (request.tabId !== undefined && named === undefined) {
        // "Tab not found" carries no reason to the agent, so a tab the limits closed says why.
        if (shared && closedTabs.get(threadId)?.has(request.tabId) === true) {
          return yield* hostError(
            "PreviewAutomationUnavailableError",
            `Tab ${request.tabId} was closed in the shared browser: a conversation keeps at most ${MAX_SHARED_TABS_PER_THREAD} tabs there, and a tab unused for ${Duration.toHours(SHARED_TAB_IDLE)} hours is closed. Sign-ins there are kept. Call preview_open with the address again.`,
          );
        }
        return yield* hostError(
          "PreviewAutomationTabNotFoundError",
          `Tab ${request.tabId} is not open on your computer.`,
        );
      }
      const target = named ?? pages.find((page) => page.targetId === remembered) ?? pages[0];
      const requireTab = () =>
        target === undefined
          ? Effect.fail(
              hostError(
                "PreviewAutomationTabNotFoundError",
                "Your computer's browser has no tab open. Call preview_open first.",
              ),
            )
          : Effect.succeed(target);
      const remember = (page: Page) =>
        Effect.sync(() => {
          currentTab.set(memoryKey, page.targetId);
          if (shared) tabUsedAt.set(page.targetId, now);
        });
      const describe = (page: Page | undefined) => statusOf(cdp, page, browser, cardOpensShared);

      switch (request.operation) {
        case "status":
          // Looking at a tab counts as using it, without making it the current one.
          if (shared && target !== undefined) tabUsedAt.set(target.targetId, now);
          return { result: yield* describe(target), tabId: target?.targetId ?? null };
        case "open": {
          const input = request.input as {
            readonly url?: string;
            readonly reuseExistingTab?: boolean;
          };
          let page = target;
          if ((input.reuseExistingTab ?? true) && page !== undefined) {
            if (input.url !== undefined) yield* navigate(cdp, page, input.url, "load", timeoutMs);
          } else {
            const created = decodeTargetId(
              yield* cdp.send("Target.createTarget", { url: input.url ?? "about:blank" }),
            );
            if (Option.isNone(created)) {
              return yield* hostError("PreviewAutomationExecutionError", "Could not open a tab.");
            }
            page = { targetId: created.value.targetId, url: input.url ?? "about:blank", title: "" };
            if (shared) {
              owned.add(page.targetId);
              tabUsedAt.set(page.targetId, now);
              yield* closeOverLimit(cdp, threadId, owned, page.targetId);
            }
          }
          yield* cdp.send("Target.activateTarget", { targetId: page.targetId });
          yield* remember(page);
          const fresh =
            (yield* listPages(cdp)).find((candidate) => candidate.targetId === page.targetId) ??
            page;
          return { result: yield* describe(fresh), tabId: page.targetId };
        }
        case "navigate": {
          const page = yield* requireTab();
          const input = request.input as {
            readonly url?: string;
            readonly target?: { readonly kind: string; readonly url?: string };
            readonly readiness?: "load" | "domContentLoaded" | "none";
            readonly timeoutMs?: number;
          };
          const url = input.url ?? (input.target?.kind === "url" ? input.target.url : undefined);
          if (url === undefined) {
            return yield* hostError(
              "PreviewAutomationUnsupportedClientError",
              "Your own computer can only open web addresses (https://…); environment ports are not reachable from it.",
            );
          }
          yield* navigate(
            cdp,
            page,
            url,
            input.readiness ?? "load",
            Math.min(input.timeoutMs ?? timeoutMs, timeoutMs),
          );
          yield* cdp.send("Target.activateTarget", { targetId: page.targetId });
          yield* remember(page);
          const fresh =
            (yield* listPages(cdp)).find((candidate) => candidate.targetId === page.targetId) ??
            page;
          return { result: yield* describe(fresh), tabId: page.targetId };
        }
        default: {
          const page = yield* requireTab();
          yield* remember(page);
          const sessionId = yield* attach(cdp, page);
          const input = (request.input ?? {}) as Record<string, unknown>;
          const agentInput =
            request.operation === "waitFor"
              ? {
                  ...input,
                  timeoutMs: Math.min(Number(input.timeoutMs ?? timeoutMs), timeoutMs - 250),
                }
              : input;
          const value = yield* runPageAgent(
            cdp,
            sessionId,
            request.operation,
            agentInput,
            timeoutMs,
            hostError,
          );
          if (request.operation === "evaluate") return { result: value, tabId: page.targetId };
          if (request.operation === "snapshot") {
            const screenshot = shared
              ? yield* frontTab.withPermits(1)(
                  cdp
                    .send("Target.activateTarget", { targetId: page.targetId })
                    .pipe(Effect.andThen(captureScreenshot(cdp, sessionId))),
                )
              : yield* captureScreenshot(cdp, sessionId);
            return {
              result: {
                ...(value as object),
                accessibilityTree: null,
                networkEntries: [],
                actionTimeline: [],
                ...(screenshot === undefined ? {} : { screenshot }),
              },
              tabId: page.targetId,
            };
          }
          return { result: {}, tabId: page.targetId };
        }
      }
    });

  return ComputerPreviewHost.of({
    agentFor,
    routeFor,
    signInState,
    releaseThread,
    reapTabs,
    invoke,
  });
});

/** A target that is not a web address, such as a dev server port: those stay off the shared browser. */
const asksForOtherTarget = (input: unknown): boolean => {
  const kind = ((input ?? {}) as { readonly target?: { readonly kind?: unknown } }).target?.kind;
  return kind !== undefined && kind !== "url";
};

/** The web address a preview call asks for, if any. */
const urlOf = (input: unknown): string | undefined => {
  const value = (input ?? {}) as {
    readonly url?: unknown;
    readonly target?: { readonly kind?: unknown; readonly url?: unknown };
  };
  if (typeof value.url === "string") return value.url;
  return value.target?.kind === "url" && typeof value.target.url === "string"
    ? value.target.url
    : undefined;
};

const listPages = (cdp: CdpClient) =>
  cdp.send("Target.getTargets").pipe(
    Effect.map((raw) => {
      const decoded = decodeTargets(raw);
      return Option.isNone(decoded)
        ? []
        : decoded.value.targetInfos
            .filter((target) => target.type === "page" && !target.url.startsWith("devtools:"))
            .map(({ targetId, url, title }) => ({ targetId, url, title }));
    }),
  );

const attach = (cdp: CdpClient, page: Page) =>
  cdp
    .send("Target.attachToTarget", { targetId: page.targetId, flatten: true })
    .pipe(Effect.map((raw) => Option.getOrUndefined(decodeSession(raw))?.sessionId ?? ""));

const evaluate = (
  cdp: CdpClient,
  sessionId: string,
  expression: string,
  awaitPromise = false,
  timeoutMs?: number,
) =>
  cdp
    .send(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise },
      sessionId,
      timeoutMs,
    )
    .pipe(Effect.map((raw) => Option.getOrUndefined(decodeEvaluate(raw))?.result.value));

const statusOf = (
  cdp: CdpClient,
  page: Page | undefined,
  browser: PreviewBrowser,
  cardOpensShared: boolean,
) =>
  Effect.gen(function* () {
    if (page === undefined) {
      return {
        available: true,
        visible: false,
        tabId: null,
        url: null,
        title: null,
        loading: false,
        browser,
      };
    }
    const sessionId = yield* attach(cdp, page);
    const state = (yield* evaluate(cdp, sessionId, PAGE_STATE).pipe(
      Effect.orElseSucceed(() => undefined),
    )) as PageState | undefined;
    const signIn = isSignInPage(state, page.url);
    return {
      available: true,
      visible: state?.visible ?? false,
      tabId: page.targetId,
      url: page.url,
      title: page.title,
      loading: state?.ready !== "complete",
      browser,
      ...(signIn ? { signInHint: signInHintFor(page.targetId, browser, cardOpensShared) } : {}),
    } as unknown as PreviewAutomationStatus;
  });

/** The browser a call ran in: the shared signed-in one, or the calling agent's own computer. */
type PreviewBrowser = NonNullable<PreviewAutomationStatus["browser"]>;

const SIGN_IN_RULES =
  "Do not ask them to sign in anywhere else, and never type a password yourself.";

/**
 * What an agent on a sign-in page is told. Owners kept signing in to the browser on their own
 * device after an agent asked them to "sign in to this browser", which never reaches the agent's
 * computer or the shared browser (2026-11-02, the portal for Lead Nurture).
 *
 * There are two browsers on the server, each with its own sign-ins: the shared browser (preview
 * tools, web addresses) and the thread's own computer (`computer`, `vault_fill`). An agent had the
 * owner sign in to one, looked at the other, saw a sign-in page and reported the sign-in as failed
 * three times over (2026-11-11). So the hint names the browser, says which tools see it, and, on
 * the agent's own computer while the shared browser is on, says that a card would open the shared
 * browser instead (`cardComputer` in AgentApprovals).
 */
const signInHintFor = (
  tabId: string,
  browser: PreviewBrowser,
  cardOpensShared: boolean,
): string => {
  if (browser === "shared") {
    return `This is a sign-in page in the shared browser, the one your preview_* tools drive for web addresses. Call sign_in_needed with this url, tabId "${tabId}" and computer: true, then finish your turn. The owner signs in through the card's Open live view, which shows this shared browser and is the only browser that reaches you. When you are told they are done, check with the preview_* tools (preview_snapshot on this tab, or preview_open with the address): the computer tool and vault_fill drive your own computer, a separate browser that will not have this sign-in. A password saved for you goes in here with preview_type and secretName, not vault_fill. ${SIGN_IN_RULES}`;
  }
  if (cardOpensShared) {
    return `This is a sign-in page in your own computer's browser, the one the computer tool and vault_fill drive. While the shared browser is on, a sign_in_needed card opens the shared browser instead, so the owner's sign-in would not appear here. Open this address with preview_open, which uses the shared browser and its saved sign-ins, and raise the card from there if it still asks to sign in; or fill a password saved for you here with vault_fill. A sign-in in one browser is not visible in the other. ${SIGN_IN_RULES}`;
  }
  return `This is a sign-in page in your own computer's browser. Call sign_in_needed with this url, tabId "${tabId}" and computer: true, then finish your turn. The owner signs in through the card's Open live view, which shows your computer and is the only browser that reaches you. When you are told they are done, check on this same computer (the computer tool, or preview_snapshot on this tab). ${SIGN_IN_RULES}`;
};

const navigate = (
  cdp: CdpClient,
  page: Page,
  url: string,
  readiness: "load" | "domContentLoaded" | "none",
  timeoutMs: number,
) =>
  Effect.gen(function* () {
    const sessionId = yield* attach(cdp, page);
    yield* cdp.send("Page.navigate", { url }, sessionId);
    if (readiness === "none") return;
    const wanted = readiness === "load" ? ["complete"] : ["interactive", "complete"];
    yield* evaluate(cdp, sessionId, "document.readyState").pipe(
      Effect.orElseSucceed(() => "loading"),
      Effect.repeat({
        until: (state) => wanted.includes(String(state)),
        schedule: Schedule.spaced(READY_POLL),
      }),
      Effect.timeoutOrElse({ duration: Duration.millis(timeoutMs), orElse: () => Effect.void }),
    );
  });

/** Runs one page-agent command and waits for its reply, which the agent posts back by id. */
const runPageAgent = (
  cdp: CdpClient,
  sessionId: string,
  operation: string,
  input: unknown,
  timeoutMs: number,
  hostError: HostError,
) =>
  Effect.gen(function* () {
    const installed = yield* evaluate(cdp, sessionId, "Boolean(globalThis.__t3PlaywrightInjected)");
    if (installed !== true) yield* evaluate(cdp, sessionId, PLAYWRIGHT_INSTALL);
    yield* evaluate(cdp, sessionId, PAGE_AGENT);
    const id = `cw-${++requestSequence}`;
    const expression = `new Promise((resolve) => {
  const id = ${encodeJson(id)};
  const previous = window.__cwPostMessage;
  window.__cwPostMessage = (text) => {
    try {
      const message = JSON.parse(text);
      if (message && message.id === id) {
        window.__cwPostMessage = previous;
        resolve(message);
        return;
      }
    } catch {}
    if (previous) previous(text);
  };
  window.__cwPageAgent.run(id, ${encodeJson(operation)}, ${encodeJson(input ?? {})});
})`;
    // The page agent may wait up to the call's own limit (waitFor allows 60 s), longer than a
    // DevTools call usually gets; the call's overall timeout still ends a page that never answers.
    const reply = decodeAgentReply(
      yield* evaluate(cdp, sessionId, expression, true, timeoutMs + 5_000),
    );
    if (Option.isNone(reply)) {
      return yield* hostError("PreviewAutomationExecutionError", "The page did not answer.");
    }
    if (!reply.value.ok) {
      const error = reply.value.error ?? {
        tag: "PreviewAutomationExecutionError",
        message: "The page refused.",
      };
      return yield* hostError(error.tag, error.message, "page");
    }
    return reply.value.value;
  });

const captureScreenshot = (cdp: CdpClient, sessionId: string) =>
  cdp.send("Page.captureScreenshot", { format: "png" }, sessionId).pipe(
    Effect.map((raw) => {
      const decoded = decodeScreenshot(raw);
      if (Option.isNone(decoded)) return undefined;
      const bytes = Buffer.from(decoded.value.data, "base64");
      // PNG width and height sit at fixed offsets in the IHDR chunk.
      if (bytes.length < 24) return undefined;
      return {
        mimeType: "image/png" as const,
        data: decoded.value.data,
        width: bytes.readUInt32BE(16),
        height: bytes.readUInt32BE(20),
      };
    }),
    Effect.orElseSucceed(() => undefined),
  );

export const layer = Layer.effect(ComputerPreviewHost, make);

/** No agent has a computer to browse on: every preview call goes to the broker. */
export const layerWithoutComputers = Layer.succeed(
  ComputerPreviewHost,
  ComputerPreviewHost.of({
    agentFor: () => Effect.succeed(null),
    routeFor: () => Effect.succeed(null),
    signInState: () => Effect.succeed("unknown"),
    releaseThread: () => Effect.void,
    reapTabs: Effect.void,
    invoke: () => Effect.die("No agent computers here."),
  }),
);
