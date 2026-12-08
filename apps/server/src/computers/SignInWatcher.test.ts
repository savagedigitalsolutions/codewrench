import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as AgentApprovals from "../agents/AgentApprovals.ts";
import * as ComputerPreviewHost from "./ComputerPreviewHost.ts";
import * as SignInWatcher from "./SignInWatcher.ts";

describe("nextWatch", () => {
  const look = (states: ReadonlyArray<ComputerPreviewHost.SignInState>) => {
    let watch = SignInWatcher.FRESH_WATCH;
    const closes: boolean[] = [];
    for (const state of states) {
      const next = SignInWatcher.nextWatch(watch, state);
      watch = next.watch;
      closes.push(next.close);
    }
    return closes;
  };

  it("closes after the sign-in page, then two clear looks in a row", () => {
    expect(look(["signing_in", "signed_in", "signed_in"])).toEqual([false, false, true]);
  });

  it("never closes a card whose browser was not seen on a sign-in page", () => {
    expect(look(["signed_in", "signed_in", "signed_in", "signed_in"])).not.toContain(true);
  });

  it("starts counting again when the sign-in page comes back or the browser cannot tell", () => {
    expect(look(["signing_in", "signed_in", "signing_in", "signed_in"])).not.toContain(true);
    expect(look(["signing_in", "signed_in", "unknown", "signed_in"])).not.toContain(true);
    expect(look(["signing_in", "signed_in", "unknown", "signed_in", "signed_in"])).toEqual([
      false,
      false,
      false,
      false,
      true,
    ]);
  });
});

describe("lookOnce", () => {
  it.effect("closes only the card whose browser got past the sign-in page", () =>
    Effect.gen(function* () {
      const states = new Map<string, ComputerPreviewHost.SignInState>([
        ["shared-browser|a", "signing_in"],
        ["shared-browser|b", "signing_in"],
      ]);
      const closed: string[] = [];
      let waiting = [
        {
          id: "card-a",
          threadId: "a",
          host: "portal.example.com",
          computerAgentId: "shared-browser",
        },
        {
          id: "card-b",
          threadId: "b",
          host: "mail.example.com",
          computerAgentId: "shared-browser",
        },
      ];
      const looks: string[] = [];
      const layer = Layer.mergeAll(
        Layer.mock(AgentApprovals.AgentApprovals)({
          watchableSignIns: Effect.sync(() => waiting),
          closeSignedIn: (id: string) =>
            Effect.sync(() => {
              closed.push(id);
              waiting = waiting.filter((card) => card.id !== id);
              return true;
            }),
        }),
        Layer.mock(ComputerPreviewHost.ComputerPreviewHost)({
          signInState: (computer: string, thread: string) =>
            Effect.sync(() => {
              looks.push(thread);
              return states.get(`${computer}|${thread}`) ?? "unknown";
            }),
        }),
      );
      const watches = new Map<string, SignInWatcher.CardWatch>();
      const pass = SignInWatcher.lookOnce(watches).pipe(Effect.provide(layer));

      yield* pass;
      states.set("shared-browser|a", "signed_in");
      yield* pass;
      expect(closed).toEqual([]);
      yield* pass;
      expect(closed).toEqual(["card-a"]);
      // A closed card is forgotten; the other keeps waiting on its own sign-in page.
      expect([...watches.keys()]).toEqual(["card-b"]);
      yield* pass;
      expect(closed).toEqual(["card-a"]);
      expect(looks.filter((thread) => thread === "a")).toHaveLength(3);
    }),
  );
});
