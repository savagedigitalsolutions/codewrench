import { expect, it } from "vite-plus/test";
import { OPEN_BESIDE_CHOICE_LIMIT, openBesideChoices } from "./openBesideContext";

const session = (id: string, environmentId = "env") => ({
  environmentId,
  id,
  title: `Title ${id}`,
});

it("offers every session except the primary one and those already in a pane", () => {
  const sessions = [session("one"), session("two"), session("three"), session("one", "other")];
  const current = { environmentId: "env", threadId: "one" };
  const panes = [{ environmentId: "env", threadId: "two" }];
  expect(openBesideChoices(sessions, current, panes)).toEqual([
    { environmentId: "env", threadId: "three", title: "Title three" },
    { environmentId: "other", threadId: "one", title: "Title one" },
  ]);
});

it("offers nothing when there is no primary session to sit beside", () => {
  expect(openBesideChoices([session("one")], null, [])).toEqual([]);
});

it("lists the most recently active sessions first, up to the menu limit", () => {
  const sessions = Array.from({ length: OPEN_BESIDE_CHOICE_LIMIT + 5 }, (_, index) => ({
    ...session(`s${index}`),
    updatedAt: new Date(Date.UTC(2026, 9, 1, 0, index)).toISOString(),
  }));
  const choices = openBesideChoices(sessions, { environmentId: "env", threadId: "s0" }, []);
  expect(choices).toHaveLength(OPEN_BESIDE_CHOICE_LIMIT);
  expect(choices[0]?.threadId).toBe(`s${OPEN_BESIDE_CHOICE_LIMIT + 4}`);
});
