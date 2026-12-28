# Working with threads

Use a new thread for a separate task. Choose **New worktree** when its code changes
need a separate branch and working directory.

## Start a thread

On web and desktop, a new thread keeps the current project and carries your model
and mode selections, unless the destination project has its own model default.
Its branch and workspace mode come from your configured defaults. To continue in
an existing worktree, use **New thread in this worktree** from the branch toolbar.

When you change a new thread's project, CodeWrench stays in the current environment
if that project exists there. Otherwise it selects an environment that has it.

### Start without a project

A thread does not need a project. To start one without a project, click **or
start without a project** under a new thread's heading, pick **No project** from
the project menu in that heading or from **New thread in...** in the command
palette, or press `mod+alt+n`. On mobile, pick **No project** from the project
list. To move a draft into a project, pick the project in the heading.

Each thread without a project works in its own folder under `~/.t3/scratch` (the
`scratch` folder of your CodeWrench data directory), named after its date, the first words
of its first message, and a short id, like
`2026-09-25-convert-these-pngs-to-webp-a1b2c3d4`. Deleting a thread keeps its
folder, so the files the agent wrote stay until you delete them. Branch, worktree, and diff controls stay hidden because
these folders are not Git repositories. This is unavailable when the data
directory itself sits inside a Git checkout.

### Start in the background

In a desktop browser or the desktop app, press `Cmd+Enter` on macOS or `Ctrl+Enter`
on Windows and Linux to start a new thread and immediately open another draft. The
next draft keeps the workspace mode and base branch you selected. With **New
worktree**, each background submission creates its own worktree.

To send the same prompt to several models on web or desktop, **Shift-click** models
in a new thread's model picker to add or remove them. A regular click returns to a
single model. Choose a base branch and send. Each selection starts a separate thread
and worktree while you stay in the new thread composer. This requires a Git project.

## Find What Needs You Next

The thread list automatically puts pending questions, approvals, and unacknowledged errors first, followed by unread completed responses and plans, working sessions, and earlier work. Newer activity comes first within each priority. Streaming text does not continually move rows.

Use **Filter** to show **Needs Input**, **Ready To Review**, **Working**, **Earlier**, **Unread**, **Pinned**, **Snoozed**, **Automation**, or **Settled**. Filters combine with project, machine, and search selections. **Clear Filters** restores the full list.

Threads that a scheduled task started stay out of the list until one asks a question, needs an approval, or fails. The **Automation** filter and search still show them all. To list them with everything else, turn off **Hide automation** in the sort menu next to **Filter**.

In the full list, settled threads wait in a collapsed **Settled (N)** group at the bottom, so finished work does not crowd the threads that need you. Click the group to open it; it shows the newest 10, and **Show more** adds more. The app remembers whether you left it open. The **Settled** filter and search show settled threads in the main list.

Opening a thread never marks it read. A bold title means the thread has an unread update. Choose **Mark Read** from the thread menu, or from the button that appears when you point at the row, to acknowledge the current result or error; a new completion or failure brings it back. Questions and approvals stay actionable until answered or dismissed with their controls. **Mark Unread** leaves a reminder. Read status syncs between updated clients connected to the same environment.

To make the thread list smaller or larger, choose **Settings → Appearance → Sidebar text size** (**Small**, **Default**, or **Large**). Only the sidebar changes. The size is saved on your CodeWrench server and copied to the other servers you are connected to, so every computer that connects to them shows the same size.

Pin a thread from its menu or with the pin button that appears when you hover over the row. Pinned threads sit at the top of the list, in every filter, in the order you arranged them, above the attention-sorted rows. A pinned thread shows a pin at the end of its row; click the pin again, or choose **Unpin thread** from the menu, to return it to its sorted place. Pinned threads stay out of the Settled group. Sorting and reading never settle, archive, or stop work.

The thread you are viewing has a blue bar at the left of its row. With several sessions open side by side, the bar follows the pane you are working in.

### Open on an Inbox

CodeWrench opens on an Inbox. It lists your open sessions from every connected environment under **Decide**, **System Issues**, **Working On**, and **Finished**, with the helpers still at work for each one. A saved agent's session is listed while it needs you, and stays under **Agents** the rest of the time. Under **Finished**, work you stopped has a stop mark instead of a check. Press `j` and `k` or the arrow keys to move between rows and `Enter` to open one.

**Not Now** on a row moves it to **Put Off** at the end of the Inbox and stops counting it, on every device. It returns by itself when it asks something new, or with **Bring Back**. A session paused by a usage limit, or one that failed over a week ago, has no **Not Now**.

The command palette (`Cmd/Ctrl+K`) then starts with **Waiting for You**, the first five sessions that need an answer or stopped, and **Open Tabs**, the other side panel tabs of the session you are in. Type to search every session and tab.

