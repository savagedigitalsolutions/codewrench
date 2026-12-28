/**
 * What the owner of this server calls their own things: connected apps, projects and threads. The
 * call uses them to hear those names right, so no name has to be written into the code.
 */
import type { ServerSettings } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import { visibleThreads } from "../mcp/threadAccess.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { spokenAppName } from "./voiceAppPolicy.ts";
import * as VoiceBusinessFacts from "./voiceBusinessFacts.ts";
import { isPrivateMessage } from "./voiceKnowledgeLookup.ts";

export interface OwnNames {
  /** The ones last worked in first. */
  readonly projects: ReadonlyArray<string>;
  /** Titles, newest first, without those of a private lane or about private money. */
  readonly threads: ReadonlyArray<string>;
  /** Companies and tools the owner listed in their own private file. */
  readonly spoken: ReadonlyArray<string>;
  /** What the owner is called, from that same file. */
  readonly owner: string | null;
}
const NO_NAMES: OwnNames = { projects: [], threads: [], spoken: [], owner: null };
const REFRESH_MS = 180_000;
const MAX_TITLES = 60;

export const connectedAppNames = (
  settings: Pick<ServerSettings, "externalMcpServers"> | null | undefined,
): ReadonlyArray<string> =>
  (settings?.externalMcpServers ?? [])
    .filter((server) => server.enabled)
    .map((server) => spokenAppName(server.name));

/**
 * The names as last read. A turn never waits for them: an old list is read again behind it, and one
 * that cannot be read leaves the last one standing.
 */
export class VoiceOwnNames extends Context.Service<
  VoiceOwnNames,
  { readonly read: Effect.Effect<OwnNames> }
>()("t3/voice/VoiceOwnNames") {}

/** For a caller that may run without the service. */
export const readOwnNames = Effect.map(Effect.serviceOption(VoiceOwnNames), (service) =>
  Option.isSome(service) ? service.value.read : Effect.succeed(NO_NAMES),
);

export const layer = Layer.effect(
  VoiceOwnNames,
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const projects = yield* ProjectService.ProjectService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const agents = yield* AgentWorkspace.AgentWorkspace;
    const facts = yield* VoiceBusinessFacts.VoiceBusinessFacts;
    let known = NO_NAMES;
    let readAt = -Infinity;
    /** Both lists come oldest first, and projects by when they were made, not when last used. */
    let shells: ReadonlyArray<{ readonly id: string; readonly title: string }> = [];
    let lastUsed: ReadonlyArray<string> = [];
    const orderProjects = () => {
      const place = new Map(lastUsed.map((id, at) => [id, at]));
      const placeOf = ({ id }: { readonly id: string }) => place.get(id) ?? lastUsed.length;
      const projects = shells
        .toReversed()
        .toSorted((a, b) => placeOf(a) - placeOf(b))
        .slice(0, MAX_TITLES)
        .map((shell) => shell.title);
      known = { ...known, projects };
    };
    const readProjects = Effect.suspend(() => projects.listShells()).pipe(
      Effect.map((read) => {
        shells = read;
        orderProjects();
      }),
    );
    // Without knowing which threads are private, no title is used.
    const readThreads = Effect.all([
      Effect.suspend(() => threads.getShellSnapshot({ location: "active", unsettledOnly: true })),
      visibleThreads.pipe(Effect.provideService(AgentWorkspace.AgentWorkspace, agents)),
    ]).pipe(
      Effect.map(([snapshot, visible]) => {
        const newest = snapshot.threads.toReversed().filter((thread) => visible(thread.id));
        lastUsed = [...new Set(newest.map((thread) => thread.projectId))];
        orderProjects();
        known = {
          ...known,
          threads: newest
            .map((thread) => thread.title)
            .filter((title) => !isPrivateMessage(title))
            .slice(0, MAX_TITLES),
        };
      }),
    );
    const readSpoken = facts.read.pipe(
      Effect.map((file) => {
        if (file) known = { ...known, spoken: file.names ?? [], owner: file.owner ?? null };
      }),
    );
    const behindTheTurn = <E>(refresh: Effect.Effect<void, E>) =>
      refresh.pipe(
        Effect.timeout("20 seconds"),
        Effect.catchCause(() => Effect.void),
        Effect.forkIn(scope),
      );
    const read = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (now - readAt >= REFRESH_MS) {
        readAt = now;
        yield* behindTheTurn(readProjects);
        yield* behindTheTurn(readThreads);
        yield* behindTheTurn(readSpoken);
      }
      return known;
    });
    return VoiceOwnNames.of({ read });
  }),
);
