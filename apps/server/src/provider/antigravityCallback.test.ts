// @effect-diagnostics nodeBuiltinImport:off - the tests write a throwaway launcher script and stand up raw loopback listeners.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import {
  forwardAntigravityCallbackWithLauncherFallback,
  resolveAntigravityBinaryPath,
  validateAntigravityCallbackUrl,
} from "./antigravityCallback.ts";

const instanceId = ProviderInstanceId.make("antigravity-callback-test");
const pending = { redirectUri: "http://127.0.0.1:51234/", state: "owned-state" };

it.effect("accepts the exact owned Google callback and an explicit Google denial", () =>
  Effect.gen(function* () {
    for (const response of ["code=example-code", "error=access_denied"]) {
      const callback = `http://127.0.0.1:51234/?state=owned-state&${response}&iss=https%3A%2F%2Faccounts.google.com`;
      const parsed = yield* validateAntigravityCallbackUrl(instanceId, pending, callback);
      assert.equal(parsed.toString(), callback);
    }
  }),
);

it.effect("rejects different targets, credentials, fragments, and duplicate OAuth fields", () =>
  Effect.gen(function* () {
    const callbacks = [
      "https://127.0.0.1:51234/?state=owned-state&code=x",
      "http://localhost:51234/?state=owned-state&code=x",
      "http://127.0.0.2:51234/?state=owned-state&code=x",
      "http://127.0.0.1:51235/?state=owned-state&code=x",
      "http://127.0.0.1:51234/other?state=owned-state&code=x",
      "http://user:password@127.0.0.1:51234/?state=owned-state&code=x",
      "http://127.0.0.1:51234/?state=owned-state&code=x#fragment",
      "http://127.0.0.1:51234/?state=wrong-state&code=x",
      "http://127.0.0.1:51234/?state=owned-state&state=owned-state&code=x",
      "http://127.0.0.1:51234/?state=owned-state&code=x&code=y",
      "http://127.0.0.1:51234/?state=owned-state&code=x&error=access_denied",
      "http://127.0.0.1:51234/?state=owned-state&error=access_denied&error=other",
      "http://127.0.0.1:51234/?state=owned-state&code=",
      "http://127.0.0.1:51234/?state=owned-state&iss=https%3A%2F%2Faccounts.google.com",
      "http://127.0.0.1:51234/?state=owned-state&code=x&iss=https%3A%2F%2Fexample.com",
      "http://127.0.0.1:51234/?state=owned-state&code=x&iss=https%3A%2F%2Faccounts.google.com&iss=https%3A%2F%2Faccounts.google.com",
    ];
    for (const callback of callbacks) {
      const result = yield* validateAntigravityCallbackUrl(instanceId, pending, callback).pipe(
        Effect.exit,
      );
      assert.isTrue(Exit.isFailure(result), callback);
    }
  }),
);

const writeLauncher = (body: string) => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agy-launcher-"));
  const launcher = NodePath.join(directory, "agy_acp_server");
  NodeFS.writeFileSync(launcher, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  return { directory, launcher, received: NodePath.join(directory, "received") };
};

/** A port with nothing listening, so a direct connection is refused. */
const closedPort = () =>
  new Promise<number>((resolve) => {
    const server = NodeNet.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as NodeNet.AddressInfo;
      server.close(() => resolve(address.port));
    });
  });

it.effect("hands a refused callback to an absolute custom launcher over stdin", () =>
  Effect.gen(function* () {
    const port = yield* Effect.promise(closedPort);
    const { launcher, received } = writeLauncher(
      `[ "$1" = "--t3-deliver-callback" ] && [ "$#" -eq 1 ] || exit 64\ncat > "${"$"}{0%/*}/received"`,
    );
    const callback = new URL(`http://127.0.0.1:${port}/?state=s&code=secret-code`);
    yield* forwardAntigravityCallbackWithLauncherFallback(instanceId, launcher, callback);
    assert.equal(NodeFS.readFileSync(received, "utf8"), `${callback.toString()}\n`);
  }),
);

it.effect(
  "fails when the launcher cannot deliver, and never falls back without an absolute path",
  () =>
    Effect.gen(function* () {
      const port = yield* Effect.promise(closedPort);
      const callback = new URL(`http://127.0.0.1:${port}/?state=s&code=x`);
      const { launcher, received } = writeLauncher(`cat > "${"$"}{0%/*}/received"; exit 7`);
      const refusedByLauncher = yield* forwardAntigravityCallbackWithLauncherFallback(
        instanceId,
        launcher,
        callback,
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(refusedByLauncher));
      NodeFS.rmSync(received);
      for (const binaryPath of [undefined, "", "agy_acp_server"]) {
        const result = yield* forwardAntigravityCallbackWithLauncherFallback(
          instanceId,
          binaryPath,
          callback,
        ).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(result));
      }
      assert.isFalse(NodeFS.existsSync(received));
    }),
);

const canReach = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = NodeNet.connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });

it.effect("does not use the launcher when the direct delivery succeeds", () =>
  Effect.gen(function* () {
    const server = NodeHttp.createServer((_request, response) => response.end("ok"));
    const port = yield* Effect.promise(
      () =>
        new Promise<number>((resolve) =>
          server.listen(0, "127.0.0.1", () =>
            resolve((server.address() as NodeNet.AddressInfo).port),
          ),
        ),
    );
    // A sandbox firewall that refuses loopback ports (the case the launcher
    // exists for) leaves no direct path to test here.
    if (!(yield* Effect.promise(() => canReach(port)))) {
      server.close();
      return;
    }
    const { launcher, received } = writeLauncher(`cat > "${"$"}{0%/*}/received"`);
    yield* forwardAntigravityCallbackWithLauncherFallback(
      instanceId,
      launcher,
      new URL(`http://127.0.0.1:${port}/?state=s&code=x`),
    ).pipe(Effect.ensuring(Effect.sync(() => server.close())));
    assert.isFalse(NodeFS.existsSync(received));
  }),
);

it("gives an account without its own binary path the server's default launcher", () => {
  const environment = { T3_ANTIGRAVITY_DEFAULT_BINARY_PATH: " /opt/agy/launcher " };
  assert.strictEqual(resolveAntigravityBinaryPath("", environment), "/opt/agy/launcher");
  assert.strictEqual(resolveAntigravityBinaryPath(undefined, environment), "/opt/agy/launcher");
  assert.strictEqual(resolveAntigravityBinaryPath(" /own/agy ", environment), "/own/agy");
  assert.strictEqual(resolveAntigravityBinaryPath("", {}), "");
});
