import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { createRuntimeCommand } from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { connectionAtomRuntime } from "../../connection/runtime";
import { archiveCloudComposerDrafts } from "../../state/use-composer-drafts";
import { leaveRings } from "../voice/directorRing";

export class CloudDraftArchiveError extends Schema.TaggedError<CloudDraftArchiveError>()(
  "CloudDraftArchiveError",
  {
    environmentCount: Schema.Number,
    hasAccountId: Schema.Boolean,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not preserve local drafts for ${this.environmentCount} cloud environments before sign-out.`;
  }
}

const cloudEnvironmentIds = Effect.gen(function* () {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const entries = yield* SubscriptionRef.get(registry.entries);
  return new Set(
    [...entries.values()]
      .filter((entry) => entry.target._tag === "RelayConnectionTarget")
      .map((entry) => entry.target.environmentId),
  );
});

/**
 * Takes this phone's address for calls back from the account's servers. Has to run before sign-out,
 * while they still accept requests. Call the answer when signing out is done.
 */
export const leaveCloudRings = createRuntimeCommand(connectionAtomRuntime, {
  label: "cloud:leave-rings",
  execute: () =>
    cloudEnvironmentIds.pipe(Effect.flatMap((ids) => Effect.promise(() => leaveRings(ids)))),
});

export const removeCloudEnvironments = createRuntimeCommand(connectionAtomRuntime, {
  label: "cloud:preserve-drafts-and-remove-environments",
  execute: Effect.fn("removeCloudEnvironments")(function* (accountId: string | null) {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const environmentIds = yield* cloudEnvironmentIds;
    yield* Effect.acquireUseRelease(
      // `leaveCloudRings` did this before an ordinary sign-out. A session that the server ended
      // comes straight here, and then it may be refused.
      Effect.promise(() => leaveRings(environmentIds)),
      () =>
        // Credentials are already revoked. A failed backup must leave the local
        // owners intact so a later sign-in can retry without losing their files.
        Effect.tryPromise({
          try: () => archiveCloudComposerDrafts(accountId, environmentIds),
          catch: (cause) =>
            new CloudDraftArchiveError({
              environmentCount: environmentIds.size,
              hasAccountId: accountId !== null,
              cause,
            }),
        }).pipe(Effect.andThen(registry.removeRelayEnvironments())),
      (removalOver) => Effect.sync(removalOver),
    );
  }),
});