When the Director is on, what it needs from you is in the same list: its questions and suggestions, access and spending requests, and pull requests ready for your review under **Decide**, and work that stopped under **System Issues**. Choosing one opens the same answer panel as **Agents → Today**, over the Inbox. **Not Now** in that panel puts it off for three days.

Opening a session shows its pull request beside the conversation, or its uncommitted changes when it has none and the agent is not still working. Once you open, close, or change that panel yourself, it stays as you left it. In a window under 1,360 pixels wide or on a phone it opens only when you ask, so the conversation keeps its room.

The sidebar has an **Inbox** link with a count of what waits on you, and **Needs You** then lists only what the Inbox does not, such as check-ins no decision covers.

The thread list is grouped by computer, then project. Each computer shows whether it is online, and computers and projects each open and close on their own. A project you have open on two computers appears under both. Every row starts with the same state icon the Inbox uses, and shows its branch when it has one. The thread you are viewing lists the agents it started underneath, those that need you first. Choose one to open its conversation.

**New Session** and **Launch Team** are at the top of the sidebar. **Launch Team** opens the team form in the Code tab, in the project you are viewing when it is on this computer. Searching still shows one flat list, and pinned threads stay above the computers.

On a computer, **Inbox**, **Agents** and **Code** are links in the sidebar instead of tabs at the top, and the sidebar stays beside all three. Your agents and your Code projects are in a menu at the start of the bar, named after the one you are viewing, with the same statuses and waiting counts as before. Opening a session, a draft or **New Session** from the sidebar leaves Agents or Code and shows it. Settling or archiving a session does not change the page you are on. An agent's conversation opened from the Director's Work page covers that page unless the window is wide enough for both. The tabs at the top return while the sidebar is hidden and in Settings. On a phone they are always there, with **Inbox** in place of **Threads**, except inside a session: there, **Inbox** at the top takes you back, with how many things wait on you.

Turn off **Settings → General → Inbox Home** to go back to opening on a new thread and to your earlier thread list. The setting is kept on each device.

### Arrange threads in your own order

With a sidebar row focused, press Up or Down to open the previous or next visible thread. Focus stays in the sidebar so you can keep moving, and stops at either end of the list. These keys keep their usual behavior while you are typing in the composer or renaming a thread.

Use the sort button next to **Filter** to choose **Needs attention**, which is the default, or **My order**. To place a thread, drag its row, or focus the row and press Alt+Up or Alt+Down. On a touch screen, use **Move up**, **Move down**, or **Move to top** in the row's menu. Placing a thread switches the list to **My order**, and the row stays where you put it. New threads start at the top until you place them. Switching back to **Needs attention** keeps your order for next time. Filters show their threads in your order. Pinned threads stay at the top in both views. Dragging a thread among the pins pins it, and dragging a pinned thread below them unpins it. The Settled group is not part of your order. Your choice of view is saved on your CodeWrench server, like the sidebar text size; an older server keeps it on this device only.

### Select several threads

Ctrl-click (Cmd-click on a Mac) a row to add it to the selection or take it out. Shift-click selects every row between the last one you clicked and this one, in the order the list shows. A click with either key only selects; it does not open the thread. A bar above the list shows how many threads are selected, with buttons to **Mark read**, **Mark unread**, or **Settle** them all. Settling moves threads to Settled and never stops work that is running. Press Escape or the **×** button to clear the selection. If an action fails for some threads, a message says how many, and those threads stay selected so you can try again. Right-click the selection for the other bulk actions.

On desktop, right-click a thread or press Shift+F10 for actions. Drag a thread into the conversation area to open it beside the current session, or drag files onto a row to attach them to its composer. On mobile, swipe right for **Read** or **Unread**, and left for snooze and settlement actions.

To generate a fresh title from the conversation, open a thread's menu and choose
**Regenerate title**. The action is unavailable while title generation is in progress
or when the connected environment needs a server update.

Agents connected through CodeWrench can use the same server-owned metadata workflow to
rename a thread, regenerate its title, or link and unlink a pull request. These changes
appear on web, desktop, and mobile without requiring the originating browser to remain
open.

## Settle finished work

Choose **Settle thread** from its menu to move finished work out of the active list
without deleting the conversation. **Un-settle thread** restores it to active work
and prevents automatic settlement until new activity resumes the usual rules.
Answer or explicitly dismiss unanswered questions before settling a thread.
Reading or settling never answers or dismisses a question for you. Settling also closes the thread's
terminals that wait at an idle prompt, and keeps their output. A terminal that
runs a command, such as a dev server, stays open.

If the environment has a `~/knowledge-base` directory, settling also saves a
reference under `sessions/`, with the thread ID, title, workspace, branch, and
pull request links. Settling again updates the same reference. The conversation
stays in CodeWrench; use a handoff when you need a written summary of decisions
and next steps. This applies to manual and automatic settlement on every client.

