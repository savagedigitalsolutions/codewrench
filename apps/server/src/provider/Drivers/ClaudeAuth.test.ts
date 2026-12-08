// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId, type ProviderAuthState } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as NodePtyAdapter from "../../terminal/NodePtyAdapter.ts";
import { findClaudeAuthUrl, makeClaudeAuth } from "./ClaudeAuth.ts";
import type { ProviderAuthController } from "../Services/ProviderAuthService.ts";

const instanceId = ProviderInstanceId.make("claude-test");
const OWNER = "test-owner";

/** The CLI prints the link inside an OSC-8 hyperlink, then waits on stdin. */
const FAKE_CLI = `#!/bin/sh
printf 'Opening browser to sign in...\\n'
printf 'If the browser didn\\x27t open, visit: \\033]8;;https://claude.com/cai/oauth/authorize?code=true&state=test-state\\033\\\\https://claude.com/cai/oauth/authorize?code=true&state=test-state\\033]8;;\\033\\\\\\n'
printf 'Paste code here if prompted > '
read code
if [ "$code" = "good-code#test-state" ]; then
  printf 'Login successful.\\n'
  exit 0
fi
printf 'Invalid code.\\n'
exit 1
`;

/** A throwaway `claude` executable plus the config directory it signs in to. */
function makeFakeCli(): { readonly dir: string; readonly scriptPath: string } {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "claude-auth-test-"));
  const scriptPath = NodePath.join(dir, "claude");
  NodeFS.writeFileSync(scriptPath, FAKE_CLI, { mode: 0o755 });
  return { dir, scriptPath };
}

const removeFakeCli = (dir: string) =>
  Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true }));

function makeAuth(scriptPath: string, dir: string) {
  return makeClaudeAuth({
    instanceId,
    binaryPath: scriptPath,
    configDir: dir,
    env: process.env,
    cwd: dir,
    onChanged: () => Effect.void,
  });
}

/** The controller only accepts responses while a flow is running. */
function responder(controller: ProviderAuthController) {
  const respond = controller.respond;
  if (respond === undefined) throw new Error("Claude auth controller does not accept responses");
  return respond;
}

type WaitForState = (
  predicate: (state: ProviderAuthState) => boolean,
) => Effect.Effect<Option.Option<ProviderAuthState>>;

/** Subscribe before starting so no state transition can be missed. */
function trackStates(
  controller: ProviderAuthController,
): Effect.Effect<WaitForState, never, Scope.Scope> {
  return Effect.gen(function* () {
    const queue = yield* Queue.unbounded<ProviderAuthState>();
    yield* Stream.runForEach(controller.subscribe(OWNER), (state) =>
      Queue.offer(queue, state),
    ).pipe(Effect.forkScoped);
    const next: WaitForState = (predicate) =>
      Effect.gen(function* () {
        let state = yield* Queue.take(queue);
        while (!predicate(state)) state = yield* Queue.take(queue);
        return state;
      }).pipe(Effect.timeoutOption("20 seconds"));
    return next;
  });
}

describe("findClaudeAuthUrl", () => {
  it("reads the link out of an OSC-8 wrapped line", () => {
    const output =
      "If the browser didn't open, visit: \u001b]8;;https://claude.com/cai/oauth/authorize?code=true&state=abc\u001b\\" +
      "https://claude.com/cai/oauth/authorize?code=true&state=abc\u001b]8;;\u001b\\\r\n" +
      "Paste code here if prompted > ";
    expect(findClaudeAuthUrl(output)).toBe(
      "https://claude.com/cai/oauth/authorize?code=true&state=abc",
    );
  });

  it("ignores terminal output without a sign-in link", () => {
    expect(findClaudeAuthUrl("Login successful.\r\n")).toBeNull();
  });
});

it.layer(NodePtyAdapter.layer.pipe(Layer.provideMerge(NodeServices.layer)))("ClaudeAuth", (it) => {
  it.effect("offers the sign-in link, then completes with the pasted code", () => {
    const { dir, scriptPath } = makeFakeCli();
    return Effect.gen(function* () {
      const auth = yield* makeAuth(scriptPath, dir);
      const respond = responder(auth.controller);
      const next = yield* trackStates(auth.controller);

      const started = yield* auth.controller.start(OWNER);
      expect(started.phase).toBe("starting");

      const browser = Option.getOrThrow(
        yield* next((state) => state.interaction?.type === "browser"),
      );
      expect(browser.interaction).toMatchObject({
        type: "browser",
        url: "https://claude.com/cai/oauth/authorize?code=true&state=test-state",
      });
      expect(browser.authorizationUrl).toBe(
        "https://claude.com/cai/oauth/authorize?code=true&state=test-state",
      );

      yield* respond(OWNER, {
        instanceId,
        flowId: browser.flowId!,
        interactionId: "authorize",
        response: { type: "browser", action: "accept" },
      });

      const codeStep = Option.getOrThrow(
        yield* next((state) => state.interaction?.type === "credentials"),
      );
      expect(codeStep.interaction).toMatchObject({
        type: "credentials",
        fields: [{ name: "code" }],
      });

      yield* respond(OWNER, {
        instanceId,
        flowId: codeStep.flowId!,
        interactionId: "code",
        response: { type: "credentials", values: { code: "good-code#test-state" } },
      });

      const finished = Option.getOrThrow(
        yield* next((state) => state.phase === "succeeded" || state.phase === "failed"),
      );
      expect(finished.phase).toBe("succeeded");
    }).pipe(Effect.scoped, Effect.ensuring(removeFakeCli(dir)));
  });

  it.effect("reports a rejected code instead of claiming success", () => {
    const { dir, scriptPath } = makeFakeCli();
    return Effect.gen(function* () {
      const auth = yield* makeAuth(scriptPath, dir);
      const respond = responder(auth.controller);
      const next = yield* trackStates(auth.controller);

      yield* auth.controller.start(OWNER);
      const browser = Option.getOrThrow(
        yield* next((state) => state.interaction?.type === "browser"),
      );
      yield* respond(OWNER, {
        instanceId,
        flowId: browser.flowId!,
        interactionId: "authorize",
        response: { type: "browser", action: "accept" },
      });
      const codeStep = Option.getOrThrow(
        yield* next((state) => state.interaction?.type === "credentials"),
      );
      yield* respond(OWNER, {
        instanceId,
        flowId: codeStep.flowId!,
        interactionId: "code",
        response: { type: "credentials", values: { code: "wrong-code#test-state" } },
      });

      const finished = Option.getOrThrow(
        yield* next((state) => state.phase === "succeeded" || state.phase === "failed"),
      );
      expect(finished.phase).toBe("failed");
      expect(finished.message).not.toContain("wrong-code");
    }).pipe(Effect.scoped, Effect.ensuring(removeFakeCli(dir)));
  });
});
