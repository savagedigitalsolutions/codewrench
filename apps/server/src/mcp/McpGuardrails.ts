// @effect-diagnostics nodeBuiltinImport:off - synchronous optional send-guard policy reads keep MCP toolkit Effect dependency graphs unchanged.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { ComputerAction } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { McpInvocationScope } from "./McpInvocationContext.ts";

export type GuardrailRunScope = Pick<
  McpInvocationScope,
  "threadId" | "providerSessionId" | "issuedAt"
>;

export type VaultToolName = "secret_list" | "secret_request" | "vault_fill" | "preview_type_secret";

const DEFAULT_HIGH_RISK_SIGN_IN_DOMAINS: readonly string[] = [
  "cloudflare.com",
  "google.com",
  "stripe.com",
  "yelp.com",
  "clutch.co",
];

const DEFAULT_MAX_THREAD_LAUNCHES_PER_RUN = 8;

const MAX_TRACKED_RUNS = 512;

export interface RunGuardrailRecord {
  readonly vaultToolsUsed: Set<VaultToolName>;
  readonly signInDomainsRaised: Set<string>;
  readonly threadLaunchRequestKeys: Set<string>;
  threadLaunchCount: number;
  lastComputerFrontmostApp?: string;
}

export interface McpGuardrailState {
  readonly runs: Map<string, RunGuardrailRecord>;
}

export function createMcpGuardrailState(): McpGuardrailState {
  return { runs: new Map() };
}

const defaultMcpGuardrailState: McpGuardrailState = createMcpGuardrailState();

export function resetMcpGuardrailState(state: McpGuardrailState = defaultMcpGuardrailState): void {
  state.runs.clear();
}

function guardrailRunKey(scope: GuardrailRunScope): string {
  return `${scope.threadId}:${scope.providerSessionId}:${scope.issuedAt}`;
}

function getOrCreateRunRecord(
  state: McpGuardrailState,
  scope: GuardrailRunScope,
): RunGuardrailRecord {
  const key = guardrailRunKey(scope);
  const existing = state.runs.get(key);
  if (existing !== undefined) {
    return existing;
  }
  if (state.runs.size >= MAX_TRACKED_RUNS) {
    const oldestKey = state.runs.keys().next().value;
    if (oldestKey !== undefined) {
      state.runs.delete(oldestKey);
    }
  }
  const created: RunGuardrailRecord = {
    vaultToolsUsed: new Set(),
    signInDomainsRaised: new Set(),
    threadLaunchRequestKeys: new Set(),
    threadLaunchCount: 0,
  };
  state.runs.set(key, created);
  return created;
}

export function recordVaultToolUse(
  scope: GuardrailRunScope,
  tool: VaultToolName,
  state: McpGuardrailState = defaultMcpGuardrailState,
): void {
  getOrCreateRunRecord(state, scope).vaultToolsUsed.add(tool);
}

export function recordSignInDomainRaised(
  scope: GuardrailRunScope,
  domain: string | null,
  state: McpGuardrailState = defaultMcpGuardrailState,
): void {
  if (domain === null || domain.length === 0) {
    return;
  }
  getOrCreateRunRecord(state, scope).signInDomainsRaised.add(domain);
}

export function recordComputerFrontmostApp(
  scope: GuardrailRunScope,
  frontmostApp: string | undefined,
  state: McpGuardrailState = defaultMcpGuardrailState,
): void {
  if (frontmostApp === undefined || frontmostApp.trim().length === 0) {
    return;
  }
  getOrCreateRunRecord(state, scope).lastComputerFrontmostApp = frontmostApp.trim();
}

export function getLastComputerFrontmostApp(
  scope: GuardrailRunScope,
  state: McpGuardrailState = defaultMcpGuardrailState,
): string | undefined {
  return state.runs.get(guardrailRunKey(scope))?.lastComputerFrontmostApp;
}

