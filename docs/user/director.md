# Director

## The New Director

The new Director owns outcomes you give it, splits each into work, and hands every part to one of
your agents. Set it up from **Agents > Manage > Set up the new Director**; see
[Agents](agents.md#the-new-director) for the three setup screens and the web navigation.
On the web, including a phone browser, use **Inbox**, **Work** and **Team**. Open **Tools**
for **Sessions** and **Computers**.

- **Outcomes** are what you want done, in your words. Add more from **Work**. Pause an outcome to
  stop new work on it.
- **Work counts as done only with proof**: a merged pull request, a check that passes, a live page,
  a file, a screenshot, or your OK. The proof each card needs is shown on it.
- **Decide** asks one question per card: approve the result, run it again, allow a step that
  needs your OK, or cancel.
- **Limits**: a daily spending limit and how many agents work at once, set in setup; each agent's
  own limits and pause are on its page under **Team**. **Pause All** in **Inbox** stops new work.
- **Suggest mode** records what it would do and starts nothing. It is the default for the first
  week.
- The Director never messages clients, spends money, uses secrets, deletes data, or changes prices,
  billing or approved wording without asking you.

Each part ships off. Setup turns on the Director itself; turn on the rest from
**Agents > Manage > Director switches**: suggest mode, agent computers, control of your Mac or
Windows PC (it asks you each time, and Esc stops it), calling the Director by voice, and the
scout (below).

To go back, use **Manage > Advanced > Turn off the new Director**. Outcomes and history are kept.

### Opening a Thread

**Open** on a card in **Inbox**, **Work** or **Make** shows the agent's thread beside the board, so the
board stays where it was. **Full size** gives the thread the whole space, **Side by side** puts it
back, and **Close** or Esc returns to the board alone.

### Questions and Alerts

- A Director question in **Decide** stays open until you answer it. It does not time out. Two
  things close it for you: a suggestion you put aside with **Not Now** goes away (and comes back,
  see the scout below), and a scout card's question is withdrawn when its problem goes away.
- **Not Now** on a Director question hides it for three days, then it comes back on its own;
  **Put Off With Not Now** lists the hidden ones with **Bring Back**. **Close** on any card
  ends it for good: a Director question is cancelled, a thread's question or approval is cancelled
  with a note that you closed it, and a sign-in is dismissed.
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
  sign-in problems) and **Inbox** says so. Running work finishes and the scout still files. Answer
  some to let the rest start.
- The bell at the top counts the Director's questions, approvals and suggestions along with your
  threads. A Director question in the web bell opens **Inbox → Decide**.
- Your phone gets an alert at once only for urgent questions: a client waiting on your decision,
  money, an outage, or a model provider signed out. Every other question is in the daily digest,
  which lists the open questions with their count and also comes to your phone.
- Your phone also gets one alert when work stops without asking: a goal paused (other than by
  you), an active goal whose schedule is off, whose last wake failed, or that is more than 30
  minutes past its scheduled wake, or a model provider signed out or failing. Each alerts once
  and again only after it has stayed clear for an hour. Turn all of these off on the phone
  under **Director asks you something**.

### Following a Decision

In a phone browser, choose **Agents → Inbox → Decide**. Older web workspace links may
call Inbox **Today**. If the question has left Inbox, check its outcome in **Work**.

In the native app, tap a Director alert. An alert that names a thread opens that conversation.
For the decision itself, open **Home → Notifications** and select the Director question,
or use **Home → Director → Today → Decide**. Review **Evidence** and **History**
before answering. **Open Thread** takes you to the conversation. Use Back to return to
Director. **Not Now** hides the question for three days. Use **Show Put-Aside Items** to
bring it back sooner. Follow a failure the Director is handling under **Running**.

If the board still has a completed or cancelled item, its decision link opens the result. If the
decision is unavailable, reconnect or sign in to the original server. **Refresh** checks
for the decision without sending an answer. If a connection dropped while you were
answering, check the history before trying again.

For outcomes, use **Home → Director → Work**. Open **Home → Director → Sessions** to
resume stopped work or settle finished sessions. Switch from **Agents** to **All** to
include sessions you started. An owner can archive an idle stopped session once its
requests and pull requests are resolved.