The server accepts `KB_DIR` for a different existing knowledge-base directory
(an empty value disables export). If `~/github/claude-config/scripts/kb-sync`
exists, it commits and pushes the reference automatically. `KB_SYNC_COMMAND`
selects a different executable; an empty value keeps references local. Sync
failures leave the local reference intact and appear in the server log; settling
again retries the save and sync.

By default, environments settle inactive threads after three days and settle
threads whose pull request merged. A closed pull request can also settle an idle
thread. Work in progress, pending questions or approvals, and live background work
prevent automatic settlement. An open pull request does not prevent inactivity
settlement, but an old closed or merged pull request does not settle work you
resumed after it closed. A thread a scheduled task started settles as soon as its
run finishes cleanly; one that failed or is waiting on you stays.

To keep one thread out of the settled shelf no matter how long it sits idle, open its menu,
choose **Auto-settle behavior**, and pick **Disabled**. The current option is checked. Pick
**Enabled** to return to the usual rules. Manual settle, snooze, and archive still work while it
is disabled.

Change these rules in **Settings → General** on web and desktop, or **Settings → Thread behavior** on mobile.
They continue to run when your apps are closed. On web and desktop, choose an environment at the
top to change only its rules, or **All environments** to update connected environments together.
Mixed values show where the selected environments disagree. Mobile applies these
rules to connected environments that support shared settings. Offline environments
and older servers keep their previous values. Changing a rule does not reopen
already settled threads.

## Link a pull request

The server finds the PR for each unsettled thread's saved branch, even when your
apps are closed. Settled threads keep their saved links. Update the server if
automatic branch links do not appear.

On web and desktop, right-click a pull request link in a thread and choose
**Link to thread** to select a different PR. Use **Unlink from thread** on the
same link to return to the branch PR, if one exists.
The linked pull request participates in automatic settlement.

## Find and reference work

On web and desktop, open the command palette with `Cmd/Ctrl+K` to search threads
across connected environments. Message search starts after two characters and
includes your messages and final agent responses.

Use **Settings → Keybindings** to find or customize shortcuts for searching files
and copying a thread reference. A copied reference uses the thread's pull request
link when available, otherwise its thread ID. See [keybindings](./keybindings.md)
for custom configuration.

**Since Your Last Visit** marks the first new response in the loaded conversation;
**Jump To Latest** returns to the end. Use **Needs You** on Home and **Next Waiting
Session** in the session menu to work through outstanding requests.

Proposed plans appear in the conversation. Expand one to read the full plan and
choose **Implement Plan** once the agent has finished and the connection is live.
The session menu also opens the latest plan.

## Inspect agent work

Open **Agents** beside the session status to inspect internal agent exchanges,
routine progress, and delegated work. Current agents appear first, followed by
**Activity history**. Expand an entry to read its details, open attachments, or visit the
sending session. Older activity loads in pages. Your messages, answers, important
updates, and requests for your input remain in the conversation.

The session status tells you whether work is running now:

- **Working** means the main agent is working. **2 agents working** (or however many)
  means the main agent has finished its turn and only its helpers are still running.
  **Background work running** means only commands or tools the agent left running
  are still going. The thread list shows the same words.
- **Queued** means work is waiting to start. **Starting agent** and **Preparing agent**
  mean the agent has not begun working yet. **Needs your input** means an approval
  or answer is required.
- **No activity for 5m** (or longer) means nothing new has arrived for at least five minutes.
  The working spinner stops and the sidebar shows a warning. Inspect the latest activity
  before retrying: a long build or model response may still be running. A dispatch-timeout
  notice means instruction delivery is uncertain; CodeWrench does not automatically resend it.
- **Failed** or **Stopped** means the latest execution did not finish normally.
- **Idle** means no work is currently running. It does not mean your task is complete.
- **Reconnecting—status unavailable** means the app cannot confirm the current
  state. Wait for the connection to recover before relying on the last status.

Internal activity stays in the session's history; moving it out of the
conversation does not delete it or change what the agent can read.
Unread updates are separate from execution status. An unread result does not
mean the session needs an answer, and a previous reply describing ongoing work
does not establish that work is still running.

**Limited** means the provider stopped on a usage or rate limit. The conversation
keeps the provider's explanation. Retry after the limit resets, or switch to
another provider instance.
On web and desktop, press **Resume** in an empty composer to continue a limited
or interrupted turn manually.
If a server restart stopped the task, a notice above the composer says so and
offers **Continue**.
Queued messages stay saved while the limit blocks the thread. They run after
the continuation finishes. If the queue was held by a restart, resume it then.