function parseCsvList(raw: string | undefined): readonly string[] {
  if (raw === undefined || raw.trim().length === 0) {
    return [];
  }
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function isTruthyEnvFlag(raw: string | undefined): boolean {
  if (raw === undefined) {
    return false;
  }
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

function normalizeDomainToken(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0) {
    return null;
  }
  const withoutLeadingDot = trimmed.replace(/^\.+/, "").replace(/\.+$/, "");
  const withoutWww = withoutLeadingDot.startsWith("www.")
    ? withoutLeadingDot.slice(4)
    : withoutLeadingDot;
  return withoutWww.length > 0 ? withoutWww : null;
}

function extractSignInDomain(urlOrHost: string): string | null {
  const trimmed = urlOrHost.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const candidates = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? [trimmed] : [`https://${trimmed}`];
  for (const candidate of candidates) {
    try {
      const parsed = new URL(candidate);
      if (parsed.hostname.length > 0) {
        return normalizeDomainToken(parsed.hostname);
      }
    } catch {
      // Ignore invalid URL candidates.
    }
  }
  return null;
}

function matchesDomainRule(hostname: string, ruleDomain: string): boolean {
  const normalizedHost = normalizeDomainToken(hostname);
  const normalizedRule = normalizeDomainToken(ruleDomain);
  if (normalizedHost === null || normalizedRule === null) {
    return false;
  }
  return normalizedHost === normalizedRule || normalizedHost.endsWith(`.${normalizedRule}`);
}

function resolveHighRiskSignInDomains(
  env: NodeJS.ProcessEnv = process.env,
  extraDomains?: readonly string[],
): readonly string[] {
  const combined = new Set<string>();
  for (const domain of DEFAULT_HIGH_RISK_SIGN_IN_DOMAINS) {
    const normalized = normalizeDomainToken(domain);
    if (normalized !== null) {
      combined.add(normalized);
    }
  }
  for (const domain of parseCsvList(env.CODEWRENCH_HIGH_RISK_SIGN_IN_DOMAINS)) {
    const normalized = normalizeDomainToken(domain);
    if (normalized !== null) {
      combined.add(normalized);
    }
  }
  if (extraDomains !== undefined) {
    for (const domain of extraDomains) {
      const normalized = normalizeDomainToken(domain);
      if (normalized !== null) {
        combined.add(normalized);
      }
    }
  }
  return [...combined];
}

function isHighRiskSignInDomain(
  domain: string,
  highRiskDomains: readonly string[] = resolveHighRiskSignInDomains(),
): boolean {
  return highRiskDomains.some((rule) => matchesDomainRule(domain, rule));
}

export type SignInGuardDecision =
  | { readonly allowed: true; readonly domain: string | null }
  | {
      readonly allowed: false;
      readonly code: "duplicate_sign_in_domain" | "high_risk_vault_check_required";
      readonly domain: string;
      readonly message: string;
    };

export interface GuardSignInOptions {
  readonly state?: McpGuardrailState;
  readonly env?: NodeJS.ProcessEnv;
  readonly highRiskDomains?: readonly string[];
}

export function guardSignInNeeded(
  scope: GuardrailRunScope,
  input: { readonly url: string },
  options: GuardSignInOptions = {},
): SignInGuardDecision {
  const state = options.state ?? defaultMcpGuardrailState;
  const domain = extractSignInDomain(input.url);
  if (domain === null) {
    return { allowed: true, domain: null };
  }

  const record = state.runs.get(guardrailRunKey(scope));
  if (record !== undefined && record.signInDomainsRaised.has(domain)) {
    return {
      allowed: false,
      code: "duplicate_sign_in_domain",
      domain,
      message: `A sign_in_needed card was already requested for ${domain} in this run. Wait for the existing sign-in card or reuse the session instead of raising a duplicate card.`,
    };
  }

  const highRiskDomains =
    options.highRiskDomains ?? resolveHighRiskSignInDomains(options.env ?? process.env);
  if (
    isHighRiskSignInDomain(domain, highRiskDomains) &&
    (record === undefined || record.vaultToolsUsed.size === 0)
  ) {
    return {
      allowed: false,
      code: "high_risk_vault_check_required",
      domain,
      message: `Refused sign_in_needed for high-risk domain ${domain}: check saved credentials first via secret_list, vault_fill, or secret_request before asking the owner to sign in.`,
    };
  }

  return { allowed: true, domain };
}

export type ThreadLaunchGuardDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly code: "thread_launch_blocked" | "thread_launch_limit_exceeded";
      readonly message: string;
    };

export interface GuardThreadLaunchOptions {
  readonly state?: McpGuardrailState;
  readonly env?: NodeJS.ProcessEnv;
  readonly maxPerRun?: number;
  readonly blockAll?: boolean;
}

