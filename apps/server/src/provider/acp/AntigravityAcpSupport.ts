import {
  ANTIGRAVITY_DEFAULT_MODEL,
  type AntigravityAuthMethod,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type ProviderOptionSelection,
  type ProviderSendTurnInput,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import {
  makeAntigravityStderrHandler,
  makeAntigravityStdoutTransform,
} from "../antigravityAuthSupport.ts";
import * as AcpSessionRuntime from "./AcpSessionRuntime.ts";
import { normalizeAntigravitySessionUpdate } from "./AntigravityProtocol.ts";

export interface AntigravityAcpRuntimeInput extends Omit<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  | "authMethodId"
  | "authenticateEagerly"
  | "cancelBehavior"
  | "clientCapabilities"
  | "onStderr"
  | "resumeMethod"
  | "transformSessionUpdate"
  | "transformStdout"
> {
  /** Device CLI environment supplied for this provider session. */
  readonly agentDeviceEnvironment?: Readonly<Record<string, string>>;
  readonly childProcessSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly onAuthorizationUrl?: (url: string) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  /**
   * Advertise `fs.readTextFile` and `fs.writeTextFile`. The agent then routes
   * workspace reads and writes through T3, which turns each edit into a
   * `session/request_permission` with the file content, instead of writing
   * through its own tools. Chat sessions turn this on. Setup, probe, and text
   * generation helpers leave it off so they never touch a workspace.
   */
  readonly clientFileSystem?: boolean;
  /** ACP `authenticate` method id. Defaults to the personal Google account flow. */
  readonly authMethod?: AntigravityAuthMethod;
}

/** Normal launches reject browser login; only the auth flow supplies `onAuthorizationUrl`. */
export const makeAntigravityAcpRuntime = Effect.fn("makeAntigravityAcpRuntime")(function* (
  input: AntigravityAcpRuntimeInput,
): Effect.fn.Return<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  Crypto.Crypto | Scope.Scope
> {
  const context = yield* Layer.build(
    AcpSessionRuntime.layer({
      ...input,
      authMethodId: input.authMethod ?? "oauth-personal",
      authenticateEagerly: true,
      resumeMethod: "resume",
      cancelBehavior: "wait-for-prompt",
      clientCapabilities: {
        fs: {
          readTextFile: input.clientFileSystem === true,
          writeTextFile: input.clientFileSystem === true,
        },
        terminal: false,
      },
      transformStdout: makeAntigravityStdoutTransform(
        input.onAuthorizationUrl ? { onAuthorizationUrl: input.onAuthorizationUrl } : {},
      ),
      onStderr: makeAntigravityStderrHandler(
        input.onAuthorizationUrl ? { onAuthorizationUrl: input.onAuthorizationUrl } : {},
      ),
      transformSessionUpdate: normalizeAntigravitySessionUpdate,
    }).pipe(
      Layer.provide(
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, input.childProcessSpawner),
      ),
    ),
  );
  return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(context));
});

function isAntigravityGuardedShellEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const raw = env.CODEWRENCH_ANTIGRAVITY_GUARDED_SHELL?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

export function antigravityPermissionMode(
  runtimeMode: RuntimeMode,
  options?: {
    readonly guardedShell?: boolean;
    readonly env?: Readonly<Record<string, string | undefined>>;
  },
): string {
  switch (runtimeMode) {
    case "full-access":
      // When guarded shell mode is enabled, keep Antigravity in `default` mode so
      // shell commands and native edits route through `session/request_permission`
      // where T3 evaluates ShellGuardService and auto-allows safe operations.
      return (options?.guardedShell ?? isAntigravityGuardedShellEnabled(options?.env))
        ? "default"
        : "yolo";
    case "auto-accept-edits":
      return "auto_edit";
    case "auto":
    case "approval-required":
      return "default";
  }
}

export const ANTIGRAVITY_EFFORT_OPTION_ID = "effort";

const ANTIGRAVITY_EFFORT_TIERS = [
  { id: "minimal", label: "Minimal" },
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "Extra High" },
  { id: "max", label: "Max" },
] as const;

type AntigravityEffortId = (typeof ANTIGRAVITY_EFFORT_TIERS)[number]["id"];

