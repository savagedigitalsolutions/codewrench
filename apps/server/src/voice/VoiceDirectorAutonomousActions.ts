import {
  CommandId,
  MessageId,
  ProjectId,
  ThreadId,
  VoiceConversationError,
  type AgentApproval,
  type DirectorBoard,
  type DirectorItemId,
  type RunId,
  type VoiceDirectorReply,
  type VoiceDirectorScreenAction,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import { hardStopFor, hardStopQuestion } from "../director/DirectorPolicy.ts";
import * as DirectorStore from "../director/DirectorStore.ts";
import { isDraftItem } from "../director/draftItems.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import type * as VoiceDirectorLlm from "./VoiceDirectorLlm.ts";
import { NEVER_WORDS, neverByVoice, type VoiceAgent } from "./voiceDirectorChanges.ts";
import { actionsForItem } from "./voiceDirectorStage.ts";
import { voiceDirectorJobModel } from "./voiceDirectorJobModel.ts";

export interface VoiceDirectorAutonomousDeps {
  readonly store: DirectorStore.DirectorStore["Service"];
  readonly agents: AgentWorkspace.AgentWorkspace["Service"];
  readonly settings: ServerSettingsService["Service"];
  readonly crypto: Crypto.Crypto;
  readonly providersOpt: Option.Option<ProviderRegistry.ProviderRegistry["Service"]>;
  readonly projectsOpt: Option.Option<ProjectService.ProjectService["Service"]>;
  readonly managedFoldersOpt: Option.Option<ManagedProjectFolders.ManagedProjectFolders["Service"]>;
  readonly threadLaunchOpt: Option.Option<ThreadLaunch.ThreadLaunchService["Service"]>;
  readonly threadManagementOpt: Option.Option<ThreadManagement.ThreadManagementService["Service"]>;
}

export interface VoiceDirectorAutonomousContext {
  readonly board: DirectorBoard;
  readonly agentsList: ReadonlyArray<VoiceAgent>;
  readonly approvals: ReadonlyArray<AgentApproval>;
  readonly utteranceText: string;
  readonly directorThreadId: string | null;
  readonly speech: string;
  readonly makeReply: (patch: Partial<VoiceDirectorReply>) => VoiceDirectorReply;
  readonly toScreen: (
    utteranceText: string,
    speech: string,
    why: string,
    detail?: string,
    actions?: ReadonlyArray<VoiceDirectorScreenAction>,
  ) => Effect.Effect<VoiceDirectorReply, VoiceConversationError>;
  readonly onDone: (summary: string) => void;
  /**
   * Work began in a thread, so its end can be reported. In an old thread, `sentAtMs` says when and
   * `runId` which run answers it: that one may wait behind another.
   */
  readonly onStarted: (work: {
    readonly kind: "session" | "agent";
    readonly threadId: ThreadId;
    readonly title: string;
    readonly sentAtMs?: number;
    readonly runId?: RunId;
  }) => Effect.Effect<void>;
  readonly onTrackRef: (ref: {
    readonly itemId?: DirectorItemId;
    readonly agentId?: string;
  }) => void;
}

const storageError = () => new VoiceConversationError({ reason: "storage" });

export const executeVoiceDirectorAutonomousAction = (
  deps: VoiceDirectorAutonomousDeps,
  ctx: VoiceDirectorAutonomousContext,
  execution: VoiceDirectorLlm.VoiceDirectorAutonomousAction,
): Effect.Effect<VoiceDirectorReply, VoiceConversationError> =>
  Effect.gen(function* () {
    const appendAuditEvent = (
      kind: string,
      summary: string,
      detail: Record<string, unknown>,
      laneAgentId?: string | null,
      itemId?: DirectorItemId | null,
    ) =>
      deps.store
        .appendEvent({
          kind,
          actor: "voice",
          summary: summary.slice(0, 2000),
          ...(laneAgentId !== undefined ? { laneAgentId } : {}),
          ...(itemId !== undefined ? { itemId } : {}),
          detail,
        })
        .pipe(Effect.ignoreCause);

    const resolveProjectId = (requestedProjectId?: string | null) =>
      Effect.gen(function* () {
        if (Option.isSome(deps.projectsOpt)) {
          const shells = yield* deps.projectsOpt.value
            .listShells()
            .pipe(Effect.orElseSucceed(() => []));
          const needle = requestedProjectId?.trim().toLowerCase();
          if (needle) {
            const matched = shells.find(
              (shell) =>
                shell.id.toLowerCase() === needle || shell.title.trim().toLowerCase() === needle,
            );
            if (matched) return matched.id;
          }
          if (Option.isSome(deps.managedFoldersOpt)) {
            const scratch = yield* deps.managedFoldersOpt.value.ensureScratchProject.pipe(
              Effect.map((res) => res.projectId),
              Effect.orElseSucceed(() => null),
            );
            if (scratch) return scratch;
          }
          if (shells.length > 0) return shells[0]!.id;
        }
        if (Option.isSome(deps.managedFoldersOpt)) {
          const scratch = yield* deps.managedFoldersOpt.value.ensureScratchProject.pipe(
            Effect.map((res) => res.projectId),
            Effect.orElseSucceed(() => null),
          );
          if (scratch) return scratch;
        }
        return null as ProjectId | null;
      });

    const localOnly = () =>
      ctx.toScreen(
        ctx.utteranceText,
        "I couldn't verify a local-only route for that request. I left it on screen for review.",
        "local_only",
      );

    const resolveModel = (hint?: string | null, existingThread = false) =>
      Effect.gen(function* () {
        const settings = yield* deps.settings.getSettings.pipe(Effect.orElseSucceed(() => null));
        if (!settings) return null;
        const providers = Option.isSome(deps.providersOpt)
          ? yield* deps.providersOpt.value.getProviders
          : null;
        return voiceDirectorJobModel(settings, providers, hint, existingThread);
      });

    switch (execution.action) {
      case "launch_session": {
        const title = execution.title.trim().slice(0, 120) || "Director voice session";
        const message = execution.message.trim().slice(0, 8000);
        if (!message) {
          return ctx.makeReply({
            handled: true,
            tool: "launch_session",
            speech: "What would you like me to have that new session work on?",
          });
        }
        const blocked = neverByVoice(`${title} ${message}`);
        if (blocked) {
          return yield* ctx.toScreen(
            ctx.utteranceText,
            `${NEVER_WORDS[blocked]} I don't start automatically by voice. I've put it on your screen.`,
            blocked,
          );
        }
        if (Option.isNone(deps.threadLaunchOpt)) {
          return ctx.makeReply({
            handled: true,
            tool: "launch_session",
            speech:
              "I can't launch a new session from this server configuration right now. Try opening a session from your screen.",
          });
        }
        const modelSelection = yield* resolveModel(execution.modelHint);
        if (!modelSelection) return yield* localOnly();
        const projectId = yield* resolveProjectId(execution.projectId);
        if (!projectId) {
          return ctx.makeReply({
            handled: true,
            tool: "launch_session",
            speech:
              "I couldn't find an active workspace or configured model to launch that session. Check your providers on screen and try again.",
          });
        }
        const uuid = yield* deps.crypto.randomUUIDv4.pipe(Effect.orDie);
        const threadId = ThreadId.make(`voice:${uuid}`);
        const launched = yield* deps.threadLaunchOpt.value
          .launch({
            commandId: CommandId.make(`voice-launch:${uuid}`),
            threadId,
            projectId,
            title,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            initialMessage: {
              messageId: MessageId.make(`voice-msg:${uuid}`),
              text: message,
              attachments: [],
            },
            createdBy: "agent",
            creationSource: "mobile",
          })
          .pipe(
            Effect.map((res) => res.threadId),
            Effect.catchCause((cause) =>
              Effect.logWarning("VoiceDirector launch_session failed", { cause }).pipe(
                Effect.as(null as ThreadId | null),
              ),
            ),
          );
        if (!launched) {
          return ctx.makeReply({
            handled: true,
            tool: "launch_session",
            speech:
              "I ran into an error trying to open that new session. Let's try again or open it on screen.",
          });
        }
        const doneNote = `Launched session "${title}" on ${modelSelection.instanceId}/${modelSelection.model}.`;
        ctx.onDone(doneNote);
        yield* ctx.onStarted({ kind: "session", threadId: launched, title });
        yield* appendAuditEvent("voice.launch_session", doneNote, {
          threadId: launched,
          projectId,
          title,
          modelSelection,
        });
        return ctx.makeReply({
          handled: true,
          tool: "launch_session",
          speech: ctx.speech,
          actions: [
            {
              kind: "open_thread",
              label: `Open ${title}`,
              threadId: launched,
              autoOpen: false,
            },
          ],
        });
      }

      case "create_agent": {
        const name = execution.name.trim().slice(0, 80);
        const description =
          execution.description.trim().slice(0, 300) || `${name} specialist agent`;
        const instructions = execution.instructions.trim().slice(0, 4000) || description;
        const initialTask = execution.initialTask.trim().slice(0, 8000);
        if (!name || !initialTask) {
          return ctx.makeReply({
            handled: true,
            tool: "create_agent",
            speech:
              "Tell me what you'd like to name the new agent and what task it should start on.",
          });
        }
        const blocked = neverByVoice(`${name} ${description} ${instructions} ${initialTask}`);
        if (blocked) {
          return yield* ctx.toScreen(
            ctx.utteranceText,
            `${NEVER_WORDS[blocked]} I don't start automatically by voice. I've put it on your screen.`,
            blocked,
          );
        }
        const uuid = yield* deps.crypto.randomUUIDv4.pipe(Effect.orDie);
        const agentId = `voice:${uuid.slice(0, 12)}`;
        const launchModel = yield* resolveModel(execution.modelHint);
        if (!launchModel) return yield* localOnly();
        const nowIso = DateTime.formatIso(yield* DateTime.now);

        const saved = yield* deps.agents
          .save({
            expectedRevision: 0,
            agent: {
              profile: {
                id: agentId,
                name,
                description,
                instructions,
                color: "#3b82f6",
                pinned: false,
                projectKey: "",
                runtimeMode: "inherit",
                modelSelection: launchModel,
                blockedToolGroups: [],
              },
              revision: 0,
              archive: null,
              memories: [],
              primaryThreadId: null,
              recovery: {
                disposition: "ready",
                summary: "Created by Voice Director for a new assignment.",
                blockers: [],
                verifiedAt: nowIso,
                evidence: [`Created via Voice Director: "${ctx.utteranceText.slice(0, 300)}"`],
              },
              updatedAt: nowIso,
            },
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("VoiceDirector create_agent save failed", { cause }).pipe(
                Effect.as(null),
              ),
            ),
          );
        if (!saved) {
          return ctx.makeReply({
            handled: true,
            tool: "create_agent",
            speech: `I couldn't create the ${name} agent right now. Please try again.`,
          });
        }

        ctx.onTrackRef({ agentId });

        let openedThreadId: ThreadId | null = null;
        if (Option.isSome(deps.threadLaunchOpt)) {
          const projectId = yield* resolveProjectId(execution.projectId);
          if (projectId) {
            const threadId = ThreadId.make(`agent:${agentId}`);
            const launched = yield* deps.threadLaunchOpt.value
              .launch({
                commandId: CommandId.make(`voice-agent-launch:${uuid}`),
                threadId,
                projectId,
                title: name,
                modelSelection: launchModel,
                runtimeMode: "full-access",
                interactionMode: "default",
                workspaceStrategy: { type: "root" },
                initialMessage: {
                  messageId: MessageId.make(`voice-agent-msg:${uuid}`),
                  text: initialTask,
                  attachments: [],
                },
                createdBy: "agent",
                creationSource: "mobile",
              })
              .pipe(
                Effect.map((res) => res.threadId),
                Effect.catchCause((cause) =>
                  Effect.logWarning("VoiceDirector create_agent launch failed", { cause }).pipe(
                    Effect.as(null as ThreadId | null),
                  ),
                ),
              );
            if (launched) {
              openedThreadId = launched;
              yield* deps.agents
                .save({
                  expectedRevision: saved.revision,
                  agent: {
                    ...saved,
                    primaryThreadId: launched,
                    threadIds: [...new Set([...(saved.threadIds ?? []), launched])],
                  },
                })
                .pipe(Effect.ignoreCause);
            }
          }
        }

        const doneNote = openedThreadId
          ? `Created agent "${name}" and started its first task.`
          : `Created agent "${name}", but its first task did not start.`;
        ctx.onDone(doneNote);
        if (openedThreadId)
          yield* ctx.onStarted({ kind: "agent", threadId: openedThreadId, title: name });
        yield* appendAuditEvent(
          "voice.create_agent",
          doneNote,
          {
            agentId,
            name,
            threadId: openedThreadId,
            modelSelection: launchModel,
          },
          agentId,
        );
        return ctx.makeReply({
          handled: true,
          tool: "create_agent",
          // The model wrote its sentence before anything ran, so it says the task was started.
          speech: openedThreadId
            ? ctx.speech
            : `I created the ${name} agent, but its first task didn't start. Ask me to give it that task again.`,
          ...(openedThreadId
            ? {
                actions: [
                  {
                    kind: "open_thread",
                    label: `Open ${name}`,
                    threadId: openedThreadId,
                    autoOpen: false,
                  },
                ],
              }
            : {}),
        });
      }

      case "message_agent": {
        const message = execution.message.trim().slice(0, 8000);
        if (!message) {
          return ctx.makeReply({
            handled: true,
            tool: "message_agent",
            speech: "What would you like me to tell them?",
          });
        }
        const blocked = neverByVoice(message);
        if (blocked) {
          return yield* ctx.toScreen(
            ctx.utteranceText,
            `${NEVER_WORDS[blocked]} I don't send automatically by voice. I've put it on your screen.`,
            blocked,
          );
        }

        // Resolve target agent: explicit agentId/name, or fallback to the full Director agent.
        const requestedId = execution.agentId?.trim() || null;
        const findByRequested = (needle: string) =>
          ctx.agentsList.find(
            (entry) =>
              entry.id === needle || entry.name.trim().toLowerCase() === needle.toLowerCase(),
          );
        const matchedAgentMeta =
          requestedId && requestedId.toLowerCase() !== "director"
            ? findByRequested(requestedId)
            : ((ctx.board.directorAgentId
                ? ctx.agentsList.find((entry) => entry.id === ctx.board.directorAgentId)
                : undefined) ?? findByRequested("director"));

        const targetAgentId = matchedAgentMeta?.id ?? ctx.board.directorAgentId;
        const targetRecordOpt = targetAgentId
          ? yield* deps.agents.read(targetAgentId).pipe(Effect.option)
          : Option.none();
        const targetRecord = Option.isSome(targetRecordOpt) ? targetRecordOpt.value : null;
        const targetName = targetRecord?.profile.name ?? matchedAgentMeta?.name ?? "Director";
        if (targetAgentId) ctx.onTrackRef({ agentId: targetAgentId });

        const existingThreadId =
          targetRecord?.primaryThreadId ??
          (targetAgentId === ctx.board.directorAgentId ? ctx.directorThreadId : null);
        const modelSelection = yield* resolveModel(execution.modelHint, Boolean(existingThreadId));
        if (!modelSelection) return yield* localOnly();
        const uuid = yield* deps.crypto.randomUUIDv4.pipe(Effect.orDie);

        // Agent-authored messages bypass Auto-Pilot and planner overrides. Queue
        // explicitly so a concurrent turn cannot turn this into a paid steer.
        if (existingThreadId) {
          if (Option.isNone(deps.threadManagementOpt)) return yield* localOnly();
          const threadId = ThreadId.make(existingThreadId);
          const shell = yield* deps.threadManagementOpt.value
            .getThreadShell(threadId)
            .pipe(Effect.orElseSucceed(() => null));
          if (
            !shell ||
            shell.providerInstanceId !== modelSelection.instanceId ||
            shell.modelSelection.instanceId !== modelSelection.instanceId ||
            shell.modelSelection.model !== modelSelection.model ||
            shell.activeRunId !== null
          )
            return yield* localOnly();
          const projectId = shell.projectId;
          const sentAtMs = yield* Clock.currentTimeMillis;
          const runId = yield* deps.threadManagementOpt.value
            .sendToThread({
              projectId,
              commandId: CommandId.make(`voice-send:${uuid}`),
              threadId,
              messageId: MessageId.make(`voice-msg:${uuid}`),
              text: message,
              attachments: [],
              modelSelection,
              mode: "queue",
              createdBy: "agent",
              creationSource: "mobile",
            })
            .pipe(
              Effect.map(({ run }) => run.id),
              Effect.catchCause((cause) =>
                Effect.logWarning("VoiceDirector message_agent sendToThread failed", {
                  threadId,
                  cause,
                }).pipe(Effect.as(null)),
              ),
            );
          if (runId !== null) {
            const doneNote = `Sent instruction to ${targetName}.`;
            ctx.onDone(doneNote);
            yield* ctx.onStarted({ kind: "agent", threadId, title: targetName, sentAtMs, runId });
            yield* appendAuditEvent(
              "voice.message_agent",
              doneNote,
              { agentId: targetAgentId, threadId, message: message.slice(0, 500) },
              targetAgentId,
            );
            return ctx.makeReply({
              handled: true,
              tool: "message_agent",
              speech: ctx.speech,
              actions: [
                {
                  kind: "open_thread",
                  label: `Open ${targetName}`,
                  threadId,
                  autoOpen: false,
                },
              ],
            });
          }
        } else if (Option.isSome(deps.threadLaunchOpt)) {
          const projectId = yield* resolveProjectId(null);
          if (projectId) {
            const threadId = targetRecord
              ? ThreadId.make(`agent:${targetRecord.profile.id}`)
              : ThreadId.make(`voice:${uuid}`);
            const launched = yield* deps.threadLaunchOpt.value
              .launch({
                commandId: CommandId.make(`voice-agent-msg-launch:${uuid}`),
                threadId,
                reuseExistingThread: false,
                projectId,
                title: targetName,
                modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                workspaceStrategy: { type: "root" },
                initialMessage: {
                  messageId: MessageId.make(`voice-msg:${uuid}`),
                  text: message,
                  attachments: [],
                },
                createdBy: "agent",
                creationSource: "mobile",
              })
              .pipe(
                Effect.map((res) => res.threadId),
                Effect.catchCause((cause) =>
                  Effect.logWarning("VoiceDirector message_agent launch fallback failed", {
                    cause,
                  }).pipe(Effect.as(null as ThreadId | null)),
                ),
              );
            if (launched) {
              if (targetRecord && !targetRecord.primaryThreadId) {
                yield* deps.agents
                  .save({
                    expectedRevision: targetRecord.revision,
                    agent: {
                      ...targetRecord,
                      primaryThreadId: launched,
                      threadIds: [...new Set([...(targetRecord.threadIds ?? []), launched])],
                    },
                  })
                  .pipe(Effect.ignoreCause);
              }
              const doneNote = `Started ${targetName} on the requested instruction.`;
              ctx.onDone(doneNote);
              yield* ctx.onStarted({ kind: "agent", threadId: launched, title: targetName });
              yield* appendAuditEvent(
                "voice.message_agent",
                doneNote,
                { agentId: targetAgentId, threadId: launched, message: message.slice(0, 500) },
                targetAgentId,
              );
              return ctx.makeReply({
                handled: true,
                tool: "message_agent",
                speech: ctx.speech,
                actions: [
                  {
                    kind: "open_thread",
                    label: `Open ${targetName}`,
                    threadId: launched,
                    autoOpen: false,
                  },
                ],
              });
            }
          }
        }

        return ctx.makeReply({
          handled: true,
          tool: "message_agent",
          speech: `I couldn't reach ${targetName}'s session right now. Try opening the thread on screen.`,
        });
      }

      case "delegate_item": {
        const item = ctx.board.items.find((entry) => entry.id === execution.itemId);
        if (!item) {
          return ctx.makeReply({
            handled: true,
            tool: "delegate_item",
            speech: "I couldn't find that item on the board.",
          });
        }
        if (item.state !== "needs_owner") {
          return ctx.makeReply({
            handled: true,
            tool: "delegate_item",
            speech: `${item.title} is not waiting for an answer right now.`,
          });
        }
        if (
          item.questionKind === "allow" ||
          neverByVoice(`${item.title} ${item.question ?? ""} ${execution.note ?? ""}`)
        ) {
          return yield* ctx.toScreen(
            ctx.utteranceText,
            `${item.title} needs a decision I can't take autonomously by voice. I've put it on your screen.`,
            "hard_stop",
            item.question ?? item.title,
            actionsForItem(item, ctx.approvals),
          );
        }
        // Delegation requeues work through DirectorDispatch, which can change accounts.
        return yield* localOnly();
      }

      case "answer_item": {
        const item = ctx.board.items.find((entry) => entry.id === execution.itemId);
        if (!item) {
          return ctx.makeReply({
            handled: true,
            tool: "answer_item",
            speech: "I couldn't find that item on the board.",
          });
        }
        if (item.state !== "needs_owner") {
          return ctx.makeReply({
            handled: true,
            tool: "answer_item",
            speech: `${item.title} is not waiting for an answer right now.`,
          });
        }
        const note = execution.note.trim().slice(0, 4000);
        const command = {
          _tag: "item.answer" as const,
          itemId: item.id,
          decision: execution.decision,
          ...(note ? { note } : {}),
        };
        const stop = hardStopFor(command, item);
        if (
          stop ||
          item.questionKind === "allow" ||
          (note && isDraftItem(item)) ||
          neverByVoice(`${item.title} ${item.question ?? ""} ${note}`)
        ) {
          return yield* ctx.toScreen(
            ctx.utteranceText,
            `${item.title} needs a decision on screen. I've put it there for you.`,
            "hard_stop",
            stop ? hardStopQuestion(item.title, stop) : (item.question ?? item.title),
            actionsForItem(item, ctx.approvals),
          );
        }
        // Only cancellations and completion acknowledgements close without dispatch.
        if (
          execution.decision !== "cancel" &&
          !(execution.decision === "approve" && item.questionKind === "confirm_done")
        ) {
          return yield* localOnly();
        }
        yield* deps.store.command(command, "voice").pipe(Effect.mapError(storageError));
        ctx.onTrackRef({ itemId: item.id });
        ctx.onDone(`Answered "${item.title}" (${execution.decision}).`);
        const actions = actionsForItem(item, ctx.approvals);
        return ctx.makeReply({
          handled: true,
          tool: "answer_item",
          speech: ctx.speech,
          ...(actions.length > 0 ? { actions: [...actions] } : {}),
        });
      }
    }
  });
