# Code Tab

The Code tab runs coding CLIs side by side in real terminals, one grid per project folder. Sessions keep running when you switch tabs and reattach after a reload.

## Start a Session

Pick a workspace on the left (or from the project menu at the start of the bar with **Inbox Home** on), then choose Claude Code, Codex, Terminal, or one of your own CLIs from the toolbar. A workspace holds up to twelve terminals. Drag a pane by its handle to dock it beside another, or drop it on the middle of a pane to swap the two.

## Status

Each pane shows what its CLI is doing:

- **Working**: the agent is in a turn.
- **Needs You**: it is waiting on a permission prompt or a question.
- **Idle**: the turn ended and it is waiting for your next message.
- **Running**: a program is alive but does not report on itself.
- **Back At Shell**: the CLI exited. Relaunch starts it again.

Claude Code reports every change. Codex reports the end of a turn and approval requests, so it reads Running while it works. Claude Code's "do you trust this folder" screen also reads Running, because it appears before the agent starts.

Status is set up per launch. Your own CLI settings files are not changed.

## Dashboard

Dashboard lists every session in every workspace, with the ones waiting on you first. Choose a row to jump to that pane.

## Launch a Team

Choose **Launch Team** to set up as many as six agents. Give each a role and write a task for everyone. An agent’s own task replaces the group task. You can also type or dictate “a builder and two reviewers on the login bug” and choose **Fill In**. Review the plan before launching.

New teams start with **Separate Worktrees** selected. CodeWrench checks for a Git repository with a local branch checked out and at least one commit. If the check fails, make the first commit or check out a branch, then choose **Check Again**. Review each agent’s planned branch and folder. Each worktree starts from committed files. Uncommitted edits stay in the original folder. To review another agent’s changes, have that agent commit them and give the reviewer the branch name.

Choose **Shared Folder** only when you want all agents working in the project folder. They can overwrite each other’s edits. Saved teams keep their folder choice. Older teams without a folder setting use the shared folder.

If launch stops, check which commands were sent. **Retry** skips those agents and reuses any worktree created for an unopened terminal. If delivery is uncertain, check that pane before entering anything. Retry skips that command too. **Edit Remaining Agents** lets you change the plan for agents that haven’t started. Existing branches and folders stay in place.

Each isolated pane shows its branch. Hover over it for the full path. When closing the pane, you can keep the worktree or ask Git to remove it. The branch stays, and Git protects uncommitted changes.

## Tasks

Tasks is a board per workspace with To Do, In Progress, Review and Done. Hand a card to a pane to send it as that agent's next message. The card moves to Review when the agent's turn ends; Done is yours to set. The board is saved on this device and only advances while the Code tab is open.

## Broadcast, Layouts and Notes

Broadcast sends one line to the panes you tick, and skips any that are waiting on you. Layouts saves the current arrangement to reopen later with fresh sessions. Notes is a scratchpad saved with the workspace.
