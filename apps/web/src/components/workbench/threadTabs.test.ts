import { expect, it } from "vite-plus/test";
import { readThreadTabs, visitThreadTab } from "./threadTabs";
const one = { environmentId: "mac", threadId: "one" };
const two = { environmentId: "mac", threadId: "two" };
const remote = { environmentId: "windows", threadId: "one" };
it("sidebar selection and plus retain other open tabs", () => {
  expect(visitThreadTab([one], two)).toEqual([one, two]);
});
it("selecting an already open session never duplicates it, including across machines", () => {
  expect(visitThreadTab([one, two], one)).toEqual([one, two]);
  expect(visitThreadTab([one], remote)).toEqual([one, remote]);
});
it("restores valid unique tabs without carrying malformed saved data", () => {
  expect(readThreadTabs([null, one, one, { threadId: "bad" }, remote])).toEqual([one, remote]);
});

it("restores unsent drafts and promotes them in the same tab", () => {
  const draft = { ...one, draftId: "draft-one" };
  expect(readThreadTabs([draft, two])).toEqual([draft, two]);
  expect(visitThreadTab([draft, two], one)).toEqual([one, two]);
});