const EFFORT_TIER_RANK = new Map<AntigravityEffortId, number>(
  ANTIGRAVITY_EFFORT_TIERS.map((tier, index) => [tier.id, index]),
);
const EFFORT_TIER_LABEL = new Map<AntigravityEffortId, string>(
  ANTIGRAVITY_EFFORT_TIERS.map((tier) => [tier.id, tier.label]),
);

const EFFORT_TOKEN_MAP: Readonly<Record<string, AntigravityEffortId>> = {
  minimal: "minimal",
  low: "low",
  med: "medium",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  extrahigh: "xhigh",
  max: "max",
};

function normalizeEffortToken(raw: string): AntigravityEffortId | null {
  const key = raw.toLowerCase().replace(/[\s_-]+/g, "");
  return EFFORT_TOKEN_MAP[key] ?? null;
}

function parseEffortFromSlug(
  value: string,
): { readonly baseSlug: string; readonly effort: AntigravityEffortId } | null {
  const match = /^(.+?)-(minimal|low|medium|med|high|xhigh|extra-high|max)$/i.exec(value);
  if (!match) return null;
  const baseSlug = match[1]?.trim() ?? "";
  const effort = normalizeEffortToken(match[2] ?? "");
  if (!baseSlug || effort === null) return null;
  return { baseSlug, effort };
}

function parseEffortFromParenName(
  name: string,
): { readonly baseName: string; readonly effort: AntigravityEffortId } | null {
  const match = /^(.+?)\s*\(([^()]+)\)\s*$/.exec(name);
  if (!match) return null;
  const baseName = match[1]?.trim() ?? "";
  const effort = normalizeEffortToken(match[2] ?? "");
  if (!baseName || effort === null) return null;
  return { baseName, effort };
}

function parseEffortFromTrailingWordName(
  name: string,
  expectedEffort: AntigravityEffortId,
): string | null {
  const match = /^(.+?)\s+(minimal|low|medium|med|high|xhigh|extra\s+high|max)$/i.exec(name);
  if (!match) return null;
  const baseName = match[1]?.trim() ?? "";
  const effort = normalizeEffortToken(match[2] ?? "");
  if (!baseName || effort !== expectedEffort) return null;
  return baseName;
}

function slugifyModelName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

interface RawAntigravityModelEntry {
  readonly value: string;
  readonly name: string;
}

interface AntigravityEffortVariant {
  readonly effort: AntigravityEffortId;
  readonly label: string;
  readonly nativeId: string;
}

interface GroupedAntigravityModel {
  readonly slug: string;
  readonly name: string;
  readonly isDefault: boolean;
  readonly defaultEffort?: AntigravityEffortId;
  readonly variants: ReadonlyArray<AntigravityEffortVariant>;
  readonly nativeIds: ReadonlyArray<string>;
}

interface ParsedCandidate {
  readonly value: string;
  readonly name: string;
  readonly effort: AntigravityEffortId;
  readonly baseSlug: string | null;
  readonly baseName: string | null;
  readonly groupKey: string;
}

/**
 * Collapses Antigravity's per-effort ACP model entries (such as
 * `gemini-4-neon-high`, `gemini-4-neon-medium`, `gemini-4-neon-low`) into one
 * base model with an `effort` option, while keeping standalone models intact.
 */
