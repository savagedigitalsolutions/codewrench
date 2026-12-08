import type { AgentApproval, DirectorBoard, DirectorItemId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/unstable/http";

import * as DictationPolishCredentials from "./DictationPolishCredentials.ts";
import type { VoiceAgent } from "./voiceDirectorChanges.ts";

const LLM_TIMEOUT = "12 seconds";
const MAX_SPEECH_CHARS = 800;

export interface VoiceDirectorTurnHistoryEntry {
  readonly role: "user" | "assistant";
  readonly text: string;
}

export interface VoiceDirectorLlmInput {
  readonly utterance: string;
  readonly board: DirectorBoard;
  readonly agents: ReadonlyArray<VoiceAgent>;
  readonly approvals: ReadonlyArray<AgentApproval>;
  readonly history: ReadonlyArray<VoiceDirectorTurnHistoryEntry>;
  readonly lastReferencedItemId: DirectorItemId | null;
  readonly lastReferencedAgentId: string | null;
  readonly pendingReadBack: string | null;
  readonly now: number;
}

export const VoiceDirectorProposedChange = Schema.Union([
  Schema.Struct({ action: Schema.Literal("pause_board") }),
  Schema.Struct({ action: Schema.Literal("resume_board") }),
  Schema.Struct({ action: Schema.Literal("pause_agent"), agentId: Schema.String }),
  Schema.Struct({ action: Schema.Literal("resume_agent"), agentId: Schema.String }),
  Schema.Struct({ action: Schema.Literal("approve_item"), itemId: Schema.String }),
  Schema.Struct({ action: Schema.Literal("decline_item"), itemId: Schema.String }),
  Schema.Struct({ action: Schema.Literal("retry_item"), itemId: Schema.String }),
  Schema.Struct({ action: Schema.Literal("cancel_item"), itemId: Schema.String }),
  Schema.Struct({
    action: Schema.Literal("add_outcome"),
    title: Schema.String,
    detail: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    action: Schema.Literal("dispatch_item"),
    title: Schema.String,
    spec: Schema.optional(Schema.String),
    agentId: Schema.optional(Schema.NullOr(Schema.String)),
  }),
]);
export type VoiceDirectorProposedChange = typeof VoiceDirectorProposedChange.Type;

export const VoiceDirectorScreenTarget = Schema.Struct({
  kind: Schema.Literals([
    "open_provider_auth",
    "open_sign_in",
    "open_visual",
    "open_item",
    "open_thread",
    "open_url",
    "open_today",
  ]),
  label: Schema.String,
  autoOpen: Schema.optional(Schema.Boolean),
  providerId: Schema.optional(Schema.NullOr(Schema.String)),
  itemId: Schema.optional(Schema.NullOr(Schema.String)),
  threadId: Schema.optional(Schema.NullOr(Schema.String)),
  url: Schema.optional(Schema.NullOr(Schema.String)),
});
export type VoiceDirectorScreenTarget = typeof VoiceDirectorScreenTarget.Type;

export const VoiceDirectorLlmDecision = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("answer"),
    speech: Schema.String,
    referencedItemId: Schema.optional(Schema.NullOr(Schema.String)),
    referencedAgentId: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  Schema.Struct({
    kind: Schema.Literal("open_screen"),
    speech: Schema.String,
    screenAction: VoiceDirectorScreenTarget,
    referencedItemId: Schema.optional(Schema.NullOr(Schema.String)),
    referencedAgentId: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  Schema.Struct({
    kind: Schema.Literal("propose_change"),
    change: VoiceDirectorProposedChange,
    referencedItemId: Schema.optional(Schema.NullOr(Schema.String)),
    referencedAgentId: Schema.optional(Schema.NullOr(Schema.String)),
  }),
]);
export type VoiceDirectorLlmDecision = typeof VoiceDirectorLlmDecision.Type;

const decodeDecision = Schema.decodeUnknownSync(VoiceDirectorLlmDecision);
const UnknownJsonString = Schema.fromJsonString(Schema.Unknown);
const encodeUnknownJson = Schema.encodeEffect(UnknownJsonString);

const OpenRouterResponse = Schema.Struct({
  choices: Schema.Array(
    Schema.Struct({
      message: Schema.Struct({ content: Schema.NullOr(Schema.String) }),
    }),
  ),
});

const decodeOpenRouterResponse = Schema.decodeUnknownEffect(OpenRouterResponse);

const GeminiResponse = Schema.Struct({
  candidates: Schema.Array(
    Schema.Struct({
      content: Schema.Struct({
        parts: Schema.Array(Schema.Struct({ text: Schema.optional(Schema.String) })),
      }),
    }),
  ),
});

const sanitizeSpeech = (raw: string): string =>
  raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "")
    .replace(/[*_`#>]+/g, " ")
    .replace(/(^|\s)-\s+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_SPEECH_CHARS);

/**
 * Parses and strictly validates the LLM's JSON response into either a spoken answer
 * or a proposed change that will pass through code-level safety checks and read-back.
 */
export const parseVoiceDirectorLlmOutput = (raw: string): VoiceDirectorLlmDecision | null => {
  const trimmed = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  if (!trimmed) return null;
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed.slice(start, end + 1));
  } catch {
    return null;
  }
  try {
    const decision = decodeDecision(parsed);
    if (decision.kind === "answer" || decision.kind === "open_screen") {
      const speech = sanitizeSpeech(decision.speech);
      if (!speech) return null;
      return { ...decision, speech };
    }
    return decision;
  } catch {
    return null;
  }
};

const summarizeApproval = (approval: AgentApproval) => {
  switch (approval._tag) {
    case "secret_use":
      return {
        id: approval.id,
        kind: "secret_use",
        agentName: approval.agentLabel,
        title: approval.threadTitle ?? approval.agentLabel,
        summary: `Use secret ${approval.secretName}${approval.purpose ? ` (${approval.purpose})` : ""}`,
        screenOnly: true,
      };
    case "spend":
      return {
        id: approval.id,
        kind: "spend",
        agentName: approval.agentLabel,
        title: approval.threadTitle ?? approval.agentLabel,
        summary: `Spend ${approval.amount} ${approval.currency} to ${approval.payee} for ${approval.purpose}`,
        screenOnly: true,
      };
    case "sign_in":
      return {
        id: approval.id,
        kind: "sign_in",
        agentName: approval.agentLabel,
        title: approval.threadTitle ?? approval.agentLabel,
        summary: `Sign in to ${approval.host} (${approval.wall})`,
        screenOnly: true,
      };
  }
};

const PRIORITY_RANK: Record<string, number> = {
  urgent: 0,
  high: 1,
  normal: 2,
  low: 3,
};

const STATE_RANK: Record<string, number> = {
  needs_owner: 0,
  failed: 1,
  running: 2,
  verifying: 3,
  queued: 4,
  done: 5,
  cancelled: 6,
};

/**
 * Builds a compact, high-signal JSON snapshot of the live Director board, agents,
 * approvals, and recent voice call turns for fast LLM reasoning.
 */
export const buildVoiceDirectorContext = (input: VoiceDirectorLlmInput) => {
  const { board, agents, approvals, now } = input;
  const agentNames = new Map(agents.map((agent) => [agent.id, agent.name]));
  const lanePaused = new Map(board.lanes.map((lane) => [lane.agentId, lane.paused]));

  const counts = {
    running: 0,
    verifying: 0,
    queued: 0,
    needsOwner: 0,
    failed: 0,
    done: 0,
    cancelled: 0,
  };
  for (const item of board.items) {
    if (item.state === "needs_owner") counts.needsOwner++;
    else counts[item.state]++;
  }

  const rankedItems = [...board.items]
    .sort((a, b) => {
      const stateDiff = (STATE_RANK[a.state] ?? 9) - (STATE_RANK[b.state] ?? 9);
      if (stateDiff !== 0) return stateDiff;
      const prioDiff = (PRIORITY_RANK[a.priority] ?? 9) - (PRIORITY_RANK[b.priority] ?? 9);
      if (prioDiff !== 0) return prioDiff;
      return b.updatedAt.localeCompare(a.updatedAt);
    })
    .slice(0, 15)
    .map((item) => ({
      id: item.id,
      title: item.title,
      state: item.state,
      priority: item.priority,
      agentId: item.laneAgentId,
      agentName: item.laneAgentId ? (agentNames.get(item.laneAgentId) ?? item.laneAgentId) : null,
      holdReason: item.holdReason,
      question: item.question,
      questionKind: item.questionKind,
      lastError: item.lastError ? item.lastError.slice(0, 240) : null,
      attempts: item.attempts,
      maxAttempts: item.maxAttempts,
      startedMinutesAgo: item.startedAt
        ? Math.max(0, Math.round((now - Date.parse(item.startedAt)) / 60_000))
        : null,
    }));

  const agentSummary = agents.slice(0, 20).map((agent) => {
    const owned = board.items.filter(
      (item) =>
        item.laneAgentId === agent.id &&
        (item.state === "running" ||
          item.state === "verifying" ||
          item.state === "queued" ||
          item.state === "needs_owner"),
    );
    return {
      id: agent.id,
      name: agent.name,
      paused: lanePaused.get(agent.id) ?? false,
      activeCount: owned.length,
      runningTitles: owned
        .filter((item) => item.state === "running" || item.state === "verifying")
        .map((item) => item.title)
        .slice(0, 3),
    };
  });

  return {
    summary: {
      mode: board.mode,
      paused: board.paused,
      hold: board.hold,
      spentTodayUsd: board.spentTodayUsd,
      dailyBudgetUsd: board.limits.dailyBudgetUsd,
      counts,
    },
    activeItems: rankedItems,
    agents: agentSummary,
    waitingOnYou: {
      pullRequests: (board.waitingOnYou?.pullRequests ?? []).slice(0, 5).map((pr) => ({
        repo: pr.repo,
        number: pr.number,
        title: pr.title,
      })),
      externalQuestions: (board.waitingOnYou?.externalQuestions ?? []).slice(0, 5).map((q) => ({
        id: q.id,
        clientName: q.clientName,
        subject: q.subject,
        question: q.question,
        urgent: q.urgent,
        ageMinutes: q.ageMinutes,
      })),
    },
    pendingApprovals: approvals.slice(0, 10).map(summarizeApproval),
    recentEvents: board.recentEvents.slice(-10).map((ev) => ({
      at: ev.at,
      kind: ev.kind,
      summary: ev.summary,
      itemId: ev.itemId,
      laneAgentId: ev.laneAgentId,
    })),
    conversation: {
      lastReferencedItemId: input.lastReferencedItemId,
      lastReferencedAgentId: input.lastReferencedAgentId,
      pendingConfirmation: input.pendingReadBack,
      recentTurns: input.history.slice(-10),
    },
  };
};

const SYSTEM_PROMPT = [
  "You are the Voice Director for CodeWrench, answering the owner live by voice about their live Director board.",
  "Always respond with ONE valid JSON object and nothing else.",
  "Allowed JSON shapes:",
  '1) {"kind":"answer","speech":"<1-3 concise natural spoken sentences>","referencedItemId":"<optional item id or null>","referencedAgentId":"<optional agent id or null>"}',
  '2) {"kind":"open_screen","speech":"<1-2 concise sentences confirming you are opening it on screen>","screenAction":{"kind":"open_provider_auth|open_sign_in|open_visual|open_item|open_thread|open_url|open_today","label":"<short button label>","autoOpen":true,"providerId":"<codex|claude|gemini|null>","itemId":"<optional item id>","threadId":"<optional thread id>","url":"<optional url>"},"referencedItemId":"<optional item id or null>","referencedAgentId":"<optional agent id or null>"}',
  '3) {"kind":"propose_change","change":<change>,"referencedItemId":"<optional item id or null>","referencedAgentId":"<optional agent id or null>"}',
  "Allowed <change> objects:",
  '  {"action":"pause_board"} | {"action":"resume_board"}',
  '  {"action":"pause_agent","agentId":"<agent id from context>"} | {"action":"resume_agent","agentId":"<agent id from context>"}',
  '  {"action":"approve_item","itemId":"<item id from context>"} | {"action":"decline_item","itemId":"<item id from context>"}',
  '  {"action":"retry_item","itemId":"<item id from context>"} | {"action":"cancel_item","itemId":"<item id from context>"}',
  '  {"action":"add_outcome","title":"<short title>","detail":"<optional full request>"}',
  '  {"action":"dispatch_item","title":"<short title>","spec":"<optional details>","agentId":"<optional agent id or null>"}',
  "Rules:",
  "- Keep speech concise (1-3 sentences), warm, direct, and easy to hear aloud.",
  "- NEVER use markdown, bullet lists, code fences, or raw UUIDs/internal IDs in speech.",
  "- Ground every fact strictly in the provided JSON context. Never invent items, errors, or statuses.",
  "- NEVER claim a mutation has already been performed. Always use propose_change so the server runs safety gates and asks the owner to confirm.",
  "- Secret access, spending, sign-in approvals, deleting data, and external client sends are screen-only: NEVER propose approving them; use kind=open_screen to pull up the right sign-in, provider auth, or decision card on screen so the owner can finish it in one tap while staying on the call.",
  "- When the owner asks to see a visual, preview, PR, sign-in, thread, or decision card, use kind=open_screen with autoOpen=true.",
  "- If pendingConfirmation is non-null and the user is asking a clarifying question about it, reply with kind=answer explaining the pending action clearly.",
].join("\n");

const decodeGeminiResponse = Schema.decodeUnknownEffect(GeminiResponse);

const callOpenRouter = (
  http: HttpClient.HttpClient,
  config: DictationPolishCredentials.PolishCredentials,
  model: string,
  userMessage: string,
) =>
  Effect.gen(function* () {
    const request = yield* HttpClientRequest.post(
      "https://openrouter.ai/api/v1/chat/completions",
    ).pipe(
      HttpClientRequest.bearerToken(config.key),
      HttpClientRequest.setHeader("HTTP-Referer", "https://codewrench.app"),
      HttpClientRequest.setHeader("X-Title", "CodeWrench Voice Director"),
      HttpClientRequest.bodyJson({
        model,
        temperature: 0,
        max_tokens: 350,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: userMessage },
        ],
      }),
    );
    const response = yield* http.execute(request);
    if (response.status < 200 || response.status >= 300) return null;
    const raw = yield* response.json;
    const decoded = yield* decodeOpenRouterResponse(raw);
    const content = decoded.choices[0]?.message.content;
    return content ? parseVoiceDirectorLlmOutput(content) : null;
  });

const callGemini = (
  http: HttpClient.HttpClient,
  config: DictationPolishCredentials.PolishCredentials,
  model: string,
  userMessage: string,
) =>
  Effect.gen(function* () {
    const request = yield* HttpClientRequest.post(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    ).pipe(
      HttpClientRequest.setHeader("x-goog-api-key", Redacted.value(config.key)),
      HttpClientRequest.bodyJson({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: [{ role: "user", parts: [{ text: userMessage }] }],
        generationConfig: {
          temperature: 0,
          maxOutputTokens: 350,
          responseMimeType: "application/json",
        },
      }),
    );
    const response = yield* http.execute(request);
    if (response.status < 200 || response.status >= 300) return null;
    const raw = yield* response.json;
    const decoded = yield* decodeGeminiResponse(raw);
    const content = decoded.candidates[0]?.content.parts.map((part) => part.text ?? "").join("");
    return content ? parseVoiceDirectorLlmOutput(content) : null;
  });

export class VoiceDirectorLlm extends Context.Service<
  VoiceDirectorLlm,
  {
    readonly respond: (
      input: VoiceDirectorLlmInput,
    ) => Effect.Effect<VoiceDirectorLlmDecision | null>;
  }
>()("t3/voice/VoiceDirectorLlm") {
  static readonly layer = Layer.effect(
    VoiceDirectorLlm,
    Effect.gen(function* () {
      const credentialsOpt = yield* Effect.serviceOption(
        DictationPolishCredentials.DictationPolishCredentials,
      );
      const httpOpt = yield* Effect.serviceOption(HttpClient.HttpClient);

      return {
        respond: (input) =>
          Effect.gen(function* () {
            if (Option.isNone(credentialsOpt) || Option.isNone(httpOpt)) return null;
            const config = yield* credentialsOpt.value.read;
            if (!config) return null;
            const overrideModel = process.env.CODEWRENCH_VOICE_DIRECTOR_MODEL?.trim();
            const model = overrideModel || config.model;
            const run = Effect.gen(function* () {
              const contextJson = yield* encodeUnknownJson(buildVoiceDirectorContext(input));
              const userMessage = `Context:\n${contextJson}\n\nOwner said: "${input.utterance}"`;
              return config.provider === "openrouter"
                ? yield* callOpenRouter(httpOpt.value, config, model, userMessage)
                : yield* callGemini(httpOpt.value, config, model, userMessage);
            });
            return yield* run.pipe(
              Effect.timeout(LLM_TIMEOUT),
              Effect.catchCause(() => Effect.succeed(null)),
            );
          }),
      };
    }),
  );
}
