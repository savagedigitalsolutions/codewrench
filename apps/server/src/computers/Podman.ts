/**
 * The podman CLI, run as the server's own user (rootless). Tests swap in a fake.
 *
 * @module Podman
 */
import { ComputerError } from "@t3tools/contracts";
import { HostProcessEnvironment, HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../processRunner.ts";

export interface PodmanResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number | null;
}

export class Podman extends Context.Service<
  Podman,
  {
    readonly run: (args: ReadonlyArray<string>) => Effect.Effect<PodmanResult, ComputerError>;
  }
>()("t3/computers/Podman") {}

export const PODMAN_SETUP_HINT =
  "Agent computers need rootless podman on the server. The host owner installs it once as root (see docs/operations/agent-computers.md).";

export const layer = Layer.effect(
  Podman,
  Effect.gen(function* () {
    const runner = yield* ProcessRunner.ProcessRunner;
    const platform = yield* HostProcessPlatform;
    const environment = yield* HostProcessEnvironment;
    const inSystemdService = platform === "linux" && Boolean(environment.INVOCATION_ID);
    return {
      run: (args) => {
        // Podman moves the container into its own cgroup, but pasta stays with its launcher.
        // A server service stop would kill networking while the browser and its tabs survive.
        const isolate = inSystemdService && (args[0] === "run" || args[0] === "start");
        return runner
          .run({
            command: isolate ? "systemd-run" : "podman",
            args: isolate
              ? ["--user", "--scope", "--quiet", "--collect", "--", "podman", ...args]
              : args,
            timeout: "2 minutes",
            maxOutputBytes: 4 * 1024 * 1024,
            outputMode: "truncate",
          })
          .pipe(
            Effect.map((output) => ({
              stdout: output.stdout,
              stderr: output.stderr,
              code: output.code,
            })),
            Effect.mapError((error) =>
              error._tag === "ProcessSpawnError"
                ? new ComputerError({
                    reason: "setup_needed",
                    message: isolate
                      ? "Starting agent computers from a systemd service needs systemd-run and a running user manager. " +
                        PODMAN_SETUP_HINT
                      : PODMAN_SETUP_HINT,
                  })
                : new ComputerError({
                    reason: "start_failed",
                    message: `podman ${args[0] ?? ""} failed: ${error.message}`,
                  }),
            ),
          );
      },
    };
  }),
);

/** One row of `podman ps --all --format json`, the fields the service reads. */
const PodmanContainer = Schema.Struct({
  Names: Schema.Array(Schema.String),
  State: Schema.String,
  Image: Schema.optional(Schema.String),
  ImageID: Schema.optional(Schema.String),
  Labels: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.String))),
  StartedAt: Schema.optional(Schema.Number),
  ExitedAt: Schema.optional(Schema.Number),
  Created: Schema.optional(Schema.Number),
});
export type PodmanContainer = typeof PodmanContainer.Type;

const decodeContainers = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.NullOr(Schema.Array(PodmanContainer))),
);

export const parseContainers = (stdout: string): ReadonlyArray<PodmanContainer> | undefined => {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return [];
  const decoded = decodeContainers(trimmed);
  return decoded._tag === "Some" ? (decoded.value ?? []) : undefined;
};