export function groupAntigravityAcpModels(
  entries: ReadonlyArray<RawAntigravityModelEntry>,
  currentValue?: string | null,
): ReadonlyArray<GroupedAntigravityModel> {
  const seen = new Set<string>();
  const deduped: Array<RawAntigravityModelEntry> = [];
  for (const entry of entries) {
    const value = entry.value.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    const name = entry.name.trim() || value;
    deduped.push({ value, name });
  }

  const parsed: Array<
    | { readonly kind: "standalone"; readonly entry: RawAntigravityModelEntry }
    | { readonly kind: "candidate"; readonly candidate: ParsedCandidate }
  > = [];

  for (const entry of deduped) {
    const paren = parseEffortFromParenName(entry.name);
    const slug = parseEffortFromSlug(entry.value);
    if (paren && slug && paren.effort !== slug.effort) {
      parsed.push({ kind: "standalone", entry });
      continue;
    }
    const effort = paren?.effort ?? slug?.effort ?? null;
    if (effort === null) {
      parsed.push({ kind: "standalone", entry });
      continue;
    }
    const trailingWordBaseName =
      !paren && slug ? parseEffortFromTrailingWordName(entry.name, slug.effort) : null;
    const baseName = paren?.baseName ?? trailingWordBaseName;
    const baseSlug = slug?.baseSlug ?? null;
    const groupKey = baseName
      ? `name:${baseName.toLowerCase()}`
      : `slug:${(baseSlug ?? entry.value).toLowerCase()}`;
    parsed.push({
      kind: "candidate",
      candidate: {
        value: entry.value,
        name: entry.name,
        effort,
        baseSlug,
        baseName,
        groupKey,
      },
    });
  }

  const standaloneValues = new Set(
    parsed.flatMap((item) => (item.kind === "standalone" ? [item.entry.value] : [])),
  );

  interface Bucket {
    readonly key: string;
    readonly members: Array<ParsedCandidate>;
    readonly efforts: Set<AntigravityEffortId>;
  }

  const buckets = new Map<string, Bucket>();
  const order: Array<
    | { readonly kind: "standalone"; readonly entry: RawAntigravityModelEntry }
    | { readonly kind: "bucket"; readonly key: string }
  > = [];

  for (const item of parsed) {
    if (item.kind === "standalone") {
      order.push(item);
      continue;
    }
    const { candidate } = item;
    let bucket = buckets.get(candidate.groupKey);
    if (!bucket) {
      bucket = { key: candidate.groupKey, members: [], efforts: new Set() };
      buckets.set(candidate.groupKey, bucket);
      order.push({ kind: "bucket", key: candidate.groupKey });
    }
    if (bucket.efforts.has(candidate.effort)) {
      order.push({
        kind: "standalone",
        entry: { value: candidate.value, name: candidate.name },
      });
      continue;
    }
    bucket.efforts.add(candidate.effort);
    bucket.members.push(candidate);
  }

  const usedSlugs = new Set(standaloneValues);
  const grouped: Array<GroupedAntigravityModel> = [];

  for (const item of order) {
    if (item.kind === "standalone") {
      grouped.push({
        slug: item.entry.value,
        name: item.entry.name,
        isDefault: item.entry.value === currentValue,
        variants: [],
        nativeIds: [item.entry.value],
      });
      continue;
    }
    const bucket = buckets.get(item.key);
    if (!bucket || bucket.members.length === 0) continue;
    const first = bucket.members[0]!;
    if (bucket.members.length === 1) {
      grouped.push({
        slug: first.value,
        name: first.name,
        isDefault: first.value === currentValue,
        variants: [],
        nativeIds: [first.value],
      });
      continue;
    }
    const baseSlug =
      bucket.members.find((member) => member.baseSlug !== null)?.baseSlug ??
      (first.baseName ? slugifyModelName(first.baseName) : first.value);
    if (!baseSlug || usedSlugs.has(baseSlug)) {
      for (const member of bucket.members) {
        grouped.push({
          slug: member.value,
          name: member.name,
          isDefault: member.value === currentValue,
          variants: [],
          nativeIds: [member.value],
        });
      }
      continue;
    }
    usedSlugs.add(baseSlug);
    const baseName =
      bucket.members.find((member) => member.baseName !== null)?.baseName ?? baseSlug;
    const currentMember = bucket.members.find((member) => member.value === currentValue);
    const defaultEffort = currentMember?.effort ?? first.effort;
    const variants: Array<AntigravityEffortVariant> = [...bucket.members]
      .toSorted(
        (left, right) =>
          (EFFORT_TIER_RANK.get(left.effort) ?? 0) - (EFFORT_TIER_RANK.get(right.effort) ?? 0),
      )
      .map((member) => ({
        effort: member.effort,
        label: EFFORT_TIER_LABEL.get(member.effort) ?? member.effort,
        nativeId: member.value,
      }));
    grouped.push({
      slug: baseSlug,
      name: baseName,
      isDefault: currentMember !== undefined,
      defaultEffort,
      variants,
      nativeIds: bucket.members.map((member) => member.value),
    });
  }

  return grouped;
}

function antigravityModelOptions(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
) {
  const model = configOptions.find(
    (option) => option.id === "model" || option.category === "model",
  );
  if (model?.type !== "select") return [];
  return model.options.flatMap((entry) => ("value" in entry ? [entry] : entry.options));
}

