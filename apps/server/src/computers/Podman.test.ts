import { describe, expect, it } from "@effect/vitest";
import { HostProcessEnvironment, HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import * as Podman from "./Podman.ts";

const output = (stdout: string, code = 0, stderr = "") => ({
  stdout,
  stderr,
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const setup = (
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
  run: ProcessRunner.ProcessRunner["Service"]["run"],
) =>
  Podman.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(HostProcessPlatform, platform),
        Layer.succeed(HostProcessEnvironment, environment),
        Layer.succeed(ProcessRunner.ProcessRunner, { run }),
      ),
    ),
  );

describe("Podman service launch isolation", () => {
  it.effect.each(["run", "start"])(
    "keeps %s helpers outside the server service and preserves output",
    (operation) => {
      const calls: ProcessRunner.ProcessRunInput[] = [];
      return Effect.gen(function* () {
        const podman = yield* Podman.Podman;
        expect(yield* podman.run([operation, "a $container"])).toEqual({
          stdout: "container-id\n",
          stderr: "",
          code: 0,
        });
        expect(calls).toHaveLength(1);
        expect(calls[0]?.command).toBe("systemd-run");
        expect(calls[0]?.args).toEqual([
          "--user",
          "--scope",
          "--quiet",
          "--collect",
          "--",
          "podman",
          operation,
          "a $container",
        ]);
      }).pipe(
        Effect.provide(
          setup("linux", { INVOCATION_ID: "service" }, (input) => {
            calls.push(input);
            return Effect.succeed(output("container-id\n"));
          }),
        ),
      );
    },
  );

  it.effect("does not retry a failed scope launch directly in the server cgroup", () => {
    const calls: ProcessRunner.ProcessRunInput[] = [];
    return Effect.gen(function* () {
      const podman = yield* Podman.Podman;
      expect(yield* podman.run(["start", "computer"])).toEqual({
        stdout: "",
        stderr: "Failed to connect to bus",
        code: 1,
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.command).toBe("systemd-run");
    }).pipe(
      Effect.provide(
        setup("linux", { INVOCATION_ID: "service" }, (input) => {
          calls.push(input);
          return Effect.succeed(output("", 1, "Failed to connect to bus"));
        }),
      ),
    );
  });

  it.effect.each([
    { platform: "linux", environment: {}, args: ["run", "image"] },
    {
      platform: "darwin",
      environment: { INVOCATION_ID: "inherited" },
      args: ["start", "computer"],
    },
    { platform: "linux", environment: { INVOCATION_ID: "service" }, args: ["ps", "--all"] },
    { platform: "linux", environment: { INVOCATION_ID: "service" }, args: ["stop", "computer"] },
  ] as const)(
    "keeps $platform $args compatible outside service launches",
    ({ platform, environment, args }) => {
      const calls: ProcessRunner.ProcessRunInput[] = [];
      return Effect.gen(function* () {
        const podman = yield* Podman.Podman;
        yield* podman.run(args);
        expect(calls[0]?.command).toBe("podman");
        expect(calls[0]?.args).toEqual(args);
      }).pipe(
        Effect.provide(
          setup(platform, environment, (input) => {
            calls.push(input);
            return Effect.succeed(output("ok"));
          }),
        ),
      );
    },
  );
});