When the provider reports a reset time, choose **Resume at reset** to schedule a
continuation. You can cancel it from the thread. Enable **Auto-resume limited
threads** in **Settings → General** on web and desktop, or **Settings → Thread
behavior** on mobile, to schedule limit stops by default.
The environment must be running when the reset arrives; it resumes overdue
continuations after a restart. Sending a new message, archiving, or settling the
thread prevents a pending continuation from starting.

Choose **Snooze until reset** to hide the thread until its allowance returns.
Snooze and auto-resume are independent: snooze alone wakes the thread without
sending a message; enabling both wakes and continues it. **Wake now** cancels
the snooze. Enable **Snooze limited threads** in thread behavior settings to
snooze limit stops by default. Providers without a reset time offer manual
retry and the normal snooze choices.

On web and desktop, use **Agents** to follow work delegated to subagents.

While helpers run, one line under the last message reads **Working · 3 agents**, with
the logo of each provider doing the work. **Working** shimmers only while a helper is
confirmed running; otherwise it reads **Background work**. Select the line to open
**Agents**, where each helper shows its latest step and when it last updated. For a
helper with its own thread, **Open** goes to that thread, **Watch** follows its live
browser or terminal, and **Stop** stops only that helper; the main agent may still
receive what it reported so far. Work without its own thread, such as a command the agent
left running, stops all together with **Stop background work** once the main turn has
ended. Stopping never deletes a worktree. If a helper has not updated for 15 minutes,
the line adds **Quiet for 15 min**, which usually means something is stuck and worth
opening; **Needs your input** shows the same way. When a helper reports back, the conversation
keeps a one-line note such as "Delivery outcomes reported back"; choose **Show** to read
the report in place.

Subagent threads started by the agent can't take messages; message the parent
thread instead. When such a subagent needs an approval or an answer, the parent
thread asks for it.

### A Subagent With Its Own Worktree

For implementation work, a pull request or a stack of pull requests, the agent can
give a subagent its own git worktree and branch. CodeWrench makes the worktree before
the subagent starts, and the subagent works only there; your thread keeps its own
branch and checkout. The subagent does not get a row in the sidebar. Follow it from
the line under the last message or from **Agents**, where **Open** shows its
conversation. If the worktree can't be made, no subagent starts and the agent is told
why. The worktree stays after the subagent finishes or is stopped. The agent starts a
separate thread in the sidebar only when you ask it for one.

Expand a tool call in the conversation to see its full command and output.
Summaries shorten shell wrappers and can still describe the latest call after it
finishes; the call's own result shows its status.

## Snooze until later

Choose **Snooze → Custom…** from a thread's menu to pick a date and time in your
local time zone, or a duration in minutes, hours, or days. Durations start when
you confirm; one day means 24 hours. On web and desktop, you can also snooze
several selected threads together. Choose **Wake thread** to bring a thread back early.

## Work In Several Sessions

On web and desktop, the sidebar is the list of open work: selecting a thread opens it
in the main pane, and the sidebar's **+** starts a new one. To show another session
alongside the current one, open the **…** menu in the conversation header and choose
**Open beside**, or drag a thread out of the sidebar onto the conversation. The key button
for a session's credentials is in the same header.
Use the thread switching shortcuts in **Settings → Keybindings** to step through threads
in the sidebar's order.

You can show as many sessions side by side as you like, each with its own composer. Past
the width of the window the row scrolls sideways. While split:

- **Place a session.** Drag a thread from the sidebar, or a pane by its header, onto the
  left, right, top or bottom edge of a pane to put it there. The edge lights up first.
- **Swap what a pane shows.** Click a pane to select it (its header gets a blue line), then
  click a thread in the sidebar: it takes that pane's place. A thread that is already open
  is brought into focus instead.
- **Move or close a pane.** Use the header's **…** menu, or right-click the header and choose
  **Close pane**. The first session has no close; it follows the thread you navigate to.
- **Resize.** Drag a divider, or focus it and use the arrow keys.

The layout menu above the panes arranges them as a tile, columns, rows or pairs,
**Equal sizes** resets their sizes, and **Return to single session** closes extra panes.

New browser tabs start at Google when no URL was requested. Saved browser tabs
and explicitly opened preview URLs retain their own pages.

### Test notification delivery

In Settings → Notifications, choose the desired banner and sound mode, then select **Send test**.
**Sound only** does not request system banners. Choose **System banners and sound**
for both. On Mac, enable notifications and a banner or alert style for the app
in **System Settings → Notifications**, and check whether Focus suppresses them.
The test ignores quiet hours and minimum run length. Its result distinguishes a blocked permission
or audio failure from a successfully requested banner or started sound. If the system accepted the
request but nothing appears or sounds, check Focus / Do Not Disturb, notification permissions,
volume and the selected audio output. This does not send a phone push notification.
