import { beforeEach, expect, it } from "vite-plus/test";
import { threadPaneKey, useWorkbenchStore } from "./workbenchStore";
const one = { environmentId: "env", threadId: "one" };
const two = { environmentId: "env", threadId: "two" };
const three = { environmentId: "env", threadId: "three" };
const four = { environmentId: "env", threadId: "four" };
const remote = { environmentId: "other", threadId: "one" };
const state = () => useWorkbenchStore.getState();
beforeEach(() =>
  useWorkbenchStore.setState({
    threadTabs: [],
    threadPanes: [],
    activeThreadTab: null,
    primaryThreadTab: null,
    threadPaneFocusRequest: null,
    threadGridLayout: null,
  }),
);
it("adds panes beyond four without losing any open session or tab", () => {
  useWorkbenchStore.setState({
    threadTabs: [one],
    primaryThreadTab: threadPaneKey(one),
    activeThreadTab: threadPaneKey(one),
  });
  state().setThreadPanes([two]);
  state().setThreadPanes([...state().threadPanes, three]);
  state().setThreadPanes([...state().threadPanes, four]);
  expect(state().threadTabs).toEqual([one, two, three, four]);
  expect(state().threadPanes).toEqual([two, three, four]);
  expect(state().primaryThreadTab).toBe(threadPaneKey(one));
  expect(state().activeThreadTab).toBe(threadPaneKey(four));
  state().setThreadPanes([...state().threadPanes, remote]);
  expect(state().threadTabs).toEqual([one, two, three, four, remote]);
});
it("focuses an existing split session without replacing or duplicating its primary", () => {
  state().syncThreadWorkspace(one);
  state().setThreadPanes([two, three]);
  expect(state().focusThreadPane(two)).toBe(true);
  expect(state().primaryThreadTab).toBe(threadPaneKey(one));
  expect(state().threadPanes).toEqual([two, three]);
  expect(state().threadTabs).toEqual([one, two, three]);
  expect(state().activeThreadTab).toBe(threadPaneKey(two));
  expect(state().focusThreadPane(remote)).toBe(false);
});
it("puts a sidebar session in the selected pane's place, not the first pane", () => {
  state().syncThreadWorkspace(one);
  state().setThreadPanes([two, three]);
  state().saveThreadGridLayout({
    rows: [["primary", threadPaneKey(two)], [threadPaneKey(three)]],
    rowWeights: [1, 1],
    weights: { primary: 1, [threadPaneKey(two)]: 2, [threadPaneKey(three)]: 1 },
  });
  state().selectThreadPane(two);
  expect(state().replaceSelectedThreadPane(four)).toBe(true);
  expect(state().primaryThreadTab).toBe(threadPaneKey(one));
  expect(state().threadPanes).toEqual([four, three]);
  expect(state().threadTabs).toEqual([one, four, three]);
  expect(state().activeThreadTab).toBe(threadPaneKey(four));
  expect(state().threadGridLayout).toEqual({
    rows: [["primary", threadPaneKey(four)], [threadPaneKey(three)]],
    rowWeights: [1, 1],
    weights: { primary: 1, [threadPaneKey(four)]: 2, [threadPaneKey(three)]: 1 },
  });
});
it("leaves the panes alone when the first session is the selected one", () => {
  state().syncThreadWorkspace(one);
  state().setThreadPanes([two]);
  state().selectThreadPane(one);
  expect(state().replaceSelectedThreadPane(three)).toBe(false);
  expect(state().threadPanes).toEqual([two]);
  expect(state().activeThreadTab).toBe(threadPaneKey(one));
});
it("closing the focused split view closes its tab and falls back to primary", () => {
  state().syncThreadWorkspace(one);
  state().setThreadPanes([two, three]);
  state().closeThreadTab(threadPaneKey(three));
  expect(state().threadPanes).toEqual([two]);
  expect(state().threadTabs).toEqual([one, two]);
  expect(state().activeThreadTab).toBe(threadPaneKey(one));
  state().setThreadPanes([]);
  expect(state().threadTabs).toEqual([one]);
});
it("keeps same IDs in different environments independent and promotes split routing safely", () => {
  state().syncThreadWorkspace(one);
  state().setThreadPanes([remote, two]);
  state().syncThreadWorkspace(remote);
  expect(state().threadPanes).toEqual([two, one]);
  expect(state().threadTabs).toEqual([remote, two, one]);
  state().closeThreadTab(threadPaneKey(one));
  expect(state().threadTabs).toEqual([remote, two]);
});
it("sidebar navigation keeps split panes open and drops the previous primary view", () => {
  state().syncThreadWorkspace(one);
  state().setThreadPanes([two]);
  state().syncThreadWorkspace(three);
  expect(state().threadTabs).toEqual([three, two]);
  expect(state().threadPanes).toEqual([two]);
  expect(state().activeThreadTab).toBe(threadPaneKey(three));
});
it("restores all panes and focus, repairing older saved layouts with missing tabs", async () => {
  const storage = useWorkbenchStore.persist.getOptions().storage!;
  await storage.setItem("workbench:presentation:v1", {
    state: {
      lastThread: one,
      threadTabs: [one],
      threadPanes: [two, three, remote, two],
      activeThreadTab: threadPaneKey(three),
    },
    version: 0,
  });
  await useWorkbenchStore.persist.rehydrate();
  state().syncThreadWorkspace(one);
  expect(state().threadTabs).toEqual([one, two, three, remote]);
  expect(state().threadPanes).toEqual([two, three, remote]);
  expect(state().activeThreadTab).toBe(threadPaneKey(three));
});
