# Director

## The new Director

The new Director owns outcomes you give it, splits each into work, and hands every part to one of
your agents. Set it up from **Agents > Manage > Set up the new Director**; see
[Agents](agents.md#the-new-director) for the three setup screens and the Today, Work, Team and
Computers views.

- **Outcomes** are what you want done, in your words. Add more from **Work**. Pause an outcome to
  stop new work on it.
- **Work counts as done only with proof**: a merged pull request, a check that passes, a live page,
  a file, a screenshot, or your OK. The proof each card needs is shown on it.
- **Needs you** asks one question per card: approve the result, run it again, allow a step that
  needs your OK, or cancel.
- **Limits**: a daily spending limit and how many agents work at once, set in setup; each agent's
  own limits and pause are on its page under **Team**. **Pause all** on **Today** stops new work.
- **Suggest mode** records what it would do and starts nothing. It is the default for the first
  week.
- The Director never messages clients, spends money, uses secrets, deletes data, or changes prices,
  billing or approved wording without asking you.

Each part ships off. Setup turns on the Director itself; turn on the rest from
**Agents > Manage > Director switches**: suggest mode, agent computers, control of your Mac or
Windows PC (it asks you each time, and Esc stops it), calling the Director by voice, and the
scout (below).

To go back, use **Manage > Advanced > Turn off the new Director**. Outcomes and history are kept.

### Opening a thread

**Open** on a card in **Today**, **Work** or **Make** shows the agent's thread beside the board, so the
board stays where it was. **Full size** gives the thread the whole space, **Side by side** puts it
back, and **Close** or Esc returns to the board alone.

### Questions and alerts

- A Director question in **Needs you** stays open until you answer it. It does not time out. Two
  things close it for you: a suggestion you put aside with **Not now** goes away (and comes back,
  see the scout below), and a scout card's question is withdrawn when its problem goes away.
- **Not Now** on a Director question hides it for three days, then it comes back on its own;
  **Show put off with Not Now** lists the hidden ones with **Bring Back**. **Close** on any card
  ends it for good: a Director question is cancelled, a thread's question or approval is cancelled
  with the note "Closed by Owner", and a sign-in is dismissed.
- A thread's question or approval nobody answers moves to **Older** after 7 days, and is closed
  with "Closed: No Answer in 14 Days" once its thread has had no activity for 14 days. Questions
  on a running thread, Director questions and hard stops are never closed this way. The Director's
  daily digest lists what was closed. Both day counts are server settings
  (`staleRequestOlderAfterDays`, `staleRequestExpireAfterDays`; null turns closing off).
- A sign-in card closes by itself when its thread is archived, settled or idle for a day.
- Work waiting on a pull request waits for it: the card stays in checking while the pull request
  is open and its checks run or pass, and is done when it merges. It asks you only when the checks
  fail, the pull request closes without merging, or a day passes.
- With more than 10 questions open, only urgent work starts (urgent cards, leads, health and
  sign-in problems) and **Today** says so. Running work finishes and the scout still files. Answer
  some to let the rest start.
- The bell at the top counts the Director's questions, approvals and suggestions along with your
  threads. A Director row in the bell opens **Needs you**.
- Your phone gets an alert at once only for urgent questions: a client waiting on your decision,
  money, an outage, or a model provider signed out. Every other question is in the daily digest,
  which lists the open questions with their count and also comes to your phone.
- Your phone also gets one alert when work stops without asking: a goal paused (other than by
  you), an active goal whose schedule is off, whose last wake failed, or that is more than 30
  minutes past its scheduled wake, or a model provider signed out or failing. Each alerts once
  and again only after it has stayed clear for an hour. Turn all of these off on the phone
  under **Director asks you something**.

### Threads tidy themselves

A thread with no activity for 3 days is settled: it leaves the working list and stays searchable.
A settled thread that an agent or the server made is archived 14 days later. Threads you started,
pinned threads, and threads with running work or an open pull request are never archived this
way. Both are in **Settings > General** (**Auto-settle inactive threads** and **Archive finished
agent threads**), where you can change the days or switch them off.

## The scout: the Director finds its own work

With a scout switch on, the Director looks around every few minutes and turns each real problem
into one piece of work on the board, which then runs within your limits like any other.

- **Stalled work** (`Scout: stalled work`): the daily digest lists proposed actions for stopped agent sessions,
  unanswered questions and idle children. Review the dry run for a week. Turn on **Act on Session Findings**
  in Director Switches when you want those actions to run. Turn off **Scout dry run** and **Suggest mode** as well. Your own sessions, pinned sessions and live runs
  are excluded. The scout also checks pull requests
  linked to a conversation that are green and left unmerged, failing their checks, or conflicting,
  and that no conversation touched for two hours (not drafts, not ones labelled `needs-owner` or
  `agent-running`); and agent-state entries of this server that name a next step and went a day
  without an update.
- **Leads waiting for a reply** (`Scout: leads`): conversations the portal says truly wait for an
  answer for two hours or more, with no draft yet. The Director researches the lead and drafts the
  reply with every fact sourced, checks that it answers every question the client asked and
  passes the email voice check, and stages it where you approve drafts. The card is done when the
  checked draft is staged; it does not ask you on the board. It never sends: you send it.
- **Health and errors** (`Scout: health`): failed or stuck scheduled tasks, five or more
  conversations failing the same way within an hour, a model provider failing or signed out, and
  what the installed health checks report (for example a site that stops answering).
- **Your goals** (`Scout: goals`): each agent goal becomes an outcome on the board; once a day
  the Director plans the next steps for goals with nothing open. A goal whose own check-in ran in
  the last day is left to it.

How it stays sensible:

- **One problem, one card.** Each problem has a stable key; a problem counts after two sightings
  and is gone after two looks without it. Work not started yet, or waiting on your answer, closes
  by itself when its problem goes away, and its question is withdrawn; running work finishes and
  its proof is checked.
- **A source that cannot be read changes nothing**, so a GitHub or portal outage never closes
  real work.
- **No endless loops.** A problem that comes back after its work was done gets another try after
  six hours, three times at most; then the daily digest lists it as "keeps coming back". Cancel
  (Not now) holds until the problem changes and three days pass.
- **Limits.** At most 2 new cards per source per look, 6 per source a day and 4 open at once,
  each capped at $5 and two attempts, inside the board's daily budget. What does not fit waits.
- **Dry run first.** `Scout dry run` is on until you turn it off: the scout only writes what it
  would add or close to the timeline.

On the phone, open **Home → Director → Today**. **Decide** holds work that needs your answer. Tap a row for its evidence and history, or choose **Not Now** to put the decision aside for three days. You can bring it back sooner from **Show Put-Aside Items**. If the Director is handling a failure, follow it under **Running**.

Open **Sessions** to resume stopped work or settle finished sessions. Switch from **Agents** to **All** to include sessions you started. An owner can archive an idle stopped session once its outstanding requests and pull requests are resolved.

Health and lead checks the server cannot do itself are small programs in
`~/.codewrench/director-probes/health/` and `.../leads/` (see `scripts/director-probes` in
claude-config). Each prints one line per problem; one that fails changes nothing.

## Departments

An organisation file puts the agents into companies and departments. The server reads
`<userdata>/org/org.json` when it starts and again a minute after the file changes. A file that
does not parse, names an unknown company, repeats a key or reports to an agent it does not list is
refused whole, and the timeline says why. An entry that cannot be applied (its agent is archived or
gone, or its charter is unreadable or longer than 16,000 characters) is skipped and named on the
timeline; the rest still loads.

Each entry is one agent. With an `agentId` it describes an agent you already have; without one the
server creates the agent (id `org:<key>`) with its own conversation. A managed entry sets the
agent's name, description, charter (its instructions), model, helper model and project; an
unmanaged one only records where it sits. An entry's `goal` becomes that agent's goal (id
`org:<key>`); a goal you paused stays paused. The file never changes the board's Director.

The Company choice on Today, Work and Team follows the agent assigned to each item. Team groups agents by department. Its **Needs You** list is
grouped the same way: tick several questions of the same kind and answer them once, and each gets
your answer as if you had answered it on its own. A piece of work one agent asked another for shows
who asked.

An agent in a department can file and update work in its own lane. Its helpers run on its helper
model, and its goal check-ins run in a fresh conversation on its current model. What a goal
check-in costs counts against the agent's daily limit, and what the Director's planning costs
counts against the Director's.

### Routes

`routes` decide which department gets what the scout finds. A finding goes to the agent whose route
matches it most specifically; with no match it goes to the Director. A route is one of:

| Route               | Matches                                        | Example                  |
| ------------------- | ---------------------------------------------- | ------------------------ |
| `project:<project>` | a finding in that project (id or project name) | `project:acme-portal`    |
| `scope:<scope>`     | exactly that scope                             | `scope:health:schedules` |
| `scope:<prefix>*`   | every scope starting with the prefix           | `scope:health:probe:*`   |
| `source:<source>`   | everything from `threads`, `leads` or `health` | `source:leads`           |

The order is project, exact scope, scope prefix, then source; between equals the agent with the
lowest id wins. Archived agents never get findings.

The scopes are:

- **Stalled work:** `threads:conversations`, `threads:pull-requests`, `threads:agent-state`
  (agent-state findings also carry the entry's project, so `project:` routes match them).
- **Leads:** `leads:probe:<probe name>`.
- **Health:** `health:schedules`, `health:failure-spike`, `health:providers`,
  `health:probe:<probe name>`.

Goals are not routed: each goal is already its agent's own outcome.

## Call the Director

Enable calling under **Agents > Manage > Director switches**. On web and desktop, save an
ElevenLabs or OpenAI key under **Settings > General > Voice calls** on the selected machine,
then choose **Call Director** in Agents. Ask what's running, what's blocked, or how named work
is going. Calls use the selected voice provider and its billing.

To add, approve, retry or cancel work, or pause and resume the board, name the change. The
Director reads it back and waits up to a minute for a plain “yes.” Any other response drops
that confirmation. Saying “stop” drops an unconfirmed change; cancelling running work needs
“cancel” and the work's name, followed by confirmation. Spending, client messages, secrets,
deleting data and other decisions reserved for you go to the screen. Requests the call does
not understand need clarification; use the Director's conversation for other work.

On mobile, open **Call Director** in Agents, dictate with the keyboard microphone, then tap
**Send**. Replies are spoken by the phone, so this needs no voice provider key. Keep the
screen open: continuous listening and background audio are not supported. Hang up or leave
the panel to end the call. Call summaries and transcripts are saved in the Director's history.

## Old Director settings

These settings are under **Manage > Advanced > Old Director settings** while the new Director is
on, and will be removed once it replaces them.

Use **Agents > Manage > Advanced > Old Director settings** to coordinate recurring responsibilities across projects in one connected environment. Select an agent, choose project exclusions and a daily run limit, then adopt the schedules it should own. Adoption currently supports project-root schedules; schedules that create or select a worktree remain on their existing route. Existing schedules keep their cadence, instructions, and model. Adoption moves future execution to a private worker conversation instead of posting prompts into your conversation.

The Director's agent is also your **Main** agent in the Agents tab; see [Agents](agents.md).

The director runs one responsibility at a time. Its workers stay out of ordinary conversation lists, unread counts, and routine notifications. Open a worker from Old Director settings to inspect its history; it opens as a full conversation, not beside the board (only the new Director's cards do that). Recent runs show when each ran and its reported outcome; a completed execution does not by itself prove that an email or other external action succeeded.

Global pause stops new director runs. You can also pause or resume one responsibility. Neither interrupts a run already underway. The daily limit counts attempted director runs and resets at midnight UTC; it is not a token or spending limit.

Reports distinguish work waiting on you, work waiting on someone else, resolved work, and unavailable evidence. A decision request pauses that responsibility until you resume it. Unavailable sources delay another attempt by five minutes, doubling on repeated failures up to one hour. A fresh report with available evidence clears the delay.

An uncertain outcome holds the director until it is reconciled. Inspect the worker and the external provider's records, then record what you verified using **Record reconciliation**. This records a receipt; it does not resend anything. If the responsibility was paused, resume it separately after resolving the uncertainty.

To undo adoption, use **Release to paused schedules**. The original schedule remains disabled so that it cannot unexpectedly resume posting into its old conversation. History and receipts remain available. You can manage that schedule in Scheduled Tasks. An active or uncertain director run must be resolved before its responsibility can be released.

The director uses existing agent permissions and supported action routes. It does not grant new authority to spend money, hire, make legal commitments, or bypass provider safeguards. Workers cannot create more schedules or delegate subagents through the app's orchestration tools. Adoption is explicit; enabling the director does not automatically migrate unrelated schedules.
