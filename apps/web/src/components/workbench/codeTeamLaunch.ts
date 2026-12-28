import type { VcsListRefsResult } from "@t3tools/contracts";
import { memberPrompt, worktreeBranch, type CodeTeam } from "./codeTeams";
import type { CodePane } from "./workbenchStore";

export type TeamBase = { branch: string } | { error: string };

export function teamBase(result: Pick<VcsListRefsResult, "isRepo" | "refs"> | null): TeamBase {
  if (!result) return { error: "Could not check Git. Check your connection and try again." };
  if (!result.isRepo)
    return {
      error: "Separate worktrees need a Git repository. Open one or choose a shared folder.",
    };
  // An unborn branch can have a name in status, but has no local ref.
  const current = result.refs.find((ref) => ref.current && !ref.isRemote && ref.worktreePath);
  return current
    ? { branch: current.name }
    : {
        error:
          "No checked-out local branch with a commit was found. Make an initial commit or check out a branch.",
      };
}

export interface TeamSlot {
  pane: CodePane;
  branch: string | null;
  prompt: string;
  status: "pending" | "sent" | "uncertain";
}

export function planTeam(team: CodeTeam, ids: string[]): TeamSlot[] {
  return team.members.map((member, index) => {
    const id = ids[index]!;
    const label =
      member.role.trim() || `${member.kind === "codex" ? "Codex" : "Claude Code"} ${index + 1}`;
    return {
      pane: { id, label, kind: member.kind },
      branch: team.isolate ? worktreeBranch(member.role, id) : null,
      prompt: memberPrompt(member, team.task),
      status: "pending",
    };
  });
}

export function plannedFolder(root: string, branch: string) {
  const repo = root.split(/[\\/]/).findLast(Boolean);
  return [repo, branch.replaceAll("/", "-")].filter(Boolean).join("/");
}

export interface TeamResult {
  slots: TeamSlot[];
  error: string;
}

export async function runTeam(
  slots: TeamSlot[],
  base: string | null,
  actions: {
    check: (cwd?: string) => Promise<TeamBase>;
    create: (branch: string) => Promise<CodePane["worktree"]>;
    open: (pane: CodePane) => Promise<boolean>;
    keep: (pane: CodePane) => void;
    send: (pane: CodePane, prompt: string) => Promise<boolean>;
  },
): Promise<TeamResult> {
  const next = slots.map((slot) => ({ ...slot }));
  const stop = (error: string) => ({ slots: next, error });
  if (next.some((slot) => slot.branch)) {
    const fresh = await actions.check();
    if ("error" in fresh) return stop(fresh.error);
    if (fresh.branch !== base)
      return stop("The project branch changed. Review the remaining agents before launching.");
  }
  for (const slot of next) {
    if (slot.status !== "pending") continue;
    const { label } = slot.pane;
    if (slot.branch) {
      if (slot.pane.worktree) {
        const existing = await actions.check(slot.pane.worktree.path);
        if (!("branch" in existing) || existing.branch !== slot.branch)
          return stop(`Check the saved worktree for ${label}. Its branch could not be verified.`);
      } else {
        const worktree = await actions.create(slot.branch).catch(() => undefined);
        if (!worktree)
          return stop(
            `Could not create the worktree for ${label}. Check the branch and folder for conflicts before retrying.`,
          );
        slot.pane = { ...slot.pane, worktree };
      }
    }
    if (!(await actions.open(slot.pane).catch(() => false)))
      return stop(`Could not open the terminal for ${label}. Check the folder and try again.`);
    // Once the shell exists, a lost write acknowledgement must never replay a task.
    actions.keep(slot.pane);
    slot.status = (await actions.send(slot.pane, slot.prompt).catch(() => false))
      ? "sent"
      : "uncertain";
    if (slot.status === "uncertain")
      return stop(
        `Check the terminal for ${label}. Delivery is uncertain. This command will not be sent again.`,
      );
  }
  return stop("");
}
