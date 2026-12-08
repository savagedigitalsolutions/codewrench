// @effect-diagnostics nodeBuiltinImport:off - node:http sends the one-shot loopback callback with no proxy, redirect handling, or response logging; node:child_process hands it to a custom launcher over stdin.
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import { ProviderSetupError, type ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

export interface AntigravityPendingCallback {
  readonly redirectUri: string;
  readonly state: string;
}

/** Only the callback advertised by this running ACP process may receive a request. */
export const validateAntigravityCallbackUrl = Effect.fn("validateAntigravityCallbackUrl")(
  function* (
    instanceId: ProviderInstanceId,
    pending: AntigravityPendingCallback,
    callbackUrl: string,
  ) {
    const invalid = (detail: string) =>
      new ProviderSetupError({ instanceId, operation: "complete", detail });
    if (callbackUrl.length > 16_384) {
      return yield* invalid("The sign-in response URL is too long.");
    }
    const callback = yield* Effect.try({
      try: () => new URL(callbackUrl),
      catch: () => invalid("Paste the complete redirect URL from the Google sign-in page."),
    });
    const expected = new URL(pending.redirectUri);
    if (
      callback.protocol !== "http:" ||
      callback.hostname !== "127.0.0.1" ||
      callback.origin !== expected.origin ||
      callback.pathname !== expected.pathname ||
      callback.username !== "" ||
      callback.password !== "" ||
      callback.hash !== ""
    ) {
      return yield* invalid("This redirect URL does not belong to the current sign-in.");
    }
    const states = callback.searchParams.getAll("state");
    if (states.length !== 1 || states[0] !== pending.state) {
      return yield* invalid("This redirect URL does not belong to the current sign-in.");
    }
    const codes = callback.searchParams.getAll("code");
    const errors = callback.searchParams.getAll("error");
    if (
      !(
        (codes.length === 1 && Boolean(codes[0]) && errors.length === 0) ||
        (errors.length === 1 && Boolean(errors[0]) && codes.length === 0)
      )
    ) {
      return yield* invalid("The redirect URL must contain one Google sign-in response.");
    }
    const issuers = callback.searchParams.getAll("iss");
    if (
      issuers.length > 1 ||
      (issuers.length === 1 && issuers[0] !== "https://accounts.google.com")
    ) {
      return yield* invalid("The redirect URL is not a Google sign-in response.");
    }
    return callback;
  },
);

/** Sends one callback, without proxies, redirects, readiness probes, or response logging. */
export const forwardAntigravityCallback = (
  instanceId: ProviderInstanceId,
  callback: URL,
): Effect.Effect<void, ProviderSetupError> =>
  Effect.callback<void, ProviderSetupError>((resume) => {
    const failed = (cause?: unknown) =>
      new ProviderSetupError({
        instanceId,
        operation: "complete",
        detail: "Could not deliver the sign-in response. Start sign-in again.",
        ...(cause === undefined ? {} : { cause }),
      });
    let response: NodeHttp.IncomingMessage | undefined;
    const request = NodeHttp.request(
      {
        protocol: "http:",
        hostname: callback.hostname,
        port: callback.port,
        path: `${callback.pathname}${callback.search}`,
        method: "GET",
        agent: false,
      },
      (incoming) => {
        response = incoming;
        incoming.once("error", () => resume(Effect.fail(failed())));
        incoming.once("end", () => {
          const status = incoming.statusCode ?? 0;
          resume(status >= 200 && status < 300 ? Effect.void : Effect.fail(failed()));
        });
        incoming.resume();
      },
    );
    request.once("error", (error) => resume(Effect.fail(failed(error))));
    request.end();
    return Effect.sync(() => {
      request.destroy();
      response?.destroy();
    });
  }).pipe(
    Effect.timeoutOrElse({
      duration: "10 seconds",
      orElse: () =>
        Effect.fail(
          new ProviderSetupError({
            instanceId,
            operation: "complete",
            detail: "The sign-in response timed out. Start sign-in again.",
          }),
        ),
    }),
  );

/** True when the loopback connection itself was refused (closed port or a local firewall). */
const wasRefused = (error: ProviderSetupError): boolean =>
  typeof error.cause === "object" &&
  error.cause !== null &&
  (error.cause as { readonly code?: unknown }).code === "ECONNREFUSED";

/**
 * Hands the callback to a custom launcher: `<launcher> --t3-deliver-callback`
 * with the URL on stdin, never on the command line, so the sign-in code stays
 * out of the process list. Exit 0 means the launcher delivered it. A launcher
 * that does not know the flag exits non-zero or is killed at the deadline.
 */
const deliverAntigravityCallbackThroughLauncher = (
  instanceId: ProviderInstanceId,
  launcherPath: string,
  callback: URL,
): Effect.Effect<void, ProviderSetupError> =>
  Effect.callback<void, ProviderSetupError>((resume) => {
    const failed = (cause?: unknown) =>
      new ProviderSetupError({
        instanceId,
        operation: "complete",
        detail: "Could not deliver the sign-in response. Start sign-in again.",
        ...(cause === undefined ? {} : { cause }),
      });
    let settled = false;
    const settle = (effect: Effect.Effect<void, ProviderSetupError>) => {
      if (settled) return;
      settled = true;
      resume(effect);
    };
    const child = NodeChildProcess.spawn(launcherPath, ["--t3-deliver-callback"], {
      stdio: ["pipe", "ignore", "ignore"],
      shell: false,
      windowsHide: true,
    });
    child.once("error", (error) => settle(Effect.fail(failed(error))));
    child.once("exit", (code) => settle(code === 0 ? Effect.void : Effect.fail(failed())));
    child.stdin.once("error", () => undefined);
    child.stdin.end(`${callback.toString()}\n`);
    return Effect.sync(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    });
  }).pipe(
    Effect.timeoutOrElse({
      duration: "15 seconds",
      orElse: () =>
        Effect.fail(
          new ProviderSetupError({
            instanceId,
            operation: "complete",
            detail: "The sign-in response timed out. Start sign-in again.",
          }),
        ),
    }),
  );