function readRequestedEffort(
  options: ReadonlyArray<ProviderOptionSelection> | null | undefined,
): AntigravityEffortId | null {
  const selection = options?.find((candidate) => candidate.id === ANTIGRAVITY_EFFORT_OPTION_ID);
  if (!selection || typeof selection.value !== "string") return null;
  return normalizeEffortToken(selection.value);
}

function pickGroupVariant(
  group: GroupedAntigravityModel,
  requestedEffort: AntigravityEffortId | null,
): string | undefined {
  if (group.variants.length === 0) {
    return group.nativeIds[0];
  }
  if (requestedEffort !== null) {
    const exact = group.variants.find((variant) => variant.effort === requestedEffort);
    if (exact) return exact.nativeId;
    const targetRank = EFFORT_TIER_RANK.get(requestedEffort);
    if (targetRank !== undefined) {
      let best: AntigravityEffortVariant | undefined;
      let bestDistance = Number.POSITIVE_INFINITY;
      for (const variant of group.variants) {
        const rank = EFFORT_TIER_RANK.get(variant.effort);
        if (rank === undefined) continue;
        const distance = Math.abs(rank - targetRank);
        if (
          distance < bestDistance ||
          (distance === bestDistance &&
            best !== undefined &&
            variant.effort === group.defaultEffort)
        ) {
          best = variant;
          bestDistance = distance;
        }
      }
      if (best) return best.nativeId;
    }
  }
  return (
    group.variants.find((variant) => variant.effort === group.defaultEffort)?.nativeId ??
    group.variants[0]?.nativeId
  );
}

function resolveCandidateToNativeId(
  candidate: string,
  requestedEffort: AntigravityEffortId | null,
  nativeOptions: ReadonlyArray<RawAntigravityModelEntry>,
  groups: ReadonlyArray<GroupedAntigravityModel>,
): string | undefined {
  const exactNative = nativeOptions.find((option) => option.value === candidate);
  if (exactNative) {
    if (requestedEffort === null) {
      return exactNative.value;
    }
    const containingGroup = groups.find(
      (group) => group.variants.length > 0 && group.nativeIds.includes(exactNative.value),
    );
    return containingGroup ? pickGroupVariant(containingGroup, requestedEffort) : exactNative.value;
  }
  const group = groups.find((entry) => entry.slug === candidate);
  if (group) {
    return pickGroupVariant(group, requestedEffort);
  }
  return undefined;
}

/**
 * Resolves the model a turn should run on. A saved selection (either a native
 * ACP model ID or a collapsed base model + `effort` option) is mapped to the
 * exact native ACP model ID offered by the account. The provider default alias
 * resolves to `defaultModel` when offered, and otherwise leaves the agent's
 * current selection standing.
 */
function resolveAntigravityModel(input: {
  readonly configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>;
  readonly model: string | null | undefined;
  readonly options?: ReadonlyArray<ProviderOptionSelection> | null | undefined;
  readonly defaultModel?: string | undefined;
}): string | undefined {
  const modelConfig = input.configOptions.find(
    (option) => option.id === "model" || option.category === "model",
  );
  const current = modelConfig?.type === "select" ? modelConfig.currentValue : undefined;
  const nativeOptions = antigravityModelOptions(input.configOptions);
  const groups = groupAntigravityAcpModels(nativeOptions, current);
  const requestedEffort = readRequestedEffort(input.options);

  if (input.model && input.model !== ANTIGRAVITY_DEFAULT_MODEL) {
    return (
      resolveCandidateToNativeId(input.model, requestedEffort, nativeOptions, groups) ?? input.model
    );
  }
  const defaultResolved = input.defaultModel
    ? resolveCandidateToNativeId(input.defaultModel, requestedEffort, nativeOptions, groups)
    : undefined;
  if (defaultResolved !== undefined) {
    return defaultResolved;
  }
  if (current !== undefined && requestedEffort !== null) {
    return resolveCandidateToNativeId(current, requestedEffort, nativeOptions, groups) ?? current;
  }
  return current;
}

