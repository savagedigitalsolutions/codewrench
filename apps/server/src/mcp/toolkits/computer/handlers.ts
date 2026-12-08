import { ComputerError, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as AgentSecrets from "../../../agents/AgentSecrets.ts";
import {
  actionDetail,
  actionOutcome,
  ComputerActionLog,
} from "../../../computers/ComputerActionLog.ts";
import { makeCdpClient } from "../../../computers/ComputerCdp.ts";
import { ComputerService } from "../../../computers/ComputerService.ts";
import { CDP_UPGRADE } from "../../../computers/ComputerSocketProxy.ts";
import { vaultFill } from "../../../computers/vaultFill.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as AgentSecretsMcpService from "../../AgentSecretsMcpService.ts";
import * as McpGuardrails from "../../McpGuardrails.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { ComputerTool, ComputerToolkit } from "./tools.ts";
import { Toolkit } from "effect/unstable/ai";

const SIGN_IN_WAIT_MESSAGE =
  "The owner is signing in for you (your sign_in_needed card is open). Wait until the card closes (by itself once the page is past sign-in, or when they press Done), then look in the browser the card named in ownerSees: with the preview_* tools if that is the shared browser (its sign-in never shows on this computer), with a screenshot if it is this computer.";

const refuse = (message: string) => new ComputerError({ reason: "invalid_request", message });

/** The calling agent: computers belong to agents, and the agent comes from the thread, never input. */
const callingAgent = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (!scope.capabilities.has("computer")) {
    return yield* new ComputerError({
      reason: "disabled",
      message: McpInvocationContext.capabilityDeniedMessage(
        scope,
        "computer",
        "This conversation cannot use an agent computer. Agent computers may be switched off.",
      ),
    });
  }
  const secrets = yield* AgentSecrets.AgentSecrets;
  const agent = yield* secrets
    .agentForThread(scope.threadId)
    .pipe(Effect.mapError(() => refuse("Only an agent's own conversation has a computer.")));
  if (agent.archived) return yield* refuse("This agent is archived.");
  return { scope, agentId: agent.agentId };
});

const logged = <A>(
  input: {
    readonly agentId: string;
    readonly threadId: ThreadId;
    readonly action: string;
    readonly detail: Record<string, unknown>;
  },
  effect: Effect.Effect<A, ComputerError>,
) =>
  Effect.gen(function* () {
    const log = yield* ComputerActionLog;
    return yield* effect.pipe(
      Effect.tap(() =>
        log.record({
          agentId: input.agentId,
          threadId: input.threadId,
          action: input.action,
          detail: input.detail,
          outcome: "done",
        }),
      ),
      Effect.tapError((error) =>
        log.record({
          agentId: input.agentId,
          threadId: input.threadId,
          action: input.action,
          detail: input.detail,
          outcome: `error:${error.reason}`,
        }),
      ),
    );
  });

/** The calling thread's folder, and a path in it with symlinks resolved and kept inside. */
const threadFile = (threadId: ThreadId, relative: string) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const caller = yield* threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError(() => refuse("The calling conversation could not be read.")));
    if (caller === null) return yield* refuse("The calling conversation was not found.");
    const project = yield* (yield* ProjectService.ProjectService)
      .getById(caller.projectId)
      .pipe(Effect.mapError(() => refuse("The conversation's project could not be read.")));
    if (Option.isNone(project)) return yield* refuse("The conversation's project was not found.");
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem
      .realPath(caller.worktreePath ?? project.value.workspaceRoot)
      .pipe(Effect.mapError(() => refuse("The conversation's folder is not available.")));
    const target = path.resolve(root, relative);
    const parent = yield* fileSystem
      .realPath(path.dirname(target))
      .pipe(Effect.mapError(() => refuse(`The folder for ${relative} does not exist.`)));
    const inside = (candidate: string) =>
      candidate === root || candidate.startsWith(`${root}${path.sep}`);
    if (!inside(parent))
      return yield* refuse("The path must stay inside this conversation's folder.");
    const full = path.join(parent, path.basename(target));
    const existing = yield* fileSystem.realPath(full).pipe(Effect.option);
    if (Option.isSome(existing) && !inside(existing.value)) {
      return yield* refuse("The path must stay inside this conversation's folder.");
    }
    return full;
  });

const MAX_FILE_BYTES = 100 * 1024 * 1024;

