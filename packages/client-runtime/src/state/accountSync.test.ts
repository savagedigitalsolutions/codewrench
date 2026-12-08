import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { PrimaryConnectionTarget, type PreparedConnection } from "../connection/model.ts";
import { remoteHttpClientLayer } from "../rpc/http.ts";
import { restoreAccountSettings } from "./accountSync.ts";
const identity = { cloudUserId: "owner", relayIssuer: "https://relay.example" };
const prepared = (name: string): PreparedConnection => {
  const target = new PrimaryConnectionTarget({
    environmentId: EnvironmentId.make(name),
    label: name,
    httpBaseUrl: `https://${name}.example`,
    wsBaseUrl: `wss://${name}.example`,
  });
  return {
    environmentId: target.environmentId,
    label: name,
    httpBaseUrl: target.httpBaseUrl,
    socketUrl: target.wsBaseUrl,
    httpAuthorization: { _tag: "Bearer", token: `${name}-token` },
    target,
  };
};
const source = prepared("source");
const target = prepared("target");
const snapshot = {
  identity,
  openRouterKey: "fixture-secret",
  routing: { routingMode: "automatic", routingPreference: "balanced", routingPacing: true },
  skills: [],
  skippedSkills: 0,
  nextCursor: null,
};
it.effect("transfers through authenticated requests and returns only non-secret results", () => {
  const requests: { url: string; token: string | null; body: string }[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    requests.push({
      url: request.url,
      token: request.headers.get("authorization"),
      body: await request.text(),
    });
    return Response.json(
      request.url.includes("/export")
        ? snapshot
        : { credentialRestored: true, skillsAdded: 0, skippedSkills: 0 },
    );
  };
  return Effect.gen(function* () {
    const result = yield* restoreAccountSettings({ identity, source, target });
    expect(result.credentialRestored).toBe(true);
    expect(Object.values(result).join(",")).not.toContain("fixture-secret");
    expect(requests.map((r) => r.token)).toEqual(["Bearer source-token", "Bearer target-token"]);
    expect(requests[1]!.body).toContain("fixture-secret");
  }).pipe(Effect.provide(remoteHttpClientLayer(fetcher)));
});
it.effect("interrupts before import when the account changes during export", () => {
  let current = true;
  let calls = 0;
  const fetcher: typeof fetch = async () => {
    calls++;
    current = false;
    return Response.json(snapshot);
  };
  return Effect.gen(function* () {
    const result = yield* Effect.exit(
      restoreAccountSettings({ identity, source, target, isCurrent: () => current }),
    );
    expect(Exit.isFailure(result)).toBe(true);
    expect(calls).toBe(1);
  }).pipe(Effect.provide(remoteHttpClientLayer(fetcher)));
});
it.effect("rejects cross-account snapshots and strips secret-bearing transport errors", () => {
  let calls = 0;
  const fetcher: typeof fetch = async () => {
    calls++;
    return Response.json({ ...snapshot, identity: { ...identity, cloudUserId: "other" } });
  };
  return Effect.gen(function* () {
    const error = yield* Effect.flip(restoreAccountSettings({ identity, source, target }));
    expect(String(error)).not.toContain("fixture-secret");
    expect(calls).toBe(1);
  }).pipe(Effect.provide(remoteHttpClientLayer(fetcher)));
});
it.effect("never sends credentials over a non-loopback HTTP connection", () => {
  let calls = 0;
  const fetcher: typeof fetch = async () => {
    calls++;
    return Response.json(snapshot);
  };
  return Effect.gen(function* () {
    yield* Effect.flip(
      restoreAccountSettings({
        identity,
        source,
        target: { ...target, httpBaseUrl: "http://target.example" },
      }),
    );
    expect(calls).toBe(0);
  }).pipe(Effect.provide(remoteHttpClientLayer(fetcher)));
});
it.effect("restores all bounded pages before reporting completion", () => {
  const cursors: number[] = [];
  let imports = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url.endsWith("/export")) {
      const body = (await request.json()) as { cursor: number };
      cursors.push(body.cursor);
      return Response.json({ ...snapshot, nextCursor: body.cursor === 0 ? 120 : null });
    }
    imports++;
    return Response.json({
      credentialRestored: imports === 1,
      skillsAdded: imports === 1 ? 120 : 20,
      skippedSkills: 0,
    });
  };
  return Effect.gen(function* () {
    const result = yield* restoreAccountSettings({ identity, source, target });
    expect(cursors).toEqual([0, 120]);
    expect(imports).toBe(2);
    expect(result).toEqual({ credentialRestored: true, skillsAdded: 140, skippedSkills: 0 });
  }).pipe(Effect.provide(remoteHttpClientLayer(fetcher)));
});
