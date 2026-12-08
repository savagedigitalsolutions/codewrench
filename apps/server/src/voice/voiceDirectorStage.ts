import type {
  AgentApproval,
  DirectorBoard,
  DirectorItem,
  DirectorItemId,
  VoiceDirectorAgendaItem,
  VoiceDirectorScreenAction,
} from "@t3tools/contracts";

const PROVIDER_AUTH_PATTERN =
  /\b(codex|openai|claude|anthropic|gemini|google|cursor|copilot|model provider|provider account)\b/i;
const SIGN_IN_PATTERN =
  /\b(sign[- ]?in|signed out|log[- ]?in|logged out|re-?auth|reconnect|oauth|credentials?|expired session|renew)\b/i;
const URL_PATTERN = /https?:\/\/[^\s<>()[\]"']+/i;

const OPEN_SCREEN_PREFIX =
  /^(?:please\s+)?(?:can you\s+|could you\s+|go ahead and\s+|let'?s\s+)?(?:open|show(?:\s+me)?|pull\s+up|bring\s+up|take\s+me\s+to|launch|go\s+to|display|view|inspect|sign\s+(?:in|into))\b/i;
const WALKTHROUGH_PATTERN =
  /\b(walk\s+me\s+through|what(?:'s|\s+is)\s+(?:open|waiting|on\s+my\s+plate|left)|what\s+needs\s+(?:me|my\s+attention|owner)|what\s+do\s+(?:we|i)\s+need\s+to\s+(?:do|tackle|handle)|show\s+(?:me\s+)?(?:today|my\s+queue|the\s+issues|what'?s\s+open))\b/i;
const VISUAL_WORDS = /\b(visual|preview|screenshot|browser|website|page|site|mockup|design|ui)\b/i;
const THREAD_WORDS = /\b(thread|conversation|transcript|chat|logs?)\b/i;
const PR_WORDS = /\b(pr|pull\s+request|diff|github)\b/i;

function firstUrl(text: string | null | undefined): string | null {
  if (!text) return null;
  const match = URL_PATTERN.exec(text);
  if (!match) return null;
  return match[0].replace(/[.,;:!?)]+$/, "");
}

function detectProviderId(text: string): string | null {
  const lower = text.toLowerCase();
  if (/\bcodex\b/.test(lower)) return "codex";
  if (/\bclaude\b/.test(lower)) return "claude";
  if (/\bgemini\b/.test(lower)) return "gemini";
  if (/\bopenai\b/.test(lower)) return "openai";
  if (/\banthropic\b/.test(lower)) return "anthropic";
  return null;
}

function isProviderSignInItem(item: DirectorItem): boolean {
  const combined = `${item.title} ${item.question ?? ""} ${item.lastError ?? ""}`;
  return SIGN_IN_PATTERN.test(combined) && PROVIDER_AUTH_PATTERN.test(combined);
}

function isWebSignInItem(item: DirectorItem): boolean {
  const combined = `${item.title} ${item.question ?? ""} ${item.lastError ?? ""}`;
  return SIGN_IN_PATTERN.test(combined) && !PROVIDER_AUTH_PATTERN.test(combined);
}

function actionForApproval(approval: AgentApproval, autoOpen = false): VoiceDirectorScreenAction {
  if (approval._tag === "sign_in") {
    return {
      kind: "open_sign_in",
      label: `Sign in to ${approval.host}`,
      detail: `${approval.agentLabel} hit a ${approval.wall.replace("_", " ")} wall`,
      autoOpen,
      requestId: approval.id,
      threadId: approval.threadId,
      tabId: approval.tabId,
      host: approval.host,
      url: approval.url,
    };
  }
  return {
    kind: "open_thread",
    label:
      approval._tag === "spend"
        ? `Review Spend (${approval.agentLabel})`
        : `Review Secret (${approval.agentLabel})`,
    detail:
      approval._tag === "spend"
        ? `${approval.amount} ${approval.currency} to ${approval.payee} · ${approval.purpose}`
        : `${approval.secretName}${approval.purpose ? ` · ${approval.purpose}` : ""}`,
    autoOpen,
    requestId: approval.id,
    threadId: approval.threadId,
    ...(approval._tag === "spend" && approval.link ? { url: approval.link } : {}),
  };
}

export function actionsForItem(
  item: DirectorItem,
  approvals: ReadonlyArray<AgentApproval>,
  autoOpen = false,
): ReadonlyArray<VoiceDirectorScreenAction> {
  const actions: VoiceDirectorScreenAction[] = [];
  const combined = `${item.title} ${item.question ?? ""} ${item.spec} ${item.lastError ?? ""}`;
  const url = firstUrl(combined);

  if (isProviderSignInItem(item)) {
    const providerId = detectProviderId(combined);
    actions.push({
      kind: "open_provider_auth",
      label: providerId
        ? `Sign Into ${providerId[0]!.toUpperCase()}${providerId.slice(1)}`
        : "Open Provider Sign-In",
      detail: item.question ?? item.title,
      autoOpen,
      providerId,
      itemId: item.id,
      threadId: item.threadId,
    });
  } else if (isWebSignInItem(item)) {
    const matchingSignIn = approvals.find(
      (entry) =>
        entry._tag === "sign_in" &&
        (entry.threadId === item.threadId ||
          combined.toLowerCase().includes(entry.host.toLowerCase())),
    );
    if (matchingSignIn && matchingSignIn._tag === "sign_in") {
      actions.push(actionForApproval(matchingSignIn, autoOpen));
    } else if (url) {
      actions.push({
        kind: "open_sign_in",
        label: `Sign In · ${item.title.slice(0, 32)}`,
        detail: item.question ?? item.title,
        autoOpen,
        itemId: item.id,
        threadId: item.threadId,
        url,
      });
    }
  }

  if (url && !actions.some((action) => action.url === url)) {
    actions.push({
      kind: VISUAL_WORDS.test(combined) ? "open_visual" : "open_url",
      label: VISUAL_WORDS.test(combined) ? "Open Visual Preview" : "Open Link",
      detail: item.title,
      autoOpen: autoOpen && actions.length === 0,
      itemId: item.id,
      threadId: item.threadId,
      url,
    });
  }

  actions.push({
    kind: "open_item",
    label: item.state === "needs_owner" ? "Open Decision Card" : "Open Item",
    detail: item.title,
    autoOpen: autoOpen && actions.length === 0,
    itemId: item.id,
    threadId: item.threadId,
    state: item.state,
    question: item.question,
  });

  if (item.threadId) {
    actions.push({
      kind: "open_thread",
      label: "Open Agent Thread",
      detail: item.title,
      autoOpen: false,
      itemId: item.id,
      threadId: item.threadId,
    });
  }

  return actions;
}

export function buildDirectorAgenda(
  board: DirectorBoard,
  names: ReadonlyMap<string, string>,
  approvals: ReadonlyArray<AgentApproval>,
  nowMs: number,
): ReadonlyArray<VoiceDirectorAgendaItem> {
  const agenda: VoiceDirectorAgendaItem[] = [];
  const seenIds = new Set<string>();

  // 1. Live agent sign-in / spend / secret approvals (highest urgency)
  for (const approval of approvals) {
    if (seenIds.has(approval.id)) continue;
    seenIds.add(approval.id);
    const kind = approval._tag === "sign_in" ? "sign_in" : "approval";
    agenda.push({
      id: approval.id,
      kind,
      title:
        approval._tag === "sign_in"
          ? `Sign in to ${approval.host}`
          : approval._tag === "spend"
            ? `Spend approval: ${approval.payee}`
            : `Secret access: ${approval.secretName}`,
      detail:
        approval._tag === "sign_in"
          ? `${approval.agentLabel} needs ${approval.wall.replace("_", " ")} on ${approval.host}`
          : approval._tag === "spend"
            ? `${approval.amount} ${approval.currency} for ${approval.purpose} (${approval.agentLabel})`
            : `${approval.purpose ?? "Credential access"} (${approval.agentLabel})`,
      urgent: true,
      action: actionForApproval(approval),
    });
  }

  // 2. Board items waiting on Owner (provider sign-ins first, then urgent, then others)
  const needsOwner = board.items
    .filter((item) => item.state === "needs_owner")
    .sort((a, b) => {
      const aSignIn = isProviderSignInItem(a) || isWebSignInItem(a) ? 0 : 1;
      const bSignIn = isProviderSignInItem(b) || isWebSignInItem(b) ? 0 : 1;
      if (aSignIn !== bSignIn) return aSignIn - bSignIn;
      const aUrgent = a.priority === "urgent" ? 0 : 1;
      const bUrgent = b.priority === "urgent" ? 0 : 1;
      if (aUrgent !== bUrgent) return aUrgent - bUrgent;
      return b.updatedAt.localeCompare(a.updatedAt);
    });

  for (const item of needsOwner) {
    if (seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    const itemActions = actionsForItem(item, approvals);
    const primaryAction = itemActions[0]!;
    const agent = item.laneAgentId ? names.get(item.laneAgentId) : null;
    agenda.push({
      id: item.id,
      kind: isProviderSignInItem(item) || isWebSignInItem(item) ? "sign_in" : "question",
      title: item.title,
      detail: (
        item.question ??
        item.lastError ??
        (agent ? `Waiting on ${agent}` : "Waiting on your decision")
      ).slice(0, 180),
      urgent:
        item.priority === "urgent" ||
        isProviderSignInItem(item) ||
        isWebSignInItem(item) ||
        SIGN_IN_PATTERN.test(item.question ?? ""),
      action: primaryAction,
    });
  }

  // 3. Team Inbox client questions
  for (const q of board.waitingOnYou?.externalQuestions ?? []) {
    const id = `externalInbox:${q.id}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    agenda.push({
      id,
      kind: "externalInbox",
      title: q.clientName ? `Team Inbox: ${q.clientName}` : "Team Inbox client question",
      detail: q.question.slice(0, 180),
      urgent: q.urgent,
      action: {
        kind: "open_today",
        label: "Open Client Reply",
        detail: q.question.slice(0, 140),
        itemId: id,
      },
    });
  }

  // 4. Open Pull Requests waiting on review
  for (const pr of board.waitingOnYou?.pullRequests ?? []) {
    const id = `pr:${pr.url}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    agenda.push({
      id,
      kind: "pr",
      title: `PR #${pr.number}: ${pr.title}`,
      detail: pr.repo,
      urgent: false,
      action: {
        kind: "open_url",
        label: `Open PR #${pr.number}`,
        detail: pr.title,
        url: pr.url,
        itemId: id,
      },
    });
  }

  // 5. Recently stopped items (last 24h)
  const dayMs = 24 * 60 * 60_000;
  for (const item of board.items) {
    if (item.state !== "failed") continue;
    if (nowMs - Date.parse(item.updatedAt) > dayMs) continue;
    if (seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    agenda.push({
      id: item.id,
      kind: "stopped",
      title: item.title,
      detail: (item.lastError ?? "Stopped without finishing").slice(0, 180),
      urgent: false,
      action: {
        kind: "open_item",
        label: "Inspect Stopped Item",
        detail: item.title,
        itemId: item.id,
        threadId: item.threadId,
        state: item.state,
      },
    });
  }

  return agenda.slice(0, 12);
}

export function buildCallStartGreeting(
  directorName: string,
  board: DirectorBoard,
  agenda: ReadonlyArray<VoiceDirectorAgendaItem>,
): string {
  const runningCount = board.items.filter(
    (item) => item.state === "running" || item.state === "verifying",
  ).length;
  const openItems = agenda.filter((entry) => entry.kind !== "stopped");
  if (openItems.length === 0) {
    return runningCount > 0
      ? `Hey, ${directorName} here. Nothing needs your decision right now — ${runningCount} ${runningCount === 1 ? "task is" : "tasks are"} running. What would you like to work on or check?`
      : `Hey, ${directorName} here. Your queue is clear right now. What do you want to tackle?`;
  }
  const top = openItems[0]!;
  if (openItems.length === 1) {
    const prompt =
      top.kind === "sign_in"
        ? "Want me to open the sign-in on your screen now?"
        : "I've put it on your screen — want to open it or talk through it?";
    return `Hey, ${directorName} here. One thing needs you: ${top.title}. ${prompt}`;
  }
  const second = openItems[1]!;
  const extra = openItems.length > 2 ? `, plus ${openItems.length - 2} more` : "";
  const prompt =
    top.kind === "sign_in"
      ? `Want me to open ${top.title} on your screen first, or walk through the list?`
      : "I've put them on your screen — tell me which one you want to open or walk through.";
  return `Hey, ${directorName} here. ${openItems.length} things need you: ${top.title} and ${second.title}${extra}. ${prompt}`;
}

export interface ScreenOpenResolution {
  readonly speech: string;
  readonly tool: string;
  readonly actions: ReadonlyArray<VoiceDirectorScreenAction>;
  readonly agenda?: ReadonlyArray<VoiceDirectorAgendaItem>;
  readonly referencedItemId?: DirectorItemId;
}

function matchBestAgendaEntry(
  text: string,
  agenda: ReadonlyArray<VoiceDirectorAgendaItem>,
  lastReferencedItemId: DirectorItemId | null,
): VoiceDirectorAgendaItem | null {
  const lower = text.toLowerCase();
  const provider = detectProviderId(lower);
  if (provider) {
    const byProvider = agenda.find(
      (entry) =>
        entry.action.providerId?.toLowerCase() === provider ||
        entry.title.toLowerCase().includes(provider),
    );
    if (byProvider) return byProvider;
  }
  if (SIGN_IN_PATTERN.test(lower)) {
    const bySignIn = agenda.find(
      (entry) =>
        entry.kind === "sign_in" ||
        entry.action.kind === "open_provider_auth" ||
        entry.action.kind === "open_sign_in",
    );
    if (bySignIn) return bySignIn;
  }
  if (PR_WORDS.test(lower)) {
    const byPr = agenda.find((entry) => entry.kind === "pr");
    if (byPr) return byPr;
  }
  if (lastReferencedItemId) {
    const byLast = agenda.find((entry) => entry.id === lastReferencedItemId);
    if (byLast) return byLast;
  }
  const words = lower
    .split(/[^a-z0-9]+/)
    .filter(
      (word) =>
        word.length >= 3 &&
        ![
          "open",
          "show",
          "pull",
          "bring",
          "sign",
          "into",
          "the",
          "that",
          "this",
          "item",
          "visual",
          "preview",
          "thread",
          "screen",
        ].includes(word),
    );
  if (words.length > 0) {
    let best: { entry: VoiceDirectorAgendaItem; score: number } | null = null;
    for (const entry of agenda) {
      const hay = `${entry.title} ${entry.detail}`.toLowerCase();
      const score = words.reduce((acc, word) => acc + (hay.includes(word) ? 1 : 0), 0);
      if (score > 0 && (!best || score > best.score)) best = { entry, score };
    }
    if (best) return best.entry;
  }
  return agenda[0] ?? null;
}

/**
 * Deterministic fast path for natural screen-driving requests like:
 * - "open the Codex sign-in" / "sign into Claude" / "open accounts"
 * - "open the visual" / "pull up the preview" / "show me the browser"
 * - "walk me through what's open" / "show me what needs my attention"
 * - "open that thread" / "open the PR"
 */
export function parseScreenOpenIntent(input: {
  readonly text: string;
  readonly board: DirectorBoard;
  readonly approvals: ReadonlyArray<AgentApproval>;
  readonly agenda: ReadonlyArray<VoiceDirectorAgendaItem>;
  readonly lastReferencedItemId: DirectorItemId | null;
  readonly directorThreadId: string | null;
}): ScreenOpenResolution | null {
  const trimmed = input.text.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();

  // 1. "Walk me through what's open" / "show me what needs me"
  if (WALKTHROUGH_PATTERN.test(lower)) {
    const open = input.agenda.filter((entry) => entry.kind !== "stopped");
    if (open.length === 0) {
      return {
        tool: "screen_walkthrough",
        speech:
          "Nothing is waiting on your decision right now. I can open the Today board or we can start something new.",
        actions: [{ kind: "open_today", label: "Open Today", detail: "View full Today board" }],
        agenda: input.agenda,
      };
    }
    const summary = open
      .slice(0, 3)
      .map((entry, idx) => `${idx + 1}, ${entry.title}`)
      .join("; ");
    const rest = open.length > 3 ? `, and ${open.length - 3} more` : "";
    return {
      tool: "screen_walkthrough",
      speech: `Here's what needs you right now: ${summary}${rest}. I've put interactive cards on your screen — tap any of them or tell me which one to open.`,
      actions: open.slice(0, 5).map((entry) => entry.action),
      agenda: input.agenda,
    };
  }

  // Must look like an open / show / sign-in request
  const asksToSignIn =
    /\b(?:open|show|pull\s+up|bring\s+up|let'?s\s+do|go\s+to|take\s+me\s+to)\b.*\b(?:sign[- ]?in|log[- ]?in|provider|accounts?|codex|claude|gemini)\b/i.test(
      lower,
    ) || /^(?:please\s+)?(?:let'?s\s+)?sign\s+(?:in|into)\b/i.test(lower);

  if (asksToSignIn) {
    const provider = detectProviderId(lower);
    const matchingSignInApproval = input.approvals.find(
      (entry) =>
        entry._tag === "sign_in" && (!provider || entry.host.toLowerCase().includes(provider)),
    );
    if (matchingSignInApproval && matchingSignInApproval._tag === "sign_in" && !provider) {
      const action = actionForApproval(matchingSignInApproval, true);
      return {
        tool: "open_screen_action",
        speech: `Opening the ${matchingSignInApproval.host} sign-in on your screen now. I'll stay on the line while you finish.`,
        actions: [action],
        agenda: input.agenda,
      };
    }
    const matched = matchBestAgendaEntry(trimmed, input.agenda, input.lastReferencedItemId);
    if (matched && matched.action.kind === "open_sign_in" && !provider) {
      return {
        tool: "open_screen_action",
        speech: `Opening ${matched.title} on your screen now. I'll stay right here while you sign in.`,
        actions: [{ ...matched.action, autoOpen: true }],
        agenda: input.agenda,
      };
    }
    const providerLabel = provider
      ? `${provider[0]!.toUpperCase()}${provider.slice(1)}`
      : "Provider Accounts";
    return {
      tool: "open_screen_action",
      speech: `Opening ${providerLabel} sign-in on your screen now. I'll stay on the call while you sign in.`,
      actions: [
        {
          kind: "open_provider_auth",
          label: `Open ${providerLabel} Sign-In`,
          detail: "Sign in or reconnect your model provider account",
          autoOpen: true,
          providerId: provider,
        },
      ],
      agenda: input.agenda,
    };
  }

  if (!OPEN_SCREEN_PREFIX.test(lower)) return null;

  // 2. Open visual / preview / browser
  if (VISUAL_WORDS.test(lower)) {
    const refItem = input.lastReferencedItemId
      ? input.board.items.find((entry) => entry.id === input.lastReferencedItemId)
      : null;
    const visualUrl =
      firstUrl(refItem ? `${refItem.title} ${refItem.question ?? ""} ${refItem.spec}` : null) ??
      input.approvals.find((a) => a._tag === "sign_in")?.url ??
      input.board.waitingOnYou?.pullRequests?.[0]?.url ??
      null;
    const visualThreadId =
      refItem?.threadId ??
      input.board.items.find((entry) => entry.state === "running" && entry.threadId)?.threadId ??
      input.board.items.find((entry) => entry.state === "needs_owner" && entry.threadId)
        ?.threadId ??
      input.directorThreadId;
    if (visualUrl) {
      return {
        tool: "open_screen_action",
        speech:
          "Opening the visual preview on your screen now. Let me know what you want to adjust.",
        actions: [
          {
            kind: "open_visual",
            label: "Open Visual Preview",
            detail: refItem?.title ?? "Live preview",
            autoOpen: true,
            url: visualUrl,
            threadId: visualThreadId,
            itemId: refItem?.id ?? null,
          },
        ],
        agenda: input.agenda,
        ...(refItem ? { referencedItemId: refItem.id } : {}),
      };
    }
    if (visualThreadId) {
      return {
        tool: "open_screen_action",
        speech: "Opening the live browser preview for that agent on your screen now.",
        actions: [
          {
            kind: "open_visual",
            label: "Open Agent Browser",
            detail: refItem?.title ?? "Live workspace browser",
            autoOpen: true,
            threadId: visualThreadId,
            itemId: refItem?.id ?? null,
          },
        ],
        agenda: input.agenda,
        ...(refItem ? { referencedItemId: refItem.id } : {}),
      };
    }
  }

  // 3. Open thread / conversation
  if (THREAD_WORDS.test(lower)) {
    const refItem = input.lastReferencedItemId
      ? input.board.items.find((entry) => entry.id === input.lastReferencedItemId)
      : null;
    const threadId = refItem?.threadId ?? input.directorThreadId;
    if (threadId) {
      return {
        tool: "open_screen_action",
        speech: refItem
          ? `Opening the thread for ${refItem.title} on your screen now.`
          : "Opening the Director's thread on your screen now.",
        actions: [
          {
            kind: "open_thread",
            label: refItem ? `Open ${refItem.title.slice(0, 32)}` : "Open Director Thread",
            detail: "View full transcript and messages",
            autoOpen: true,
            threadId,
            itemId: refItem?.id ?? null,
          },
        ],
        agenda: input.agenda,
        ...(refItem ? { referencedItemId: refItem.id } : {}),
      };
    }
  }

  // 4. Open a specific PR, agenda item, or board item
  const matched = matchBestAgendaEntry(trimmed, input.agenda, input.lastReferencedItemId);
  if (matched) {
    const boardItem = input.board.items.find((entry) => entry.id === matched.id);
    return {
      tool: "open_screen_action",
      speech: `Pulling up ${matched.title} on your screen now.`,
      actions: [{ ...matched.action, autoOpen: true }],
      agenda: input.agenda,
      ...(boardItem ? { referencedItemId: boardItem.id } : {}),
    };
  }

  return null;
}
