/**
 * ClaudeAuth — in-app sign-in for the Claude Code CLI.
 *
 * CodeWrench does not hold Claude credentials itself: the CLI owns one login
 * per config directory, and every Claude instance reads the one its
 * `CLAUDE_CONFIG_DIR` points at. That is why a second Claude instance used to
 * report "Authenticated" without asking for anything, and why signing in used
 * to mean leaving the app for a terminal.
 *
 * This adapter runs `claude auth login` in a PTY (the CLI refuses to prompt
 * without a TTY), surfaces the authorization link it prints, and hands the
 * pasted authorization code back to the same process. The terminal output is
 * never published, so the code only ever travels from the user's clipboard to
 * the CLI.
 *
 * @module provider/Drivers/ClaudeAuth
 */
import {
  ProviderSetupError,
  type ProviderAuthMethod,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

import * as PtyAdapter from "../../terminal/PtyAdapter.ts";
import * as ProviderAuthFlow from "../ProviderAuthFlow.ts";
import { spawnAndCollect } from "../providerSnapshot.ts";
import type { ProviderAuthController } from "../Services/ProviderAuthService.ts";

/** Long enough to open the page, approve, and copy the code back. */
const AUTH_TIMEOUT_MS = 600_000;
const LOGOUT_TIMEOUT_MS = 60_000;
const TRANSCRIPT_LIMIT = 16_384;

const METHODS: ReadonlyArray<ProviderAuthMethod> = [
  {
    id: "subscription",
    name: "Claude subscription",
    description: "Signs in to claude.ai and stores the login in this config directory.",
    type: "terminal",
  },
];

/**
 * Terminal output carries OSC-8 hyperlink wrappers around the URL, so the
 * escape sequences are removed before the link is read back out of the text.
 */
const stripTerminalEscapes = (value: string): string =>
  value
    // eslint-disable-next-line no-control-regex -- OSC-8 hyperlink framing.
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    // eslint-disable-next-line no-control-regex -- CSI colour and cursor codes.
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\r/g, "");

