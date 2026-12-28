// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { CodeTeamLauncher } from "./CodeWorkspaceControls";
import {
  planTeam,
  plannedFolder,
  runTeam,
  teamBase,
  type TeamBase,
  type TeamSlot,
} from "./codeTeamLaunch";
import { readTeams, type CodeTeam } from "./codeTeams";

vi.mock("./VoiceDictation", () => ({ VoiceDictation: () => null }));

const team: CodeTeam = {
  task: "Fix login",
  isolate: true,
  members: [
    { kind: "claude", role: "Builder", task: "" },
    { kind: "codex", role: "Reviewer", task: "Check validation" },
  ],
};
const plan = () => planTeam(team, ["code-123456", "code-654321"]);
function fixture() {
  return {
    check: vi.fn(async (): Promise<TeamBase> => ({ branch: "main" })),
    create: vi.fn(async (branch: string) => ({
      branch,
      path: "/trees/" + plannedFolder("/repo", branch),
    })),
    open: vi.fn(async () => true),
    keep: vi.fn(),
    send: vi.fn(async () => true),
  };
}

it("requires a current local ref even if the repository has other branches", () => {
  const ref = { name: "main", current: true, isDefault: true, worktreePath: "/repo" };
  expect(teamBase(null)).toHaveProperty("error");
  expect(teamBase({ isRepo: false, refs: [] })).toHaveProperty("error");
  expect(teamBase({ isRepo: true, refs: [] })).toHaveProperty("error");
  expect(teamBase({ isRepo: true, refs: [{ ...ref, current: false }] })).toHaveProperty("error");
  expect(teamBase({ isRepo: true, refs: [{ ...ref, isRemote: true }] })).toHaveProperty("error");
  expect(teamBase({ isRepo: true, refs: [ref] })).toEqual({ branch: "main" });
});

it("stops before creating anything when the preview is stale", async () => {
  const actions = fixture();
  expect((await runTeam(plan(), "other", actions)).error).toMatch(/changed/);
  expect(actions.create).not.toHaveBeenCalled();
  expect(actions.open).not.toHaveBeenCalled();
});

it("rechecks a retained worktree and never repeats a command after an uncertain write", async () => {
  const actions = fixture();
  actions.open.mockResolvedValueOnce(false);
  const first = await runTeam(plan(), "main", actions);
  expect(first.slots[0]?.pane.worktree?.path).toBe("/trees/repo/workbench-builder-123456");
  const blocked = await runTeam(first.slots, "main", actions);
  expect(blocked.error).toMatch(/verified/);
  actions.check
    .mockResolvedValueOnce({ branch: "main" })
    .mockResolvedValueOnce({ branch: "workbench/builder-123456" });
  actions.send.mockRejectedValueOnce(new Error("offline"));
  const unsure = await runTeam(blocked.slots, "main", actions);
  expect(unsure.slots[0]?.status).toBe("uncertain");
  expect((await runTeam(unsure.slots, "main", actions)).error).toBe("");
  expect(actions.create).toHaveBeenCalledTimes(2);
  expect(actions.keep).toHaveBeenCalledTimes(2);
  expect(actions.send).toHaveBeenCalledTimes(2);
});

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
const button = (name: string) =>
  Array.from(host.querySelectorAll("button")).find((b) => b.textContent === name)!;
async function mount(actions: ReturnType<typeof fixture>) {
  const saved = readTeams(
    JSON.parse(
      JSON.stringify([
        { ...team, name: "Legacy", isolate: undefined },
        { ...team, name: "Isolated" },
      ]),
    ),
  );
  const launch = vi.fn((slots: TeamSlot[], base: string | null) => runTeam(slots, base, actions));
  await act(async () =>
    root.render(
      <CodeTeamLauncher
        saved={saved}
        root="/repo"
        capacity={2}
        disabled={false}
        onLaunch={launch}
        checkBase={actions.check}
        onSave={vi.fn()}
        onDelete={vi.fn()}
      />,
    ),
  );
  const menu = host.querySelector("details")!;
  await act(async () => {
    const toggled = new Promise<void>((resolve) =>
      menu.addEventListener("toggle", () => resolve(), { once: true }),
    );
    menu.open = true;
    await toggled;
  });
  return launch;
}

it("blocks an unborn branch, preserves saved modes and allows an intentional shared launch", async () => {
  const actions = fixture();
  actions.check.mockResolvedValue(teamBase({ isRepo: true, refs: [] }));
  await mount(actions);
  expect(button("Launch 2 Agents").disabled).toBe(true);
  expect(host.textContent).toContain("initial commit");
  await act(async () => button("Load").click());
  expect(host.textContent).toContain("overwrite");
  const loads = Array.from(host.querySelectorAll("button")).filter((b) => b.textContent === "Load");
  await act(async () => loads[1]!.click());
  expect(button("Launch 2 Agents").disabled).toBe(true);
  await act(async () => host.querySelectorAll<HTMLInputElement>("input[type=radio]")[1]!.click());
  await act(async () => button("Launch 2 Agents").click());
  expect(actions.create).not.toHaveBeenCalled();
  expect(actions.keep.mock.calls.map(([pane]) => pane.worktree)).toEqual([undefined, undefined]);
});

it("uses the preview once on double submit and retries only the failed second worktree", async () => {
  const actions = fixture();
  const launch = await mount(actions);
  expect(host.textContent).toContain("Recommended");
  const branches = Array.from(
    host.querySelectorAll("[data-wb-team-plan] code:first-of-type"),
    (e) => e.textContent?.replace("Branch · ", ""),
  );
  expect(new Set(branches).size).toBe(2);
  actions.create
    .mockResolvedValueOnce({ branch: branches[0]!, path: "/trees/first" })
    .mockRejectedValueOnce(new Error("conflict"));
  const submit = button("Launch 2 Agents");
  await act(async () => {
    submit.click();
    submit.click();
  });
  expect(launch).toHaveBeenCalledTimes(1);
  expect(actions.open).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("Command Sent");
  expect(host.textContent).toContain("Not Started");
  await act(async () => button("Retry 1 Agent").click());
  expect(actions.create.mock.calls.flat()).toEqual([...branches, branches[1]]);
  expect(actions.keep.mock.calls.map(([pane]) => pane.worktree.branch)).toEqual(branches);
  expect(actions.send).toHaveBeenCalledTimes(2);
  expect(host.querySelector("details")!.open).toBe(false);
});

it("keeps shared editing explicit after an eligible check and excludes launched agents when replanning", async () => {
  const actions = fixture();
  actions.open.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await mount(actions);
  await act(async () => host.querySelectorAll<HTMLInputElement>("input[type=radio]")[1]!.click());
  await act(async () => button("Launch 2 Agents").click());
  expect(button("Retry 1 Agent")).toBeDefined();
  await act(async () => button("Edit Remaining Agents").click());
  expect(host.textContent).toContain("overwrite");
  await act(async () => button("Launch 1 Agent").click());
  expect(actions.create).not.toHaveBeenCalled();
  expect(actions.send).toHaveBeenCalledTimes(2);
});
