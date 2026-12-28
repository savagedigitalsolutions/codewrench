import {
  ANTIGRAVITY_DEFAULT_MODEL,
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelSelection,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderFailure,
  type ProviderSetupError,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import type { SelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as EffectAcpErrors from "effect-acp/errors";

import type { ServerConfig } from "../../config.ts";
import type { AntigravityAuth } from "../../provider/AntigravityAuth.ts";
import { ShellGuardService, type ShellGuardConfig } from "../../provider/ShellGuardService.ts";
import { acpPermissionDisposition } from "../../provider/acp/AcpClientPolicy.ts";
import type * as AcpSessionRuntime from "../../provider/acp/AcpSessionRuntime.ts";
import {
  ANTIGRAVITY_EFFORT_OPTION_ID,
  antigravityPermissionMode,
  applyAntigravityAcpModelSelection,
  type AntigravityAcpRuntimeInput,
} from "../../provider/acp/AntigravityAcpSupport.ts";
import {
  readAntigravityClientTextFile,
  writeAntigravityClientTextFile,
} from "../../provider/acp/AntigravityClientFiles.ts";
import { findAntigravityOrphanedBackgroundCommandStep } from "../../provider/acp/AntigravitySessionFiles.ts";
import {
  antigravityApprovalOptions,
  antigravitySubagentOutput,
  classifyAntigravitySubagentToolCall,
  extractAntigravityPermissionCommand,
  extractAntigravityPermissionWritePaths,
  extractAntigravityUserInputQuestion,
  makeAntigravityUserInputResponse,
  normalizeAntigravityToolCall,
} from "../../provider/acp/AntigravityProtocol.ts";
import type { IdAllocatorV2 } from "../IdAllocator.ts";
import { NATIVE_SESSION_MISSING_CODE } from "../NativeSessionRecovery.ts";
import { makeProviderFailure } from "../ProviderFailure.ts";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
} from "./AcpAdapterV2.ts";

const ANTIGRAVITY_PROVIDER = ProviderDriverKind.make("antigravity");
const ANTIGRAVITY_GEMINI_CONTEXT_WINDOW_TOKENS = 1_000_000;

export function antigravityContextWindow(modelSelection: ModelSelection): number | undefined {
  if (
    modelSelection.model === ANTIGRAVITY_DEFAULT_MODEL ||
    modelSelection.model === "default" ||
    /^gemini-/i.test(modelSelection.model)
  ) {
    return ANTIGRAVITY_GEMINI_CONTEXT_WINDOW_TOKENS;
  }
  return undefined;
}

/**
 * Effort changes on the same Antigravity model do not alter the native transcript's
 * occupancy or context window, so handoff budgeting can keep the existing context state.
 */
export function canReuseAntigravityContextUsage(
  previous: ModelSelection,
  next: ModelSelection,
): boolean {
  const withoutEffort = (selection: ModelSelection): ModelSelection => {
    const options = selection.options?.filter(
      (option) => option.id !== ANTIGRAVITY_EFFORT_OPTION_ID,
    );
    return {
      instanceId: selection.instanceId,
      model: selection.model,
      ...(options && options.length > 0 ? { options } : {}),
    };
  };
  return modelSelectionsEqual(withoutEffort(previous), withoutEffort(next));
}

const AntigravityProviderCapabilitiesV2 = {
  ...AcpProviderCapabilitiesV2,
  sessions: {
    ...AcpProviderCapabilitiesV2.sessions,
    supportsModelSwitchInSession: true,
    supportsRuntimeModeSwitchInSession: true,
  },
  tools: {
    ...AcpProviderCapabilitiesV2.tools,
    supportsMcpTools: true,
  },
  subagents: {
    ...AcpProviderCapabilitiesV2.subagents,
    supportsSubagents: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;

export interface AntigravityAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly crypto: Crypto.Crypto;
  readonly selfInvocation: SelfInvocation;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly idAllocator: IdAllocatorV2["Service"];
  readonly serverConfig: ServerConfig["Service"];
  /** Instance profile directory holding `antigravity-acp/conversations/<id>.db`. */
  readonly profileDirectory?: string;
  /** Spawns the official agent with the instance's Google profile. */
  readonly makeRuntime: (
    input: Omit<AntigravityAcpRuntimeInput, "spawn" | "childProcessSpawner">,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError | ProviderSetupError,
    Scope.Scope
  >;
  /** Serialises process ownership against sign-in and sign-out. */
  readonly withProcess: AntigravityAuth["withProcess"];
  /** Model to select for the provider default alias, from the manifest. */
  readonly defaultModel: Effect.Effect<string | undefined>;
  readonly onSessionStarted?: (
    started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    cwd: string,
  ) => Effect.Effect<void>;
  readonly onSessionEvent?: AcpAdapterV2Flavor["onSessionEvent"];
  readonly nativeLogging?: Parameters<typeof makeAcpAdapterV2>[0]["nativeLogging"];
  readonly continuationRequests?: Parameters<typeof makeAcpAdapterV2>[0]["continuationRequests"];
  readonly shellGuardConfig?: Omit<ShellGuardConfig, "workspaceCwd">;
}

/**
 * ACP 1.1.1 exposes subagent invocations as ordinary `start_subagent` tools
 * without child session ids. Project them as subagent items keyed by the tool
 * call so the timeline shows them as delegated work.
 */
const ANTIGRAVITY_GENERIC_SUBAGENT_TITLES = new Set([
  "Running start_subagent",
  "Run start_subagent?",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readRecordString = (
  record: Record<string, unknown> | undefined,
  keys: ReadonlyArray<string>,
): string | undefined => {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
};

const readAntigravitySubagentInput = (
  data: Record<string, unknown>,
): Record<string, unknown> | undefined => {
  for (const candidate of [data.rawInput, data.input, data.arguments]) {
    if (isRecord(candidate)) return candidate;
  }
  return undefined;
};

const readAntigravitySubagentEntries = (
  input: Record<string, unknown> | undefined,
): ReadonlyArray<Record<string, unknown>> => {
  if (!input) return [];
  for (const key of ["Subagents", "subagents"]) {
    const candidate = input[key];
    if (Array.isArray(candidate)) {
      return candidate.filter(isRecord);
    }
  }
  return [];
};

const readAntigravitySubagentResult = (
  toolCall: Parameters<NonNullable<AcpAdapterV2Flavor["extractSubagentUpdate"]>>[0],
): string | undefined => {
  const direct = antigravitySubagentOutput(toolCall);
  if (direct !== undefined) return direct;
  const rawOutput = toolCall.data.rawOutput;
  if (isRecord(rawOutput)) {
    const structured = readRecordString(rawOutput, [
      "summary",
      "result",
      "output",
      "message",
      "text",
      "combinedOutput",
      "combined_output",
      "error",
    ]);
    if (structured !== undefined) return structured;
  }
  const content = toolCall.data.content;
  if (Array.isArray(content)) {
    const parts: Array<string> = [];
    for (const block of content) {
      if (!isRecord(block)) continue;
      if (typeof block.text === "string" && block.text.trim().length > 0) {
        parts.push(block.text.trim());
        continue;
      }
      if (isRecord(block.content) && typeof block.content.text === "string") {
        const trimmed = block.content.text.trim();
        if (trimmed.length > 0) parts.push(trimmed);
      }
    }
    if (parts.length > 0) return parts.join("\n");
  }
  return undefined;
};

const readNonGenericSubagentText = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  if (!trimmed || ANTIGRAVITY_GENERIC_SUBAGENT_TITLES.has(trimmed)) return undefined;
  return trimmed;
};

const extractAntigravitySubagentUpdate: NonNullable<AcpAdapterV2Flavor["extractSubagentUpdate"]> = (
  toolCall,
) => {
  if (classifyAntigravitySubagentToolCall(toolCall) !== "subagent") {
    return undefined;
  }
  const input = readAntigravitySubagentInput(toolCall.data);
  const subagents = readAntigravitySubagentEntries(input);
  const titleKeys = [
    "Role",
    "role",
    "Title",
    "title",
    "TaskName",
    "taskName",
    "task_name",
    "Description",
    "description",
    "Name",
    "name",
    "TypeName",
    "typeName",
    "type_name",
    "toolSummary",
    "toolAction",
  ] as const;
  const promptKeys = [
    "Prompt",
    "prompt",
    "Task",
    "task",
    "Instructions",
    "instructions",
    "Message",
    "message",
    "Description",
    "description",
    "Query",
    "query",
  ] as const;

  const entryTitles = subagents
    .map((entry) => readRecordString(entry, titleKeys))
    .filter((entry): entry is string => entry !== undefined);
  const derivedTitle =
    entryTitles.length > 1
      ? `${entryTitles[0]} (+${entryTitles.length - 1} more)`
      : (entryTitles[0] ??
        readRecordString(input, titleKeys) ??
        readNonGenericSubagentText(toolCall.title));
  const title = derivedTitle ?? "Antigravity subagent";

  const derivedPrompt =
    readRecordString(subagents[0], promptKeys) ??
    readRecordString(input, promptKeys) ??
    readNonGenericSubagentText(toolCall.detail);
  const output = readAntigravitySubagentResult(toolCall);
  const prompt = derivedPrompt ?? derivedTitle ?? output ?? "Antigravity subagent";

  const rawModel =
    readRecordString(subagents[0], ["Model", "model"]) ??
    readRecordString(input, ["Model", "model"]);
  const model = rawModel && rawModel.toLowerCase() !== "inherit" ? rawModel : null;

  const status =
    toolCall.status === "failed"
      ? "failed"
      : toolCall.status === "completed"
        ? "completed"
        : toolCall.status === "pending"
          ? "pending"
          : "running";

  return {
    nativeTaskId: toolCall.toolCallId,
    prompt,
    title,
    model,
    status,
    childSessionId: null,
    result: status === "completed" || status === "failed" ? (output ?? null) : null,
  };
};

/**
 * Errors after which Antigravity's native conversation never runs another turn. The doneCh one
 * follows "no checkpoint found, truncating conversation" near the token limit and repeats on
 * every later prompt in that session (thread 8a743156, 2026-11-26).
 */
const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);
const ANTIGRAVITY_AGENT_ERROR_PREFIX = "Agent execution error:";
const ANTIGRAVITY_CONNECTION_LOST_PREFIX =
  "Agent connection was lost and could not be re-established:";
// Only errors seen to break every later turn in the same session. Anchored to the exact
// standalone error line so ordinary assistant prose discussing the error is never misclassified.
// A context overflow is left to compaction recovery, which keeps the native session.
const ANTIGRAVITY_DEAD_SESSION_REPLY =
  /^Agent execution error:\s*could not find doneCh for checkpoint\.?$/i;
// When agy_acp_server loses its upstream agent websocket and cannot rebuild the agent,
// it emits this standalone line as assistant text and leaves the ACP process poisoned
// so every later prompt fails immediately with AcpRequestError.
const ANTIGRAVITY_CONNECTION_LOST_REPLY =
  /^Agent connection was lost and could not be re-established:\s*\S[^\r\n]*$/i;
// When the checkpoint session breaks while a tool call is in flight, Antigravity can fail
// the tool with this error and end the prompt with no assistant reply at all.
const ANTIGRAVITY_DEAD_SESSION_TOOL_OUTPUT =
  /^Agent execution terminated due to error\.\s*\("agent executor error:\s*could not find doneCh for checkpoint"\)\.?$/i;

/**
 * Antigravity reports a broken native session as assistant text
 * (`Agent execution error: ...`) and ends the prompt normally. Reporting it as a lost
 * native session lets the run continue in a new session from a summary of the thread.
 */
export function antigravitySessionFailureFromAgentText(
  text: string,
): OrchestrationV2ProviderFailure | undefined {
  const trimmed = text.trim();
  if (ANTIGRAVITY_DEAD_SESSION_REPLY.test(trimmed)) {
    return makeProviderFailure({
      message: `Antigravity could not continue its saved conversation (${trimmed}).`,
      code: NATIVE_SESSION_MISSING_CODE,
      class: "provider_error",
    });
  }
  if (ANTIGRAVITY_CONNECTION_LOST_REPLY.test(trimmed)) {
    return makeProviderFailure({
      message: `Antigravity lost its agent connection (${trimmed}).`,
      code: NATIVE_SESSION_MISSING_CODE,
      class: "provider_error",
    });
  }
  return undefined;
}

/**
 * Recognizes the failed-tool-call variant of Antigravity's broken checkpoint session
 * where the agent executor aborts an in-flight tool and completes the prompt without
 * emitting an assistant message.
 */
export function antigravitySessionFailureFromToolOutput(
  output: string,
): OrchestrationV2ProviderFailure | undefined {
  const trimmed = output.trim();
  if (!ANTIGRAVITY_DEAD_SESSION_TOOL_OUTPUT.test(trimmed)) {
    return undefined;
  }
  return makeProviderFailure({
    message: `Antigravity could not continue its saved conversation (${trimmed}).`,
    code: NATIVE_SESSION_MISSING_CODE,
    class: "provider_error",
  });
}

export const antigravitySessionFailureReply: NonNullable<
  AcpAdapterV2Flavor["sessionFailureReply"]
> = {
  prefixes: [ANTIGRAVITY_AGENT_ERROR_PREFIX, ANTIGRAVITY_CONNECTION_LOST_PREFIX],
  classify: antigravitySessionFailureFromAgentText,
  classifyFailedToolOutput: antigravitySessionFailureFromToolOutput,
};

export function makeAntigravityAcpAdapterFlavor(
  options: AntigravityAdapterV2Options,
): AcpAdapterV2Flavor {
  // The attachments dir grant lets the agent read pasted files at the paths
  // the turn text references. It is a leaf directory of uploads. A session
  // without a workspace gets no workspace root rather than the server's cwd.
  const antigravityClientFileRoots = (cwd: string | null) =>
    cwd === null
      ? [options.serverConfig.attachmentsDir]
      : [cwd, options.serverConfig.attachmentsDir];
  const makeRuntime = (input: AcpAdapterV2RuntimeInput) =>
    Effect.gen(function* () {
      // AcpAdapterV2 owns the runtime scope; sign-in and sign-out stop the
      // process by closing it, and the adapter respawns on the next turn.
      const scope = yield* Effect.scope;
      const runtime = yield* options.withProcess(
        Scope.close(scope, Exit.void),
        options.makeRuntime({
          ...input,
          clientFileSystem: true,
          additionalDirectories: [options.serverConfig.attachmentsDir],
        }),
      );
      return {
        ...runtime,
        start: () =>
          runtime
            .start()
            .pipe(
              Effect.tap(
                (started) => options.onSessionStarted?.(started, input.cwd) ?? Effect.void,
              ),
            ),
      };
    }).pipe(
      Effect.provideService(Crypto.Crypto, options.crypto),
      Effect.mapError((cause): EffectAcpErrors.AcpError =>
        cause._tag === "ProviderSetupError"
          ? new EffectAcpErrors.AcpTransportError({ detail: cause.detail, cause })
          : cause,
      ),
    );

  return {
    driver: ANTIGRAVITY_PROVIDER,
    runtimeHarness: "Antigravity",
    capabilities: AntigravityProviderCapabilitiesV2,
    makeRuntime,
    // Loading history replays every tool call; resume restores the session
    // without the replay and is what the official client does.
    preferResumeSession: true,
    ...(options.profileDirectory === undefined
      ? {}
      : {
          inspectSavedSessionBeforeResume: (sessionId: string) =>
            findAntigravityOrphanedBackgroundCommandStep({
              profileDirectory: options.profileDirectory!,
              sessionId,
            }).pipe(
              Effect.provideService(FileSystem.FileSystem, options.fileSystem),
              Effect.provideService(Path.Path, options.path),
              Effect.map((orphaned) =>
                orphaned === undefined
                  ? undefined
                  : `Antigravity conversation ${sessionId} contains an orphaned running background command step (idx ${orphaned.stepIndex}) that blocks idle completion on resume.`,
              ),
            ),
        }),
    subagentsIdleOnTurnCompletion: true,
    ...(options.onSessionEvent === undefined ? {} : { onSessionEvent: options.onSessionEvent }),
    handledOptionIds: [ANTIGRAVITY_EFFORT_OPTION_ID],
    applyModelSelection: ({ runtime, modelSelection }) =>
      Effect.gen(function* () {
        const defaultModel = yield* options.defaultModel;
        return yield* applyAntigravityAcpModelSelection({
          runtime,
          model:
            modelSelection.model === ANTIGRAVITY_DEFAULT_MODEL ? undefined : modelSelection.model,
          options: modelSelection.options,
          defaultModel,
          mapError: (cause) => cause,
        });
      }),
    sessionModeForPolicy: (policy) => antigravityPermissionMode(policy.runtimeMode),
    permissionDisposition: (policy, request) => {
      const guardConfig: ShellGuardConfig = {
        ...options.shellGuardConfig,
        workspaceCwd: policy.cwd,
      };
      const commandTarget = extractAntigravityPermissionCommand(request);
      if (commandTarget !== undefined) {
        const verdict = ShellGuardService.evaluateShellCommand(commandTarget, guardConfig);
        if (verdict.decision === "deny") {
          return {
            disposition: "deny",
            rule: verdict.rule,
            reason: verdict.reason,
          };
        }
      }
      for (const filePath of extractAntigravityPermissionWritePaths(request)) {
        const verdict = ShellGuardService.evaluateFileWrite(filePath, guardConfig);
        if (verdict.decision === "deny") {
          return {
            disposition: "deny",
            rule: verdict.rule,
            reason: verdict.reason,
          };
        }
      }
      return acpPermissionDisposition(policy, request);
    },
    clientFileSystem: {
      readTextFile: (request, cwd) =>
        readAntigravityClientTextFile({
          fileSystem: options.fileSystem,
          path: options.path,
          allowedRoots: antigravityClientFileRoots(cwd),
          request,
        }),
      writeTextFile: (request, cwd) =>
        Effect.gen(function* () {
          const verdict = ShellGuardService.evaluateFileWrite(request.path, {
            ...options.shellGuardConfig,
            workspaceCwd: cwd,
          });
          if (verdict.decision === "deny") {
            yield* Effect.logWarning("Antigravity client file write denied by shell guard", {
              path: request.path,
              rule: verdict.rule,
              reason: verdict.reason,
            });
            return yield* Effect.fail(
              EffectAcpErrors.AcpRequestError.invalidParams(verdict.reason),
            );
          }
          return yield* writeAntigravityClientTextFile({
            fileSystem: options.fileSystem,
            path: options.path,
            allowedRoots: antigravityClientFileRoots(cwd),
            request,
          });
        }),
    },
    approvalOptions: antigravityApprovalOptions,
    extractPermissionQuestion: (request) => {
      const question = extractAntigravityUserInputQuestion(request);
      if (question === undefined) return undefined;
      return {
        question: {
          id: question.id,
          header: question.header,
          question: question.question,
          options: question.options.map((option) => ({
            label: option.label,
            description: option.description,
          })),
          multiSelect: false,
        },
        respond: (answers) => makeAntigravityUserInputResponse(request, answers),
      };
    },
    normalizeToolCall: normalizeAntigravityToolCall,
    extractSubagentUpdate: extractAntigravitySubagentUpdate,
    supportsImagePrompts: true,
    supportsCompaction: true,
    getModelContextWindow: (modelSelection) => antigravityContextWindow(modelSelection),
    canReuseContextUsage: canReuseAntigravityContextUsage,
    promptFailure: (cause) =>
      makeProviderFailure({
        cause,
        ...(isAcpRequestError(cause)
          ? {
              message: cause.errorMessage,
              code: String(cause.code),
            }
          : {}),
        class: "provider_error",
      }),
    sessionFailureReply: antigravitySessionFailureReply,
  };
}

export function makeAntigravityAdapterV2(options: AntigravityAdapterV2Options) {
  return makeAcpAdapterV2({
    instanceId: options.instanceId,
    flavor: makeAntigravityAcpAdapterFlavor(options),
    crypto: options.crypto,
    fileSystem: options.fileSystem,
    idAllocator: options.idAllocator,
    serverConfig: options.serverConfig,
    selfInvocation: options.selfInvocation,
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.continuationRequests === undefined
      ? {}
      : { continuationRequests: options.continuationRequests }),
  });
}