/**
 * Delivers directly, and when that connection is refused and the instance runs
 * a custom launcher (an absolute `binaryPath`), lets the launcher deliver it.
 * A sandbox firewall may allow only the launcher's process group to reach the
 * agent's loopback port, so the server's own request is refused there.
 */
export const forwardAntigravityCallbackWithLauncherFallback = (
  instanceId: ProviderInstanceId,
  binaryPath: string | undefined,
  callback: URL,
): Effect.Effect<void, ProviderSetupError> => {
  const launcherPath = binaryPath?.trim() ?? "";
  const direct = forwardAntigravityCallback(instanceId, callback);
  if (!NodePath.isAbsolute(launcherPath)) return direct;
  return direct.pipe(
    Effect.catchIf(wasRefused, () =>
      deliverAntigravityCallbackThroughLauncher(instanceId, launcherPath, callback),
    ),
  );
};

/** Server-wide launcher for Antigravity accounts that set no binary path of their own. */
const ANTIGRAVITY_DEFAULT_BINARY_PATH_ENV = "T3_ANTIGRAVITY_DEFAULT_BINARY_PATH";

/**
 * The account's own binary path wins. An account added without one takes the
 * server's default launcher, so a host that needs the launcher (for its
 * firewall group and callback delivery) does not depend on each new account
 * being edited by hand. Empty means the managed download.
 */
export const resolveAntigravityBinaryPath = (
  configured: string | undefined,
  environment: Readonly<Record<string, string | undefined>>,
): string => {
  const own = configured?.trim() ?? "";
  if (own !== "") return own;
  return environment[ANTIGRAVITY_DEFAULT_BINARY_PATH_ENV]?.trim() ?? "";
};
