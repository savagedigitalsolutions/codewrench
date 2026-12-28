# Agents

The Agents tab is where you work with your agents. It has one main conversation, a channel for
each agent, a list of everything they are doing, and the work they have made.

On the web, including a phone browser, turn on the Director to see **Inbox**, **Work**,
**Team** and **Tools**. The [native phone app](#on-a-phone) has its own navigation.
The sections from **Main** onward describe the web layout with the Director off.

## The New Director

Turn it on from **Manage > Set up the new Director**. Setup takes three screens: archive agents
nobody has used for two weeks and pick which agent is the Director, name three to five outcomes it
should own (typed, dictated, or picked from suggestions based on your goals and schedules), then
set a daily spending limit and how many agents may work at once. The Director always asks you
before messaging a client, spending money, using a secret, deleting data, changing prices or
billing, or changing approved wording. It starts in suggest mode, where it records what it would
do and starts nothing on its own. See [Director](director.md).

- In **Inbox**, open **Decide** to review questions, evidence and history. Older links
  that select **Today** in the web workspace open **Inbox**. **Pause All** stops new work.
- **Work**: every outcome with the work under it. Each card shows its agent, its state, what will
  prove it done, and **Retry**, **Reassign**, **Cancel** and **Open**. **Show Work From** narrows
  everything to one agent. Your agents' other tasks (questions, check-ins, schedules) are listed
  below the outcomes.
- **Team**: the agents in use, with the Director first, and the archived ones to restore. Open an
  agent for its settings, keys, and how much Director work it takes on at once, its daily spending
  limit and a pause.
- Open **Tools → Sessions** to review sessions or **Tools → Computers** to see the screens
  of agents with their own computers.

Choose **Company** to filter Inbox, Work and Team to Acme Studio or Northwind Labs.
**All** includes shared and unassigned work. Each device remembers its choice.

Choose **Watch** on a board item to read its live conversation beside the board. Use **Open Full
Thread** to reply. Running items show the current step, minutes running and estimated cost. The old Director settings stay under
**Manage > Advanced** for now, with **Turn off the new Director**, which brings back the layout
described below and keeps the Director's outcomes and history.

## Main

**Main** is your main agent's conversation. Short updates from your other agents arrive in it,
among your own messages: when an agent finishes a run, or any helper reports back, you see the
first sentence or two of what it said. A small label above each update names the task it belongs
to, with a tick when that task is done or a dot while it is still working. Click the label to open
that task's conversation, where the full reply is.

To answer one task without leaving Main, use **Reply to** under its update. Your reply goes to
that task's own conversation. Anything you type in Main's message box goes to your main agent as
usual.

What needs you shows up in Main as a card you can answer in place: approve a command, answer a
question, approve a plan, review a check-in, or retry a failed run. Pull requests your agents open
appear as cards too. Once you act, the card shows what happened, such as "Approved" or "Answered".
**Not now** moves a card out of Main; it waits in Tasks under **Needs you**.

The line at the top counts what is going on, for example "3 things in progress and 1 that needs
you". **See what needs you** opens Tasks.

The first time you open Main, it asks you to choose your main agent. Nothing is created until you
pick one. Your main agent is also your [Director](director.md) agent; choosing it does not switch
the Director on. An agent can be Main once its recovery is finished; the others are listed but
cannot be chosen yet.

## Channels

Every other agent is a **channel**. Choose a channel to talk to that agent on its own. Use
**New channel** to create an agent: give it a name, a purpose, instructions, a project and
permissions. The gear beside **Chat · Tasks · Make** opens the selected agent's settings, goals
and keys.

## Chat, Tasks and Make

Main and each channel have three views:

- **Chat** is the conversation.
- **Tasks** lists the work, in this order:
  - **Needs you**: approvals, questions and plans waiting for you, goal check-ins to review, runs
    that failed, and Director runs whose outcome is uncertain. Each one can be answered from its
    card. An approval shows the exact command or the files it changes before you approve it.
    **Not Now** puts a card away at the end of the section, behind **Show put off with Not Now**;
    **Bring Back** returns it. **Close** ends a card for good: a question or approval is
    cancelled in its thread, and a check-in, plan or stopped run is put away. The badges count
    what the list shows, so a card you put away no longer counts.
  - **Working**: runs in progress, helpers an agent started, and Director runs. Each shows how
    long it has been running and its latest step. **Stop** stops that run only; nothing is
    deleted, and a worktree keeps its changes. A helper that has no conversation of its own stops
    with the conversation it helps. **Watch** opens the agent's live browser tab, or its running
    terminal if it has no tab. It shows only when there is one of those to watch; **Open** goes
    to the conversation.
  - **Ready for your OK**: work that finished, including a conversation whose helpers reported
    back, that you have not marked complete. Only you mark a task complete; agents cannot. **Mark
    complete** moves it to Completed. Work that finished more than a week ago counts as complete by
    itself.
  - **Scheduled**: goals and schedules, with when each runs next. **Show last 20 runs** lists
    each past run: whether it finished, failed or was stopped, when it started, how long it
    took, and **Open** for the conversation it ran in.
  - **Completed**: closed by default. Open it to see finished work, newest first; **Show older**
    loads more. **Reopen** brings a task back to Ready for your OK. A completed task that runs
    again comes back by itself.
- **Make** lists what your agents made. See [Make](#make).

Tasks is built by your CodeWrench server, so every computer and browser connected to it shows the
same list: what you approve or complete in one is gone from the others too. **Not now** is kept per
device.

From Main, Tasks and Make start on **All channels**, which also includes your ordinary threads. A
thread you settled shows only while it waits on you. From a channel they start on that channel's
own work. Switch at the top of the view. **Open** takes you to a task's conversation.

Some questions and approvals can only be answered in their thread, for example when the agent's
session has ended. Their cards say so and offer **Open**. **Retry** sends "Please try that again."
to the thread whose run failed.

## Make

**Make** lists what your agents made, newest first:

- **Pull requests** opened or linked in a conversation, with their state (open, draft, merged or
  closed) and repository. **Open PR** opens it in a new browser tab.
- **Media**: pictures and videos an agent generated, once they finish. **View** opens the file in
  its conversation's media viewer.
- **Posts**: campaign posts an agent wrote, with their campaign and status. **Open post** opens it
  in Campaigns, where you approve or change it.

**Open thread** on any of them opens the conversation that made it. The buttons at the top show
one kind at a time, with how many there are of each. Make shows 30 at a time; **Show more** loads
the next 30.

A channel shows its own work, and **All channels** also includes your ordinary threads, as in
Tasks. Work from a settled conversation stays listed; work from an archived one is left out. Files
an agent attached in a conversation are not listed yet; find them in that conversation.

## Manage

**Manage**, at the bottom of the list of channels, holds the rest:

- **Schedules**: everything that runs by itself. See [Schedules](schedules.md).
- **Campaigns**: social posts your agents draft. See [Campaigns](campaigns.md).
- **Director settings**: the Director's agent, daily limit and adopted schedules. See
  [Director](director.md).
- **Accounts & keys**: every key and password your agents can use, who may use each, and every
  use. See [Accounts, keys and spending](#accounts-keys-and-spending).
- **Computers**: each agent's own desktop, live. See [Agent computers](#agent-computers).
- **Updates**: the morning brief and the alerts your phone gets. See
  [Brief and updates](#brief-and-updates).
- **Team board** and **Check-ins**: the earlier overview of every agent, and the inbox for goal
  check-ins.
- **Archive unused agents**: shows when some agents have not been used for two weeks (neither
  the agent nor any of its conversations changed). It lists them and archives them in one step;
  your main agent is never included. Their history and settings are kept.
- **Archived agents**: restore an agent you archived.
- **Set up the new Director**: shown on servers that support it. See
  [The new Director](#the-new-director).
- **Director switches**: turn each part of the new Director on or off: the Director itself,
  suggest mode, agent computers, control of your Mac or Windows PC, and calling the Director.
  Each row says what turning it on costs or risks.
- **Import**: bring agents in from a Grok Bot export.

## Agent Computers

When the host owner has set them up and you switch them on (Settings, Director 2.0), each agent
can have its own desktop computer on the server: a screen with a browser and office apps that only
that agent uses. Its files and browser sign-ins are kept between uses, and it stops by itself after
30 minutes without use. At most six run at once.

**Manage > Computers** lists every computer in three groups: **Agents** (an agent's own), **Threads** (one a conversation started for itself) and **Shared browser**. A group with nothing in it is not shown. **Start computer** starts one; **Watch** shows
its screen live, right there. Watching never moves the mouse or types. **Take control** hands you
the mouse and keyboard, and the agent's own actions wait until you press **Hand back to the
agent** or close the view. Only the owner's sessions can take control. **Stop** shuts it down and
keeps its files.

The live view connects with a short-lived ticket, never your sign-in cookie alone, and the
computers have no network ports of their own: other people with an account on the server cannot
reach them.

Agents use their computer through the **Own Computer** tools, which you can switch off per agent
like any other tool group. Every action an agent takes there (clicks, typing, files in and out,
password fills, starts and stops) is kept in a log that cannot be edited or deleted. Agents never
type a password: they ask CodeWrench to fill a saved one into the page's password field, which
works only on https and only on the sites you allowed for that key, and the agent never sees the
value. When a site needs you (a new sign-in, a 2FA code or a CAPTCHA), the agent asks with a
**Sign in needed** card above the message box in that conversation. **Open live view** shows its
screen in the side panel, with the site named and a **Done** button there too. Press **Take
control**, sign in, and press **Done**; the agent then checks the page itself. If the computer has
stopped, the panel offers **Start computer**.

An agent with its own computer also browses there with the ordinary browser tools (open,
navigate, snapshot, click, type, press, scroll, evaluate and wait), so its pages and sign-ins stay on
its computer and never open in a browser you have open. Recording, resizing the page and switching
light or dark mode are not available on an agent's computer, and the browser tools pause while you
have control. While a conversation has a computer, the panel beside it shows that computer's
screen, so you see what the agent sees and sign in where it works. Watching sends nothing to the
computer until you press **Take control**, and **Hand back to the agent** ends it. Your device's
own browser stays one click away under **This device**, for dev servers and anything else local,
but the agent cannot use sign-ins made there.

## Accounts, Keys and Spending

**Manage > Accounts & keys** lists every key and password stored for your agents, by name only.
The values are never shown, sent to this page or written to a log. Ask an agent for a key and you
type it in a private prompt; the agent gets the key's name, not the value.

For each key you can see and change:

- **Who may use it.** A key belongs to the agent it was saved for. **Also allow** shares it with
  another agent, or with every agent working in a project. **Revoke** takes access away at once:
  the next use is refused and any copy already handed to that agent is deleted. A revoked agent
  that tries again is refused, and the refusal is logged.
- **Use.** "Always allowed for these agents" is how keys have always worked. "Ask me each time"
  means every use waits for you: a card appears in **Tasks > Needs you** and in Main, for example
  "SEO agent wants to use OPENROUTER_API_KEY to run the weekly rank check". Answer **Allow once**,
  **Allow for this task** (that conversation, for up to 12 hours) or **Deny**. CodeWrench hands the
  key over only after you allow it. A card nobody answers runs out after an hour. After **Deny**,
  that agent cannot ask for the key again for 10 minutes, from any conversation. A copy handed
  over for an "ask each time" key is deleted again after 10 minutes.
- **Last used**, by which agent, and **Activity**: every use, request, answer and refusal.
- **Rotate** asks you for a new value in the same private prompt. The old value is replaced,
  agents that had a copy must fetch the new one, and any "Allow" you gave for the old value ends.
  An agent a key is shared with cannot replace it; only you can, here.

**Spending.** Agents must ask before anything that costs money, such as a paid placement or an
API top-up. The card shows the amount, who is paid, what for, a link and when it runs out, with
**Approve** and **Not now**. You can add a note. Approving only records your yes, with the time
and your note, and tells the agent. CodeWrench never pays, and it never stores card numbers,
security codes or government ID numbers. If one is typed as a key, or put in a spend request, it
is refused with "CodeWrench doesn't store card numbers".

**Sign in needed.** When an agent's browser tab reaches a sign-in page, a 2FA code or a CAPTCHA,
it asks you with a card above the message box in that conversation, also listed in
**Tasks > Needs you**: "Agent needs you to sign in at example.com". **Open browser tab** reloads
and opens that agent's tab so you can sign in yourself. If the page is on the agent's own computer,
the card says **Open live view** instead: press **Take control** there and sign in; the sign-in
stays saved on that computer. While the card is open, the agent's browser
tools are paused, so it cannot read the page while you type. Press **Done** when you have finished
and the agent carries on. CodeWrench never gives the agent your password.

Text an agent writes on a card (what a key is for, a payee, a link) is checked too: card numbers
are refused, any key the agent holds is hidden as [secret], and links keep only their address, not
the part after "?" that can carry a session or reset code.

An agent that can run commands on your computer runs as the same user as CodeWrench, so it could
read the key store directly. These controls keep keys out of conversations and logs, decide when
CodeWrench hands a key over, and record every use; they do not wall an agent off from your
computer.

## Brief and Updates

Open **Manage > Updates** (also under **Settings > Scheduled tasks**) to choose how your agents
keep you up to date. Your choices follow you to every computer you sign in on.

**Morning brief.** Each morning your main agent writes one line per task: what happened, what is
ready and what needs you. For example: "Chicago location: Opens Nov 14. The health permit needs
your OK and $640." The brief shows at the top of Main and is sent to your phone. It is off until
you turn it on, because every brief is one run on your plan's usage. It is sent at 08:00 on
weekdays unless you pick another time or other days. The time is the computer's own clock, so a
server set to UTC sends it at 08:00 UTC.

- The brief needs a main agent. If you turn it on before choosing one, it starts within a few
  minutes of your choosing.
- It runs in Main's conversation and follows Main's model. If Main is busy at that moment, the
  brief waits until it is free.
- Turning the brief off pauses it. It also appears in **Schedules** as "Morning brief", where you
  can run it now or pause it on its own. While the brief is off in Updates it stays paused, even if
  you resume it in Schedules.

**Headline alerts.** A short alert to your phone that only counts, for example "3 things in
progress and 1 that needs you". No model writes it, so it costs nothing. Choose what sends one:
something needs you, a task is done, or a task failed. Alerts are at least 30 minutes apart (a
restart of the computer can send one sooner); pick a longer gap if you want fewer. The alerts you already get for each conversation
are set on the phone, in its notification settings. See [Mobile notifications](mobile-notifications.md).

**Goal check-ins.** The schedule a new goal starts with. You can still change it for each goal.

The brief and headline alerts go to iPhones paired with the computer; CodeWrench Connect does not
carry them yet. Each computer sends its own, so a phone paired with two computers can get one from
each, and each computer with a main agent runs its own brief on your plan. A computer running an older version of CodeWrench cannot send them; your choices are
kept on this device and apply once it is updated.

## Letting an Agent Use Your Mac or PC

An agent can work in apps on your own Mac or Windows PC, the way you would, while the CodeWrench
desktop app is open on it. It is off until you turn on control of your Mac or Windows PC in
**Agents > Manage > Director switches**, and each agent's **Your Computers** switch can still keep
it out.

- **You approve every session on that computer.** A dialog names the agent, what it wants to do,
  the apps it may use and for how long (15 minutes unless it asks otherwise). Nothing happens until
  you choose **Allow**.
- **It sees only those apps.** Its screenshots show the approved apps' windows; the rest of the
  screen is black.
- **Some apps are never allowed:** mail, messages, password managers, banking and payment pages,
  System Settings and CodeWrench itself. A terminal is allowed only if you tick the box in the
  dialog.
- **A red border and a banner show while it works.** Move the mouse or press a key and it pauses
  until you press **Resume**; the time you spent paused is not counted against its minutes, and
  the agent is told you handed control back and must take a new screenshot before it clicks. A session left paused for 15 minutes ends. Press **Esc** to end the session. **⌘⇧Esc** (Mac) or
  **Ctrl+Shift+Esc** (Windows) ends it and blocks control for an hour. The menu bar or tray icon
  has the same choices. The block lasts through quitting and reopening the app.
- **It cannot use launchers or app switchers.** Spotlight, the Windows key, Run, Start and
  Alt/Cmd+Tab are refused, so it cannot start or reach an app you did not approve.
- **Your computer stays awake while it works.** Closing the last CodeWrench window, locking the
  screen or quitting ends the session.
- **On Windows it cannot control apps running as administrator**, or the admin prompt; it says so
  instead.

On a Mac, CodeWrench needs **Accessibility** and **Screen Recording** in System Settings → Privacy &
Security; the first session shows you where. Every session and action is recorded in the server's
audit log, without the text that was typed. When a session starts or ends it shows in the
Director's activity feed, and your phone gets a push if the server has a notification address set
(`CODEWRENCH_HOST_CONTROL_NTFY_URL`).

## On a Phone

In a **phone browser**, open **Agents → Inbox** for Director decisions. **Tools** contains
**Sessions** and **Computers**. With the Director off, use the channel menu and **Chat**,
**Tasks** or **Make**.

In the **native app**, open **Home → Director**. Choose **Today** for questions, **Work**
for outcomes or **Sessions** for session history. See [Following a Decision](director.md#following-a-decision)
for alert and recovery steps.

These paths were checked against the web and native source on December 15, 2026. The checks used sample data. Installed builds and live phone alerts remain unverified.