The [navigation checks](agents.md#on-a-phone) cover sample data. Native recovery was
tested with simulated notifications and disconnects on December 15, 2026. Live delivery,
device sign-in and installed versions still need verification.

### Threads Tidy Themselves

A thread with no activity for 3 days is settled: it leaves the working list and stays searchable.
A settled thread that an agent or the server made is archived 14 days later. Threads you started,
pinned threads, and threads with running work or an open pull request are never archived this
way. Both are in **Settings > General** (**Auto-settle inactive threads** and **Archive finished
agent threads**), where you can change the days or switch them off.

## How the Director Finds Work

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

On the web, the Company choice in Inbox, Work and Team follows the agent assigned to each item. Team groups agents by department. Its **Needs You** list is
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
| `project:<project>` | a finding in that project (id or project name) | `project:example-site`   |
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

## Work With a Running Session

With Director calling enabled, open **Sessions**, choose **Watch**, then **Work Here**.
On your phone the microphone starts immediately. On desktop you can type first or select
**Start Call**. The call stays with that session when you move around CodeWrench.

Say “Catch me up” for the latest update or “Show preview” to follow browser work.
Give a correction to steer the running agent. For work on your own computer, name the app
and ask explicitly. Computer control must be enabled and you approve the apps on that computer.
You can press Esc there to end computer access.

### Trust This Computer

To skip the approval each time, choose **Always Allow** when an agent asks to control the computer.
It starts that session and turns on **Trust This Computer**. You can also turn it on or off in
**Settings > General** in the desktop app on that computer. If **Always Allow** is missing, the
question says why. After **Don't Allow**, it is left out in that thread until you write there again.

The app also offers trust by itself for each account and server. After **Not Now** it does not bring
it up again. If the question closed before you answered, it can come back when you next start the app,
three times at most.

It covers one server, your account and that computer, and stays on through restarts and updates.
Signing out or switching accounts turns it off. If the server moves to a new address and is paired
again at the same time, turn it on again.
A direct connection and T3 Connect each need it once. After that you can switch between them, and
turning it off covers both. Trust needs the newer computer controls, which on a Mac need macOS 14 or
later. Without them the computer keeps asking each time, and trust you saved before
waits unused. You can still turn it off there.

It applies only to work you start with your own message, from a device with full access to the
server. Devices and people paired with a standard link, scheduled and background agents, spoken
requests to the Director (except [spoken commands](#spoken-commands-on-your-computer)) and terminal
access still ask. Mail, messages, password managers, banking,
payment pages and system settings stay blocked.

Before an agent presses a button it can read as Send, Pay, Delete or Publish, or puts a file in the
Trash, that computer asks you first, even when it is trusted. It also asks before an agent opens a
saved web page or an old Office file, and before it leaves a web page it has typed into, since that
text may not be saved. No answer counts as no. An agent cannot always read what a button does, so
stay nearby when a wrong click would matter.

After a scheduled or background agent has worked in a thread, CodeWrench restarts that thread's
agent session when you write there next, and keeps the conversation. Timers and wake-ups the agent
set inside its own session end with that restart; tasks scheduled in CodeWrench go on. It still asks
if the background work is running, if the agent cannot continue a saved conversation, or the first
time a thread uses your computer. The question says why it is being asked.

While an agent has control you can still use the mouse and keyboard: it waits, then continues about
a second and a half after you stop. Esc or **Stop** ends control. After that, the thread asks again
on every computer until you send it a new message, also if you restart the app.

Say “Stop work” to request an interruption. Wait for confirmation. Ending the call leaves
the agent working. Open the session to answer questions and permission requests.

## Call the Director

Enable calling under **Agents > Manage > Director switches**. On web and desktop, save an
ElevenLabs or OpenAI key under **Settings > General > Voice calls** on the selected machine,
then choose **Call Director** in Agents. Ask what's running, what's blocked, or how named work
is going. Calls use the selected voice provider and its billing.

On Mac, choose **Float Director Call** or switch apps during a connected call. Click the
blue orb to type, press Return to send or Escape to tuck the draft away. The microphone
button mutes or unmutes you. The square ends the call. If the Director is controlling
your Mac, use **Stop** in the separate computer control banner to stop that session.
Reopen the call in CodeWrench to see the conversation.

To add, approve, retry or cancel work, or pause and resume the board, name the change. The
Director reads it back and waits up to a minute for a plain “yes.” Any other response drops
that confirmation. Saying “stop” drops an unconfirmed change; cancelling running work needs
“cancel” and the work's name, followed by confirmation. Spending, client messages, secrets,
deleting data and other decisions reserved for you go to the screen. Requests the call does
not understand need clarification; use the Director's conversation for other work.

Turn on **Natural Conversation** in Director switches to have calls answer sooner, notice when
you have finished a sentence, and stop as soon as you talk over a reply. Changes are still read
back in full and still need your “yes”; one given after a read-back that was cut off or lost its
sound does not count.
It uses the speech and language services on your own machine, not an ElevenLabs or OpenAI key, and
applies from your next call.

#### Choose What Answers Calls

A language model on your server answers natural calls. Once one is set up, calls use only that
model. If it is slow or down, the call says so; nothing you say is sent anywhere else.

Without a local model, the call screen on web and desktop asks which of your providers should answer.
It lists Claude, Codex and Antigravity when they are turned on and ready. Nothing is picked for you.
What you say on calls, the board details and notes needed to answer, and what your connected apps
answer go to the provider you choose, and calls count toward your usage there. To change or stop it,
open **Call Options** on the call screen and choose **Change** beside **Answered By**. If you turn
that provider off, the screen asks again.

Replies take a few seconds longer to start than with a local model, and these calls are not
summarized or remembered afterwards.

If the server has no speech service, the call screen says which part is missing. The Director can
then speak with a voice installed on your device, and the Mac app can listen for you. See
[Speech Without the Services](./director-speech-linux.md#speech-without-the-services).

On your phone, tap the orb on **Home** to call. Say “Talk me through it” to review one
open item at a time. Ask “What do you recommend?” or “What did you check?” To see the
decision while you talk, say “Pull it up.” Say “What's next?” to move on.

On iPhone, switch **Tap Mic** to **Hands-Free** in the call. Allow microphone and speech recognition
access when prompted. If you declined, check **Settings > Privacy & Security** on your iPhone.
With both permissions enabled, try asking “Who owns it?” while Director is talking. If on-device
speech recognition is unavailable or Director is waiting for confirmation, tap the mic to speak.
You still need microphone access. Regular turns can use your connected server for transcription.
Handle decisions that require the screen in CodeWrench.

If a reply or session feels slow, go to **Settings > About CodeWrench > Diagnostics** in the app
before closing it. Tap **Copy Diagnostics** and paste the report into a private note. **First Playback**
measures the time from your last detected speech to the start of a reply. **First Rows** measures
the wait for messages to appear. **Synced** shows when the server confirmed the session was current.
Timing entries leave out transcripts and identifiers. Check crash details for private information
before sharing the report.

Turn on **Hands-Free iPhone Calls** in Director switches to keep a call going with the screen
locked or another app open. It needs the newest iPhone app and applies from your next call. iOS
then shows the call as “Director”: mute and hang up work from the lock screen, a headset or the
car, and the call stays out of Recents. The Director waits while you take another phone call and
carries on afterwards. Things that need the screen wait until you open CodeWrench again. If the
server’s voice is down during a phone call, your phone’s own voice takes over, and you can then
approve a question only on the screen. The call ends after ten minutes in which you say nothing, or
after half an hour muted or on hold. If iOS refuses the phone call, the call runs in the app as
before and says so.

After **End Call**, check **Last Briefing Recap** on **Home** or in **Director**. It separates
what you opened from changes you left unconfirmed. Choose **Review Current Agenda** to
check what's still open.

### Ask About Your Own Figures

The Director can read out figures you keep yourself, such as “How many sign-ups this month?”. A program
of yours writes them to `~/.config/director5/voice-facts.json` on the server. The file must belong to the
account that runs CodeWrench, be readable only by it (`chmod 600`) and stay under 32 KB. The answers are
fixed sentences: the figures are never given to a model, written to a log or kept in call notes.

```json
{
  "version": 2,
  "figures": [
    {
      "id": "sign-ups-month",
      "name": "sign-ups",
      "also": ["new accounts"],
      "unit": "count",
      "value": 42,
      "target": 60,
      "period": "2027-03",
      "checkedAt": "2027-03-10T15:00:00Z",
      "withheld": false
    },
    {
      "id": "revenue-month",
      "name": "revenue",
      "unit": "money",
      "currency": "EUR",
      "value": 12500,
      "period": "2027-03",
      "checkedAt": "2027-03-10T15:00:00Z",
      "withheld": false
    }
  ],
  "proposals": null,
  "calendar": null
}
```

- Up to 24 figures. `name`, and up to 12 other names in `also`, are the words you say; each can be 40
  characters long. The same name can have one figure for each period.
- `unit` is `count`, `percent` or `money`. Money needs a three-letter `currency`; the others must not have one.
- `period` is a year (`2027`), quarter (`2027-Q1`), month (`2027-03`), week (`2027-W10`), day (`2027-03-09`)
  or `null` for how things stand now.
- `value` is `null` when it is not known. With `withheld` set to `true`, the Director says it can't give the
  figure instead of reading it out.
- `checkedAt` is when the figure was read, as a time with its zone. After 45 minutes the figure is no longer
  read out, so write the file again at least that often. A figure with a `period` is read out only while that
  period is running.
- `names` is optional: up to 24 companies and tools you talk about, such as `["Acme Books", "Postbox"]`, each up
  to 40 characters long. The Director listens for them and knows they aren't people, so “Postbox, can you
  check that?” is still said to it. Apps you connected and your projects are known already.
- `owner` is optional: what you are called, such as `"Sam"`. “What needs Sam?” then means “What needs me?”.
- `names` and `owner` go next to `version`, and both formats can have them. Names go only to the speech
  recogniser on this server.
- A file that does not follow these rules is not used at all.

The first format, with `"version": 1` and one month of bookings, inquiries, conversion and cash, still works.

### Spoken Commands on Your Computer

In the desktop app, a short command in a Director call can run at once on the computer you speak
from. No AI model is used for it. Turn on **Spoken Commands on Your Computer** under
**Agents > Manage > Director switches**, together with the switch for your Mac or your PC. It is off
until you do, and it needs full access to the server.

Only your own voice starts a command, so the Director has to know it first: say “Learn my voice” in a
call on the computer you will use. Commands work from the next call on. If it isn't sure that it was you, nothing happens on the
computer, and it says so once in a call. A longer sentence helps, because a very short one is too
little to know a voice by: “Can you undo that please” instead of “Undo that”. Some voices are harder to
be sure of than others. If it often isn't sure that it was you, say “Learn my voice” again in a call on
that computer, and use full sentences.

Say the command on its own, in under fifteen seconds. In a longer recording it can't be sure that it was
you all the way, so it does nothing and tells you that it was too long. That goes for a long “Type …” too.

Other people in the room are nearly always refused, also when they finish your sentence. It is not a
lock: a recording of your voice gets through, somebody who sounds much like you may, and a word or two
that somebody says right before you or in the middle of your sentence, without a pause, can count as
yours. This was measured in a simulated room, and not with less than a second of somebody else at the
beginning or the end: you say “Could you please open”, for example, and somebody else says “Mail”.

Say one thing at a time, in English: “Open Notes”, “Switch to Safari”, “Type hello there”, “Scroll
down”, “Close this window” or “Undo that”. A question or a longer request goes to the Director as
before. For another connected computer, name it: “Open Notes on my Mac”.

Say “Stop”, “Cancel” or “Hold on” at any moment to end the command and its control of the computer.
Anyone in the room can say it. While a command has control, any sentence with “stop” in it stops it,
except after “don't” or “never”. So do “Wait”, “Enough” and “Never mind” on their own.

A command keeps control for five seconds, so that the next one starts quickly. Then the computer is
free again. It is free at once when you ask the Director for something else, end the call or turn the
switch off. While the Director itself is using the computer, it tells you so instead of running a
command, and “Stop” ends its control too.

On a computer you trust, commands start without a question. “Close this window” and “Close this tab”
close the window that was in front while you spoke. The computer asks first when another window has
come up since, when it can't tell which one you meant, or when something typed on a page would be
lost. An app may still ask about unsaved work itself. On any other computer, a question also comes
before the first command, and again when it was free in between.

## Old Director Settings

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

## Local Editing Trial

On a Mac or Windows desktop with the trial enabled, sign in locally and open a new blank document in TextEdit or Notepad. Press **⌘⌥⇧F9** on Mac or **Ctrl+Alt+Shift+F9** on Windows. Review the permissions, choose **Trust This App**, return to the blank document and press the shortcut again. The microphone listens locally for up to a minute. Wait for each edit before speaking again. Sustained sound while Director is working can stop the session. Overlapping speech is discarded. Press **Esc** to stop, or use the same modifiers with **F10** to revoke trust. Locking the computer or quitting ends trust.

Try “Director, type Red, Blue, Green on separate lines.” Then say “Director, move Green to the top” or “Director, undo that.” Keep the same document in front. Start a fresh session if you switch windows.

### Optional Corrections, Notes and Research

Select **Allow Corrections, Notes and Research** during setup to enable these commands. The trial does not identify speakers. Anyone nearby can issue a command while the microphone is on.

- Within eight seconds after a directed edit, try “Actually, change Blue to Navy.” Only one correction can follow each edit. Without “Director,” replacements are limited to the 16 basic HTML color names and your local vocabulary. Set `CODEWRENCH_EDITOR_WORDS` before launching the desktop app to add up to 64 comma-separated English words of up to 32 letters each.
- Say “Director, save note Color List” and then “Director, show saved note.” Notes are local plain text files. Use letters, numbers and spaces in a new name each time. Existing files stay intact.
- In a fresh blank document, say “Director, load note Color List” or “Director, research” and the name of a site. Voice loading only accepts the most recent note saved under the current trust grant. Its name and contents must still match. Research inserts public page details. The permission window names the two sites that work.
- Say “Director, open”, the name of one of those sites and “website” to open it in your browser. Opening a site or showing a saved note ends the editing session.