export function guardThreadLaunch(
  scope: GuardrailRunScope,
  input: {
    readonly tool: "t3_thread_launch" | "create_threads";
    readonly count: number;
    readonly clientRequestId?: string;
  },
  options: GuardThreadLaunchOptions = {},
): ThreadLaunchGuardDecision {
  const env = options.env ?? process.env;
  const blockAll = options.blockAll ?? isTruthyEnvFlag(env.CODEWRENCH_BLOCK_THREAD_LAUNCH);
  if (blockAll) {
    return {
      allowed: false,
      code: "thread_launch_blocked",
      message: `${input.tool} is blocked by server guardrail policy (CODEWRENCH_BLOCK_THREAD_LAUNCH). Use delegate_task for subagent work unless top-level thread creation is explicitly enabled.`,
    };
  }

  const parsedEnvMax =
    env.CODEWRENCH_MAX_THREAD_LAUNCHES_PER_RUN !== undefined
      ? Number.parseInt(env.CODEWRENCH_MAX_THREAD_LAUNCHES_PER_RUN, 10)
      : Number.NaN;
  const maxPerRun =
    options.maxPerRun ??
    (Number.isFinite(parsedEnvMax) && parsedEnvMax >= 0
      ? parsedEnvMax
      : DEFAULT_MAX_THREAD_LAUNCHES_PER_RUN);

  const state = options.state ?? defaultMcpGuardrailState;
  const record = state.runs.get(guardrailRunKey(scope));
  const requestKey =
    input.clientRequestId !== undefined && input.clientRequestId.trim().length > 0
      ? `${input.tool}:${input.clientRequestId.trim()}`
      : undefined;
  if (requestKey !== undefined && record?.threadLaunchRequestKeys.has(requestKey)) {
    return { allowed: true };
  }

  const increment = Math.max(1, input.count);
  const currentCount = record?.threadLaunchCount ?? 0;
  if (currentCount + increment > maxPerRun) {
    return {
      allowed: false,
      code: "thread_launch_limit_exceeded",
      message: `${input.tool} refused: requesting ${increment} top-level thread(s) would exceed the per-run guardrail limit of ${maxPerRun} (already launched ${currentCount}). Use delegate_task for subagent work instead of fanning out top-level threads.`,
    };
  }

  return { allowed: true };
}

export function recordThreadLaunch(
  scope: GuardrailRunScope,
  input: {
    readonly tool: "t3_thread_launch" | "create_threads";
    readonly count: number;
    readonly clientRequestId?: string;
  },
  state: McpGuardrailState = defaultMcpGuardrailState,
): void {
  const record = getOrCreateRunRecord(state, scope);
  const requestKey =
    input.clientRequestId !== undefined && input.clientRequestId.trim().length > 0
      ? `${input.tool}:${input.clientRequestId.trim()}`
      : undefined;
  if (requestKey !== undefined) {
    if (record.threadLaunchRequestKeys.has(requestKey)) {
      return;
    }
    record.threadLaunchRequestKeys.add(requestKey);
  }
  record.threadLaunchCount += Math.max(1, input.count);
}

const PolicyFileSchema = Schema.Struct({
  blockedDomains: Schema.optional(Schema.Array(Schema.String)),
  blockedUrlSubstrings: Schema.optional(Schema.Array(Schema.String)),
  blockedConversationIds: Schema.optional(Schema.Array(Schema.String)),
  blockedApps: Schema.optional(Schema.Array(Schema.String)),
});
const decodePolicyFile = Schema.decodeUnknownOption(Schema.fromJsonString(PolicyFileSchema));

const ClientHoldRecordSchema = Schema.Struct({
  slug: Schema.optional(Schema.String),
  client: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
  cleared_at: Schema.optional(Schema.NullOr(Schema.String)),
  missive_conversations: Schema.optional(Schema.Array(Schema.String)),
  portal_conversations: Schema.optional(Schema.Array(Schema.String)),
  domains: Schema.optional(Schema.Array(Schema.String)),
  url_substrings: Schema.optional(Schema.Array(Schema.String)),
  blocked_apps: Schema.optional(Schema.Array(Schema.String)),
});
const decodeClientHoldRecord = Schema.decodeUnknownOption(
  Schema.fromJsonString(ClientHoldRecordSchema),
);

