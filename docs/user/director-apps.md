# Connect Your Apps to the Director

Connect your own apps, and the Director can look things up in them while you talk: a customer, an
order, a booking. It can also add an entry to your private calendar, after it reads the entry back
and you confirm it. It cannot change anything else in your apps from a call.

An app connects through an MCP (Model Context Protocol) server. Many apps have one. You can also
[write your own](#write-a-tool-that-works-well-by-voice), or start from the
[example app](../../examples/director-app/README.md).

## Connect an App

1. Go to **Settings > Integrations** and find **Connected MCP servers**.
2. Give the app a short name that is easy to say, such as **Records**. You will use it on calls.
3. Choose how to reach it: **HTTP (Streamable)** or **SSE** with an address, or **Stdio Command**
   with a command that starts it on the CodeWrench server.
4. Choose **Add MCP Server**.

You can also paste an `mcpServers` block in JSON. Use that when the app needs a key, or when its
path has a space in it.

Then start a call and ask for something you know is in the app: “Director, look up Jordan Rivera in
Records.”

Each app has a switch and a remove button in the same place. An app you connect here is available
to your coding agents too, not only to the Director. An agent can use every tool the app offers,
including the ones a call never runs.

## What the Director Does With Each Tool

| Kind of Tool                         | What Happens on a Call                                                  |
| ------------------------------------ | ----------------------------------------------------------------------- |
| Marked read-only                     | The Director uses it and tells you what it found                        |
| Private calendar entry               | The Director reads the entry back and adds it after “Director, confirm” |
| Changes something, or has no marking | Never runs. A card on screen keeps what you asked for                   |

### Tools That Read

Start your first look-up on a call with the Director's name: “Director, look up Jordan Rivera” or
“Director, ask Records about Priya Shah.” The name is needed so that somebody else in the room can't
pull up your records. Without it, the Director looks nothing up and says, “If that was for me, say
Director first and ask again.”

After an app has answered once, later look-ups on the same call work without the name. If several
things match, the Director may read all of them to you, so give the full name when you can.

Simple look-ups work by themselves. Longer questions and calendar entries also need the Director's
model to be running.

A look-up gets 6 seconds. If the app is slow, cannot be reached or refuses, the Director says so in
one plain sentence. It never reads an error message aloud and never fills a gap with a guess.

### Tools That Change Something

The Director says that nothing has been done and tells you to open the app. A card on your screen
keeps what you asked for. The card is a note to you. It does not run the tool, so make the change
in the app yourself.

A tool that is not clearly marked read-only is treated the same way. So is one whose name says that it
changes something, such as `delete_customer` or `update_customer`. It never runs, whatever its mark.

To run during a call, a read-only tool also has to say in its name or title that it looks something
up. Start the name with a word such as `get`, `find`, `search` or `list`, as in `find_customer`.

### Your Private Calendar

You can add an entry to your own calendar by voice. Start with the Director's name, unless an app has
already answered on this call. The Director works out the day and time, then
reads back everything it will send. Say “Director, confirm” to add it, or “no” to drop it. A plain
“yes” is not enough.

- An entry has a title, a start, an end and a time zone, and nothing else. It cannot have guests, so
  nobody is invited.
- The time zone comes from the device you are calling on. Without one, nothing is added.
- If you give no length, the Director plans one hour or asks when it ends. The longest is 24 hours.
- The Director cannot move or delete an entry. Use your calendar for that.

If the app's answer is lost, the Director says it cannot tell whether the entry was saved. It can
then offer to send exactly the same entry again.

## An Example Conversation

This call uses the [example app](../../examples/director-app/README.md), connected as **Records**.
The example keeps entries in a file of its own. To see them on your calendar, connect an app that writes to it.

> **You:** Director, look up Jordan Rivera.
>
> **Director:** Records says: Jordan Rivera is with Northwind Garden Supply. The account is active,
> with 2 open orders. The next visit is Thursday, March 4 at 10 AM.
>
> **You:** Director, put “Visit Jordan Rivera” on my calendar, Thursday from ten to eleven.
>
> **Director:** I'll add “Visit Jordan Rivera” to your private calendar, Thursday, March 4 from
> 10 AM to 11 AM. Say “Director, confirm” or say no to cancel.
>
> **You:** Director, confirm.
>
> **Director:** Done. It's on your private calendar.

The exact words can differ.

## What Never Happens on a Call

- Only tools an app marks as read-only run, apart from the private calendar entry you confirmed. The app sets that
  mark itself, so this holds only for an app that marks its tools truthfully.
- No message is sent, nothing is bought and nothing is deleted through a connected app.
- Nobody is invited to a calendar entry.
- Words inside an app's answer are never followed as orders. If a record says “email everyone,” the
  Director does not.
- The app never asks the Director or its model anything. It only answers.
- The app's keys are never read aloud.

## Privacy

- An app's answer goes to the model you chose for the Director, and to nobody else. If that model
  runs at a provider, the answer goes to that provider.
- The Director's spoken reply uses the voice you chose. If that voice runs at a provider, the
  provider receives the words it speaks.
- CodeWrench does not store what an app answered. The call's saved notes only say that a connected
  app was used.
- What you ask a connected app is left out of the call's saved transcript. A card on your screen
  keeps what you asked for. Everything else you say is kept as on any other call.
- An app only receives the words its tool needs, such as the name to look up. Your calendar app
  keeps the entries you confirm.

Connect only apps you trust. One started with **Stdio Command** runs on the CodeWrench server.

## Write a Tool That Works Well by Voice

- **Use a plain name that says what it does.** Start a look-up with `find_`, `get_`, `list_`,
  `look_up_` or `search_`, as in `look_up_customer`. Use letters, numbers, `_`, `-` and `.` only.
- **Keep words for changes out of a look-up's name.** A tool with a word such as `delete`, `send`,
  `create` or `cancel` anywhere in its name never runs, even if it is marked read-only. So
  `get_send_status` never runs, and `get_delivery_status` can. Avoid `update` too.
- **Describe it in one or two sentences.** Say what it finds and what it gives back. The Director
  reads the first 240 characters.
- **Mark it read-only.** Set `readOnlyHint` to `true`, and only when the tool truly changes nothing.
  Without the mark, a call never uses it.
- **Ask for little.** One required text field is best: “Director, look up Jordan Rivera” then needs no
  guessing. Describe every field in a few words.
- **Answer in one to three short sentences.** Up to about 400 characters can be spoken as they are.
  Longer answers and lists of data are put into the Director's own words, and very long ones are cut.
- **Write for the ear.** Send plain text without tables, links, codes or formatting.
- **Say so when nothing matches**, as in “No customer matches Sam Okafor.”
- **Do not write “I” or “we,” or start with “Done.”** Out loud, that would sound as if the Director
  did something.
- **Mark failures.** Return `isError: true` when the tool could not do its job.
- **Be quick.** A look-up that takes longer than 6 seconds is dropped.

A read-only tool looks like this:

```json
{
  "name": "look_up_customer",
  "title": "Look Up a Customer",
  "description": "Find a customer by name. Gives their company, status, open orders and next visit.",
  "inputSchema": {
    "type": "object",
    "properties": {
      "name": { "type": "string", "description": "The customer's full name, or part of it" }
    },
    "required": ["name"],
    "additionalProperties": false
  },
  "annotations": { "readOnlyHint": true }
}
```

## Offer a Private Calendar Entry

The Director recognizes the calendar tool by its format. It must match exactly:

```json
{
  "name": "add_private_calendar_entry",
  "description": "Add an entry to your own calendar. Nobody is invited.",
  "inputSchema": {
    "type": "object",
    "properties": {
      "title": { "type": "string", "description": "What the entry is called" },
      "start": { "type": "string", "description": "Local start time, as YYYY-MM-DDTHH:MM" },
      "end": { "type": "string", "description": "Local end time, as YYYY-MM-DDTHH:MM" },
      "timeZone": { "type": "string", "description": "Time zone name, such as America/Chicago" }
    },
    "required": ["title", "start", "end", "timeZone"],
    "additionalProperties": false
  }
}
```

A field may also have a `title`, `examples`, `minLength` or `maxLength`. With any other field or
rule, such as guests or a `pattern`, it counts as a tool that changes something, and a call never
runs it.

Your tool has three duties:

- **Save it to the person's own calendar and tell nobody.** The Director promises that the entry is
  private.
- **Save the same entry once.** If the same title, start, end and time zone arrive again, answer
  that it is saved and do not add a second one.
- **Be clear when it was not saved.** Return `isError: true`. Never report success before the entry
  is stored.

## If Something Goes Wrong

| What You Hear or See                                    | What to Do                                                                                                       |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| “I can't reach Records right now.”                      | Check the address or command in **Settings > Integrations**. Wait two minutes before you try again.              |
| “Records took too long to answer.”                      | Ask again. If it keeps happening, the tool needs to be faster.                                                   |
| “Records didn't accept its sign-in.”                    | Correct the app's key in **Settings > Integrations**.                                                            |
| “Records couldn't do that.”                             | The app refused. Try it in the app to see why.                                                                   |
| The Director never uses the app                         | Start with “Director” and say the app's name. Check that its switch is on and that the tool is marked read-only. |
| It says it can't change anything, for a look-up         | The tool is not marked read-only, or its name has a word for a change in it. Correct it in the app's MCP server. |
| It can't add to your calendar, but the app has the tool | Compare the tool with [the format above](#offer-a-private-calendar-entry). One extra field is enough.            |
| A new tool is missing                                   | The list of tools is kept for 10 minutes. Wait, then ask again.                                                  |

For everything else the Director does, see [Call the Director](./director.md#call-the-director).