export const ComputerToolkitHandlersLive = ComputerToolkit.toLayer({
  computer_status: () =>
    Effect.gen(function* () {
      const { agentId } = yield* callingAgent;
      return yield* (yield* ComputerService).status(agentId);
    }),
  computer_start: () =>
    Effect.gen(function* () {
      const { agentId, scope } = yield* callingAgent;
      const computers = yield* ComputerService;
      return yield* logged(
        { agentId, threadId: scope.threadId, action: "start", detail: {} },
        computers.start(agentId),
      );
    }),
  computer_stop: () =>
    Effect.gen(function* () {
      const { agentId, scope } = yield* callingAgent;
      const computers = yield* ComputerService;
      return yield* logged(
        { agentId, threadId: scope.threadId, action: "stop", detail: {} },
        computers.stop(agentId),
      );
    }),
  computer_file_put: (input) =>
    Effect.gen(function* () {
      const { agentId, scope } = yield* callingAgent;
      const computers = yield* ComputerService;
      const fileSystem = yield* FileSystem.FileSystem;
      const source = yield* threadFile(scope.threadId, input.from);
      const info = yield* fileSystem
        .stat(source)
        .pipe(Effect.mapError(() => refuse(`No file at ${input.from}.`)));
      if (info.type !== "File") return yield* refuse(`${input.from} is not a file.`);
      if (Number(info.size) > MAX_FILE_BYTES) return yield* refuse("Files go over at most 100 MB.");
      const bytes = yield* fileSystem
        .readFile(source)
        .pipe(Effect.mapError(() => refuse(`Could not read ${input.from}.`)));
      return yield* logged(
        {
          agentId,
          threadId: scope.threadId,
          action: "file_put",
          detail: { from: input.from, to: input.to, bytes: bytes.length },
        },
        computers
          .putFile(agentId, input.to, bytes)
          .pipe(Effect.as({ to: input.to, bytes: bytes.length })),
      );
    }),
  computer_file_get: (input) =>
    Effect.gen(function* () {
      const { agentId, scope } = yield* callingAgent;
      const computers = yield* ComputerService;
      const fileSystem = yield* FileSystem.FileSystem;
      const target = yield* threadFile(scope.threadId, input.to);
      return yield* logged(
        {
          agentId,
          threadId: scope.threadId,
          action: "file_get",
          detail: { from: input.from, to: input.to },
        },
        Effect.gen(function* () {
          const bytes = yield* computers.getFile(agentId, input.from);
          yield* fileSystem
            .writeFile(target, bytes)
            .pipe(Effect.mapError(() => refuse(`Could not write ${input.to}.`)));
          return { to: input.to, bytes: bytes.length };
        }),
      );
    }),
  vault_fill: (input) =>
    Effect.gen(function* () {
      const { agentId, scope } = yield* callingAgent;
      McpGuardrails.recordVaultToolUse(scope, "vault_fill");
      const computers = yield* ComputerService;
      if (computers.humanInControl(agentId)) {
        return yield* refuse(
          "The owner has control of your computer. Wait until they hand it back.",
        );
      }
      const signingIn = yield* (yield* AgentSecrets.AgentSecrets)
        .signInPending(scope.threadId)
        .pipe(Effect.orElseSucceed(() => true));
      if (signingIn) return yield* refuse(SIGN_IN_WAIT_MESSAGE);
      const secrets = yield* AgentSecretsMcpService.AgentSecretsMcpService;
      // Grant checks first, without reading the value or logging a use.
      const allowedOrigins = yield* secrets
        .typingOrigins(scope, input.secretName)
        .pipe(Effect.mapError((error) => refuse(error.message)));
      yield* computers.socketFor(agentId);
      return yield* logged(
        {
          agentId,
          threadId: scope.threadId,
          action: "vault_fill",
          detail: { selector: input.selector, secretName: input.secretName },
        },
        Effect.scoped(
          Effect.gen(function* () {
            const socket = yield* computers.openStream(agentId, CDP_UPGRADE);
            const cdp = yield* makeCdpClient(socket);
            return yield* vaultFill({
              cdp,
              selector: input.selector,
              tabId: input.tabId,
              allowedOrigins,
              readValue: secrets.typingValue(scope, input.secretName).pipe(
                Effect.map(({ value }) => value),
                Effect.mapError((error) => refuse(error.message)),
              ),
            });
          }),
        ),
      );
    }),
});

/** `computer` returns screenshots, so it is registered by hand (see McpHttpServer). */
export const ComputerActionToolkit = Toolkit.make(ComputerTool);

export const ComputerActionToolkitHandlersLive = ComputerActionToolkit.toLayer({
  computer: (input) =>
    Effect.gen(function* () {
      const { agentId, scope } = yield* callingAgent;
      const computers = yield* ComputerService;
      const log = yield* ComputerActionLog;
      // While the owner is signing in for this conversation, the agent's hands stay off the
      // screen. Fail closed: if the cards cannot be read, wait too.
      const signingIn = yield* (yield* AgentSecrets.AgentSecrets)
        .signInPending(scope.threadId)
        .pipe(Effect.orElseSucceed(() => true));
      const sendGuardDecision = signingIn
        ? ({ allowed: true } as const)
        : McpGuardrails.guardComputerSend({
            action: input.action,
            frontmostApp: McpGuardrails.getLastComputerFrontmostApp(scope),
            policy: McpGuardrails.loadPreviewSendGuardPolicy(),
          });
      const result = signingIn
        ? ({ _tag: "refused", reason: "human_in_control", message: SIGN_IN_WAIT_MESSAGE } as const)
        : !sendGuardDecision.allowed
          ? ({
              _tag: "refused",
              reason: "blocked_app",
              message: sendGuardDecision.message,
            } as const)
          : yield* computers.act(agentId, input.action);
      if (result._tag === "done") {
        McpGuardrails.recordComputerFrontmostApp(scope, result.frontmostApp);
      }
      yield* log.record({
        agentId,
        threadId: scope.threadId,
        action: input.action._tag,
        detail: actionDetail(input.action),
        outcome: actionOutcome(result),
        frontmostApp: result._tag === "done" ? result.frontmostApp : undefined,
        screenshotBase64: result._tag === "done" ? result.screenshot?.dataBase64 : undefined,
      });
      return result;
    }),
});