export interface HeldConversationRule {
  readonly conversationId: string;
  readonly channel: "missive" | "portal" | "generic";
  readonly client?: string;
  readonly reason?: string;
}

export interface PreviewSendGuardPolicy {
  readonly blockedDomains: readonly string[];
  readonly blockedUrlSubstrings: readonly string[];
  readonly heldConversations: readonly HeldConversationRule[];
  readonly blockedApps: readonly string[];
}

export interface LoadSendGuardPolicyOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly policyFilePath?: string;
  readonly clientHoldsDir?: string;
}

function readUtf8IfExists(filePath: string): string | null {
  try {
    return NodeFS.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function listJsonFilesIfDir(dirPath: string): readonly string[] {
  try {
    const entries = NodeFS.readdirSync(dirPath, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => NodePath.join(dirPath, entry.name));
  } catch {
    return [];
  }
}

export function loadPreviewSendGuardPolicy(
  options: LoadSendGuardPolicyOptions = {},
): PreviewSendGuardPolicy {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? NodeOS.homedir();

  const blockedDomains = new Set<string>();
  const blockedUrlSubstrings = new Set<string>();
  const blockedApps = new Set<string>();
  const heldConversations: HeldConversationRule[] = [];

  for (const token of parseCsvList(env.CODEWRENCH_CLIENT_HOLD_DOMAINS)) {
    if (token.includes("/")) {
      blockedUrlSubstrings.add(token.toLowerCase());
    } else {
      const normalized = normalizeDomainToken(token);
      if (normalized !== null) {
        blockedDomains.add(normalized);
      }
    }
  }

  for (const app of parseCsvList(env.CODEWRENCH_CLIENT_HOLD_APPS)) {
    blockedApps.add(app.toLowerCase());
  }

  const policyPath =
    options.policyFilePath ??
    env.CODEWRENCH_CLIENT_HOLDS_POLICY_PATH ??
    NodePath.join(homeDir, ".config", "codewrench", "client-holds.json");
  const rawPolicy = readUtf8IfExists(policyPath);
  if (rawPolicy !== null) {
    const decoded = decodePolicyFile(rawPolicy);
    if (Option.isSome(decoded)) {
      for (const domain of decoded.value.blockedDomains ?? []) {
        const normalized = normalizeDomainToken(domain);
        if (normalized !== null) {
          blockedDomains.add(normalized);
        }
      }
      for (const sub of decoded.value.blockedUrlSubstrings ?? []) {
        const trimmed = sub.trim().toLowerCase();
        if (trimmed.length > 0) {
          blockedUrlSubstrings.add(trimmed);
        }
      }
      for (const conversationId of decoded.value.blockedConversationIds ?? []) {
        const trimmed = conversationId.trim();
        if (trimmed.length > 0) {
          heldConversations.push({ conversationId: trimmed, channel: "generic" });
        }
      }
      for (const app of decoded.value.blockedApps ?? []) {
        const trimmed = app.trim().toLowerCase();
        if (trimmed.length > 0) {
          blockedApps.add(trimmed);
        }
      }
    }
  }

  const holdsDirs: string[] = [];
  if (options.clientHoldsDir !== undefined) {
    holdsDirs.push(options.clientHoldsDir);
  } else if (env.CLIENT_HOLDS_DIR !== undefined && env.CLIENT_HOLDS_DIR.trim().length > 0) {
    holdsDirs.push(env.CLIENT_HOLDS_DIR.trim());
  } else {
    holdsDirs.push(NodePath.join(homeDir, ".config", "codewrench", "client-holds"));
    holdsDirs.push(NodePath.join(homeDir, "knowledge-base", "client-holds"));
  }

  for (const holdsDir of holdsDirs) {
    for (const filePath of listJsonFilesIfDir(holdsDir)) {
      const rawHold = readUtf8IfExists(filePath);
      if (rawHold === null) {
        continue;
      }
      const decoded = decodeClientHoldRecord(rawHold);
      if (Option.isNone(decoded)) {
        continue;
      }
      const hold = decoded.value;
      // Cleared holds are inactive and must not block sends.
      if (
        hold.cleared_at !== undefined &&
        hold.cleared_at !== null &&
        hold.cleared_at.trim().length > 0
      ) {
        continue;
      }
      const client = hold.client ?? hold.slug;
      const reason = hold.reason;
      for (const conversationId of hold.missive_conversations ?? []) {
        const trimmed = conversationId.trim();
        if (trimmed.length > 0) {
          heldConversations.push({
            conversationId: trimmed,
            channel: "missive",
            ...(client !== undefined ? { client } : {}),
            ...(reason !== undefined ? { reason } : {}),
          });
        }
      }
      for (const conversationId of hold.portal_conversations ?? []) {
        const trimmed = conversationId.trim();
        if (trimmed.length > 0) {
          heldConversations.push({
            conversationId: trimmed,
            channel: "portal",
            ...(client !== undefined ? { client } : {}),
            ...(reason !== undefined ? { reason } : {}),
          });
        }
      }
      for (const domain of hold.domains ?? []) {
        const normalized = normalizeDomainToken(domain);
        if (normalized !== null) {
          blockedDomains.add(normalized);
        }
      }
      for (const sub of hold.url_substrings ?? []) {
        const trimmed = sub.trim().toLowerCase();
        if (trimmed.length > 0) {
          blockedUrlSubstrings.add(trimmed);
        }
      }
      for (const app of hold.blocked_apps ?? []) {
        const trimmed = app.trim().toLowerCase();
        if (trimmed.length > 0) {
          blockedApps.add(trimmed);
        }
      }
    }
  }

  return {
    blockedDomains: [...blockedDomains],
    blockedUrlSubstrings: [...blockedUrlSubstrings],
    heldConversations,
    blockedApps: [...blockedApps],
  };
}

export function hasActivePreviewSendPolicy(policy: PreviewSendGuardPolicy): boolean {
  return (
    policy.blockedDomains.length > 0 ||
    policy.blockedUrlSubstrings.length > 0 ||
    policy.heldConversations.length > 0
  );
}

function hasActiveComputerSendPolicy(policy: PreviewSendGuardPolicy): boolean {
  return (
    policy.blockedApps.length > 0 ||
    policy.heldConversations.some((entry) => entry.channel === "missive")
  );
}

export type PreviewSendAction =
  | { readonly kind: "click"; readonly locator?: string; readonly selector?: string }
  | { readonly kind: "press"; readonly key: string; readonly modifiers?: readonly string[] }
  | { readonly kind: "evaluate"; readonly expression: string };

const NON_SEND_CONTROL_RE = /\b(cancel|close|discard|draft|save\s+draft|search|filter|archive)\b/i;
const SEND_CONTROL_RE =
  /(type\s*=\s*["']?submit["']?|\b(send|reply|submit|post|publish|deliver|dispatch)\b|send[-_\s]?(btn|button|message|email|reply|now)|submit[-_\s]?(btn|button|form))/i;
const EVALUATE_SEND_RE =
  /(\.submit\s*\(|\.requestSubmit\s*\(|dispatchEvent\s*\([^)]*(submit|enter)|\.click\s*\([^)]*\)|sendBeacon\s*\(|\bfetch\s*\(|XMLHttpRequest)/i;
const EVALUATE_CLICK_SEND_HINT_RE =
  /(submit|send|reply|publish|deliver|post|button\[type=['"]?submit['"]?\])/i;
const SUBMIT_KEYS = new Set(["enter", "return", "numpadenter"]);

export function isOutboundPreviewSendAction(action: PreviewSendAction): boolean {
  switch (action.kind) {
    case "click": {
      const target = `${action.locator ?? ""} ${action.selector ?? ""}`.trim();
      if (target.length === 0) {
        return false;
      }
      if (NON_SEND_CONTROL_RE.test(target) && !/type\s*=\s*["']?submit["']?/i.test(target)) {
        return false;
      }
      return SEND_CONTROL_RE.test(target);
    }
    case "press": {
      return SUBMIT_KEYS.has(action.key.trim().toLowerCase());
    }
    case "evaluate": {
      const expr = action.expression.trim();
      if (expr.length === 0) {
        return false;
      }
      if (
        /(\.submit\s*\(|\.requestSubmit\s*\(|dispatchEvent\s*\([^)]*(submit|enter)|sendBeacon\s*\()/i.test(
          expr,
        )
      ) {
        return true;
      }
      if (EVALUATE_SEND_RE.test(expr) && EVALUATE_CLICK_SEND_HINT_RE.test(expr)) {
        return true;
      }
      return false;
    }
  }
}

export type ProtectedUrlMatch =
  | { readonly matched: false }
  | {
      readonly matched: true;
      readonly rule: string;
      readonly reason: string;
      readonly client?: string;
    };

function matchProtectedSendUrl(
  url: string | undefined,
  policy: PreviewSendGuardPolicy,
): ProtectedUrlMatch {
  if (url === undefined || url.trim().length === 0) {
    return { matched: false };
  }
  const normalizedUrl = url.trim().toLowerCase();
  const hostname = extractSignInDomain(url);

  for (const hold of policy.heldConversations) {
    if (normalizedUrl.includes(hold.conversationId.toLowerCase())) {
      return {
        matched: true,
        rule: `conversation:${hold.conversationId}`,
        reason:
          hold.reason ??
          `Active client hold on ${hold.channel} conversation ${hold.conversationId}`,
        ...(hold.client !== undefined ? { client: hold.client } : {}),
      };
    }
  }

  for (const sub of policy.blockedUrlSubstrings) {
    if (normalizedUrl.includes(sub)) {
      return {
        matched: true,
        rule: `url:${sub}`,
        reason: `Protected send-guard URL pattern (${sub})`,
      };
    }
  }

  if (hostname !== null) {
    for (const domain of policy.blockedDomains) {
      if (matchesDomainRule(hostname, domain)) {
        return {
          matched: true,
          rule: `domain:${domain}`,
          reason: `Protected send-guard domain (${domain})`,
        };
      }
    }
  }

  return { matched: false };
}

export type SendGuardDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly rule: string; readonly message: string };

export function guardPreviewSend(input: {
  readonly action: PreviewSendAction;
  readonly url: string | undefined;
  readonly policy: PreviewSendGuardPolicy;
}): SendGuardDecision {
  if (!isOutboundPreviewSendAction(input.action)) {
    return { allowed: true };
  }
  if (!hasActivePreviewSendPolicy(input.policy)) {
    return { allowed: true };
  }
  const matched = matchProtectedSendUrl(input.url, input.policy);
  if (!matched.matched) {
    return { allowed: true };
  }
  const clientTag = matched.client !== undefined ? ` for ${matched.client}` : "";
  return {
    allowed: false,
    rule: matched.rule,
    message: `Blocked outbound browser send action (${input.action.kind}) on protected URL${clientTag}: ${matched.reason}. Draft only or get explicit owner approval before sending.`,
  };
}

function isOutboundComputerSendAction(action: ComputerAction): boolean {
  if (action._tag !== "key" && action._tag !== "hold_key") {
    return false;
  }
  const parts = action.combo
    .split("+")
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0);
  return parts.some((part) => SUBMIT_KEYS.has(part));
}

export function guardComputerSend(input: {
  readonly action: ComputerAction;
  readonly frontmostApp: string | undefined;
  readonly policy: PreviewSendGuardPolicy;
}): SendGuardDecision {
  if (
    (input.action._tag !== "key" && input.action._tag !== "hold_key") ||
    !isOutboundComputerSendAction(input.action)
  ) {
    return { allowed: true };
  }
  if (!hasActiveComputerSendPolicy(input.policy)) {
    return { allowed: true };
  }
  if (input.frontmostApp === undefined || input.frontmostApp.trim().length === 0) {
    return { allowed: true };
  }
  const normalizedApp = input.frontmostApp.trim().toLowerCase();
  for (const blockedApp of input.policy.blockedApps) {
    if (normalizedApp.includes(blockedApp)) {
      return {
        allowed: false,
        rule: `app:${blockedApp}`,
        message: `Blocked outbound send keystroke (${input.action.combo}) in protected app "${input.frontmostApp}" (send-guard policy). Draft only or get explicit owner approval before sending.`,
      };
    }
  }
  const missiveHold = input.policy.heldConversations.find((entry) => entry.channel === "missive");
  if (missiveHold !== undefined && normalizedApp.includes("missive")) {
    const clientTag = missiveHold.client !== undefined ? ` (${missiveHold.client})` : "";
    return {
      allowed: false,
      rule: `app:missive:${missiveHold.conversationId}`,
      message: `Blocked outbound send keystroke (${input.action.combo}) in Missive while client hold${clientTag} is active. Draft only or get explicit owner approval before sending.`,
    };
  }
  return { allowed: true };
}