/** Never replace a saved selection with the default returned by a cold resume. */
export const applyAntigravityAcpModelSelection = Effect.fn("applyAntigravityAcpModelSelection")(
  function* <E>(input: {
    readonly runtime: Pick<
      AcpSessionRuntime.AcpSessionRuntime["Service"],
      "getConfigOptions" | "setModel"
    >;
    readonly model: string | null | undefined;
    readonly options?: ReadonlyArray<ProviderOptionSelection> | null | undefined;
    /** Model to select for the provider default alias. See `resolveAntigravityModel`. */
    readonly defaultModel?: string | undefined;
    readonly mapError: (cause: EffectAcpErrors.AcpError) => E;
  }): Effect.fn.Return<string | undefined, E> {
    const configOptions = yield* input.runtime.getConfigOptions;
    const modelConfig = configOptions.find(
      (option) => option.id === "model" || option.category === "model",
    );
    const current = modelConfig?.type === "select" ? modelConfig.currentValue : undefined;
    const resolved = resolveAntigravityModel({
      configOptions,
      model: input.model,
      options: input.options,
      defaultModel: input.defaultModel,
    });
    // The default alias never sends an internal ID. It selects the manifest
    // default (or requested effort on the default model) when that differs
    // from the agent's current model, and otherwise leaves the agent's choice
    // alone.
    const explicit = Boolean(input.model) && input.model !== ANTIGRAVITY_DEFAULT_MODEL;
    if (resolved === undefined || (!explicit && resolved === current)) return current;
    const options = antigravityModelOptions(configOptions);
    if (!options.some((option) => option.value === resolved)) {
      return yield* Effect.fail(
        input.mapError(
          EffectAcpErrors.AcpRequestError.invalidParams(
            `Antigravity model '${resolved}' is unavailable for this Google account. Select an available model.`,
          ),
        ),
      );
    }
    yield* input.runtime.setModel(resolved).pipe(Effect.mapError(input.mapError));
    return resolved;
  },
);

const IMAGE_MIME_TYPES = new Set(["image/bmp", "image/jpeg", "image/png", "image/webp"]);
// Formats the bundled SDK's Audio type accepts. Anything else is rejected up front.
const AUDIO_MIME_TYPES = new Set([
  "audio/aac",
  "audio/flac",
  "audio/mp3",
  "audio/mpeg",
  "audio/mp4",
  "audio/m4a",
  "audio/x-m4a",
  "audio/ogg",
  "audio/wav",
  "audio/x-wav",
  "audio/webm",
]);
const ANTIGRAVITY_MAX_AUDIO_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const TEXT_MIME_TYPES = new Set([
  "application/json",
  "application/ld+json",
  "application/javascript",
  "application/typescript",
  "application/xml",
  "application/yaml",
  "application/x-yaml",
  "application/x-sh",
]);
const TEXT_FILE_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".mdx",
  ".json",
  ".jsonl",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
  ".csv",
  ".tsv",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".html",
  ".css",
  ".scss",
  ".less",
  ".py",
  ".rs",
  ".go",
  ".java",
  ".kt",
  ".swift",
  ".c",
  ".h",
  ".cc",
  ".cpp",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".sh",
  ".bash",
  ".zsh",
  ".sql",
  ".graphql",
  ".svelte",
  ".vue",
  ".log",
  ".diff",
  ".patch",
  ".ini",
  ".conf",
]);
const ANTIGRAVITY_MAX_TEXT_ATTACHMENT_BYTES = 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = PROVIDER_SEND_TURN_MAX_FILE_BYTES;

/**
 * Sends supported uploads as native ACP content. Other files, and native
 * candidates over their limits, reach the agent through the saved path
 * ProviderService puts in the text block.
 */