const AUTH_URL_PATTERN = /https:\/\/claude\.(?:com|ai)\/[^\s"'<>\\]+/;

/**
 * The sign-in link the CLI prints before it waits for the code. Line breaks are
 * kept: the prompt that follows the link starts immediately after the newline,
 * and joining the lines would glue it onto the URL.
 */
export function findClaudeAuthUrl(output: string): string | null {
  const match = AUTH_URL_PATTERN.exec(stripTerminalEscapes(output));
  return match?.[0] ?? null;
}

export interface ClaudeAuthOptions {
  readonly instanceId: ProviderInstanceId;
  readonly binaryPath: string;
  readonly configDir: string;
  /** The instance's Claude environment, from `makeClaudeEnvironment`. */
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  /**
   * Re-probe the instance after a login or logout. Failing here is what turns
   * "the CLI said it worked" into "CodeWrench can actually use this login".
   */
  readonly onChanged: (signedIn: boolean) => Effect.Effect<void, ProviderSetupError>;
}

export interface ClaudeAuth {
  readonly controller: ProviderAuthController;
}

export const makeClaudeAuth = Effect.fn("makeClaudeAuth")(function* (options: ClaudeAuthOptions) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const isSetupError = Schema.is(ProviderSetupError);
  const failure = (operation: string, detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId: options.instanceId,
      operation,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  // The same environment chat and probes use (`makeClaudeEnvironment`): the default account
  // leaves CLAUDE_CONFIG_DIR unset, so its login lands where the CLI reads it without one.
  const claudeEnvironment: NodeJS.ProcessEnv = options.env;
  const claudeCommand = options.binaryPath.trim() || "claude";

  const authenticate = (_methodId: string, context: ProviderAuthFlow.ProviderAuthFlowContext) =>
    Effect.scoped(
      Effect.gen(function* () {
        const pty = yield* Effect.serviceOption(PtyAdapter.PtyAdapter);
        if (Option.isNone(pty)) {
          return yield* failure(
            "start",
            "Interactive sign-in is not available on this environment. Run `claude auth login` in a terminal on the machine running CodeWrench instead.",
          );
        }

        const platform = yield* HostProcessPlatform;
        const resolved = yield* resolveSpawnCommand(claudeCommand, ["auth", "login"], {
          env: claudeEnvironment,
        });
        // node-pty needs the shell itself for the Windows .cmd/.bat shims the
        // npm package installs; a native claude.exe is spawned directly.
        const throughShell = resolved.shell && platform === "win32";
        const process = yield* pty.value
          .spawn({
            shell: throughShell ? "cmd.exe" : resolved.command,
            args: throughShell ? ["/c", resolved.command, ...resolved.args] : [...resolved.args],
            cwd: options.cwd,
            cols: 100,
            rows: 30,
            env: claudeEnvironment,
          })
          .pipe(
            Effect.mapError((cause) =>
              failure("start", "Could not start the Claude sign-in command.", cause),
            ),
          );

        const authUrl = yield* Deferred.make<string>();
        const exited = yield* Deferred.make<number>();
        const consent = yield* Deferred.make<boolean>();
        const submitted = yield* Deferred.make<void>();

        let transcript = "";
        const detachData = process.onData((data) => {
          transcript = (transcript + stripTerminalEscapes(data)).slice(-TRANSCRIPT_LIMIT);
          if (Deferred.isDoneUnsafe(authUrl)) return;
          const url = findClaudeAuthUrl(transcript);
          if (url !== null) Deferred.doneUnsafe(authUrl, Effect.succeed(url));
        });
        const detachExit = process.onExit(({ exitCode }) => {
          Deferred.doneUnsafe(exited, Effect.succeed(exitCode));
        });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            detachData();
            detachExit();
            try {
              process.kill();
            } catch {
              /* The login command may already have exited. */
            }
          }),
        );

        // Already signed in: the CLI exits without printing a link.
        const url = yield* Effect.race(
          Deferred.await(authUrl),
          Deferred.await(exited).pipe(Effect.as(null)),
        );
        if (url === null) {
          const exitCode = yield* Deferred.await(exited);
          if (exitCode !== 0) {
            return yield* failure("start", "The Claude sign-in command did not start. Try again.");
          }
          yield* context.verifying;
          yield* options.onChanged(true);
          return;
        }

        // Consent is what turns the URL into an "Open browser" action, and it
        // is also when the code field appears, so the page is already open.
        yield* context.setInteraction(
          {
            type: "browser",
            id: "authorize",
            url,
            requiresConsent: true,
            acceptsCallback: false,
          },
          (response) =>
            response.type === "browser"
              ? Deferred.succeed(consent, response.action === "accept").pipe(Effect.asVoid)
              : Effect.void,
        );
        if (!(yield* Deferred.await(consent))) {
          return yield* failure("start", "Sign-in cancelled.");
        }

        yield* context.setInteraction(
          {
            type: "credentials",
            id: "code",
            fields: [
              {
                name: "code",
                label: "Authorization code from the page after you approve",
                secret: false,
              },
            ],
          },
          (response) =>
            response.type !== "credentials" || Deferred.isDoneUnsafe(submitted)
              ? Effect.void
              : Effect.gen(function* () {
                  const code = (response.values.code ?? "").trim();
                  if (code.length === 0) {
                    return yield* failure(
                      "respond",
                      "Paste the authorization code the browser page shows.",
                    );
                  }
                  yield* Deferred.succeed(submitted, undefined).pipe(Effect.ignore);
                  // The CLI reads one line from the PTY prompt.
                  process.write(`${code}\n`);
                }),
        );

        const exitCode = yield* Deferred.await(exited);
        if (exitCode !== 0) {
          return yield* failure("start", "Claude did not finish signing in. Start again.");
        }
        yield* context.verifying;
        yield* options.onChanged(true);
      }),
    );

  const logout = Effect.gen(function* () {
    const resolved = yield* resolveSpawnCommand(claudeCommand, ["auth", "logout"], {
      env: claudeEnvironment,
    });
    const result = yield* spawnAndCollect(
      claudeCommand,
      ChildProcess.make(resolved.command, resolved.args, {
        env: claudeEnvironment,
        shell: resolved.shell,
      }),
    );
    if (result.code !== 0) {
      return yield* failure("logout", "Claude could not sign out. Try again.");
    }
    yield* options.onChanged(false);
  }).pipe(
    Effect.timeoutOrElse({
      duration: LOGOUT_TIMEOUT_MS,
      orElse: () => Effect.fail(failure("logout", "Claude did not finish signing out in time.")),
    }),
    Effect.mapError((cause) =>
      isSetupError(cause)
        ? cause
        : failure("logout", "Claude could not sign out. Try again.", cause),
    ),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
  );

  const controller = yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    // One login per config directory: two instances pointed at the same
    // folder are the same account and must be stopped together.
    credentialBinding: { owner: "provider", key: `claude:home:${options.configDir}` },
    methods: Effect.succeed(METHODS),
    authenticate,
    logout,
    timeoutMs: AUTH_TIMEOUT_MS,
  });

  return { controller } satisfies ClaudeAuth;
});