export const buildAntigravityPrompt = Effect.fn("buildAntigravityPrompt")(function* (input: {
  readonly input: ProviderSendTurnInput["input"];
  readonly attachments: ProviderSendTurnInput["attachments"];
  readonly attachmentsDir: string;
}): Effect.fn.Return<
  ReadonlyArray<EffectAcpSchema.ContentBlock>,
  EffectAcpErrors.AcpError,
  FileSystem.FileSystem | Path.Path
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const blocks: Array<EffectAcpSchema.ContentBlock> = [];
  const text = input.input?.trim();
  if (text) blocks.push({ type: "text", text });
  let totalBytes = 0;

  for (const attachment of input.attachments ?? []) {
    const isPastedText =
      attachment.type === "file" &&
      "source" in attachment &&
      attachment.source?._tag === "pasted-text";
    // ProviderService has already put the file path in the text block. Keep a
    // folded clipboard paste lazy so the agent can search or sample it rather
    // than paying to embed the entire resource in context immediately.
    const mimeType = attachment.mimeType.toLowerCase().split(";", 1)[0] ?? "";
    const image = attachment.type === "image" && IMAGE_MIME_TYPES.has(mimeType);
    const audio = attachment.type === "file" && AUDIO_MIME_TYPES.has(mimeType);
    const pdf = attachment.type === "file" && mimeType === "application/pdf";
    const textFile =
      attachment.type === "file" &&
      (mimeType.startsWith("text/") ||
        TEXT_MIME_TYPES.has(mimeType) ||
        TEXT_FILE_EXTENSIONS.has(path.extname(attachment.name).toLowerCase()));
    const isPathOnly =
      attachment.type === "file" && (isPastedText || (!audio && !pdf && !textFile));
    if (attachment.type === "image" && !image) {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `Antigravity does not support '${attachment.name}' (${attachment.mimeType}). Attach a BMP, JPEG, PNG, WebP, PDF, audio, or text file.`,
      );
    }
    const attachmentPath = resolveAttachmentPath({
      attachmentsDir: input.attachmentsDir,
      attachment,
    });
    if (!attachmentPath) {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `Invalid attachment '${attachment.name}'.`,
      );
    }
    const info = yield* fileSystem
      .stat(attachmentPath)
      .pipe(
        Effect.mapError(() =>
          EffectAcpErrors.AcpRequestError.invalidParams(
            `Could not read attachment '${attachment.name}'.`,
          ),
        ),
      );
    if (info.type !== "File") {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `Could not read attachment '${attachment.name}'.`,
      );
    }
    if (isPathOnly) continue;
    const size = Number(info.size);
    const limit = image
      ? PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
      : audio
        ? ANTIGRAVITY_MAX_AUDIO_ATTACHMENT_BYTES
        : pdf
          ? MAX_TOTAL_ATTACHMENT_BYTES
          : ANTIGRAVITY_MAX_TEXT_ATTACHMENT_BYTES;
    if (
      attachment.type === "file" &&
      (size > limit || totalBytes + size > MAX_TOTAL_ATTACHMENT_BYTES)
    ) {
      continue;
    }
    totalBytes += size;
    if (size > limit || totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `Image '${attachment.name}' is too large. Antigravity accepts images up to 10 MiB and 50 MiB of native attachments per message.`,
      );
    }
    const uri = yield* path.toFileUrl(attachmentPath).pipe(
      Effect.map((url) => url.href),
      Effect.mapError(() =>
        EffectAcpErrors.AcpRequestError.invalidParams(`Invalid attachment '${attachment.name}'.`),
      ),
    );
    if (pdf) {
      blocks.push({ type: "resource_link", uri, name: attachment.name, mimeType });
      continue;
    }
    const bytes = yield* fileSystem.stream(attachmentPath, { bytesToRead: limit + 1 }).pipe(
      Stream.runCollect,
      Effect.map((chunks) => Buffer.concat(chunks)),
      Effect.mapError(() =>
        EffectAcpErrors.AcpRequestError.invalidParams(
          `Could not read attachment '${attachment.name}'.`,
        ),
      ),
    );
    totalBytes += bytes.length - size;
    if (bytes.length > limit || totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `Attachment '${attachment.name}' changed while being read and is too large.`,
      );
    }
    if (image) {
      blocks.push({ type: "image", data: Buffer.from(bytes).toString("base64"), mimeType });
    } else if (audio) {
      blocks.push({ type: "audio", data: Buffer.from(bytes).toString("base64"), mimeType });
    } else {
      const decoded = yield* Effect.try({
        try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        catch: () =>
          EffectAcpErrors.AcpRequestError.invalidParams(
            `Attachment '${attachment.name}' is not a UTF-8 text file.`,
          ),
      });
      if (decoded.includes("\0")) {
        return yield* EffectAcpErrors.AcpRequestError.invalidParams(
          `Attachment '${attachment.name}' contains binary data.`,
        );
      }
      blocks.push({ type: "resource", resource: { uri, mimeType, text: decoded } });
    }
  }
  if (blocks.length === 0) {
    return yield* EffectAcpErrors.AcpRequestError.invalidParams(
      "A turn requires text or supported attachments.",
    );
  }
  return blocks;
});
