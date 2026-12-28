# Example App for the Director

A small app the [Director](../../docs/user/director-apps.md) can use on a call. It is an MCP server
in one file, needs only Node 22 or later, and has nothing to install. The customers in it are made up.

| Tool                         | What It Does                                                             |
| ---------------------------- | ------------------------------------------------------------------------ |
| `look_up_customer`           | Finds a customer by name. Read-only, so the Director uses it on a call   |
| `add_private_calendar_entry` | Saves a calendar entry, after the Director reads it back and you confirm |

## Try It

1. In CodeWrench, open **Settings > Integrations** and paste this block. Use the full path to your
   copy of the file:

   ```json
   {
     "mcpServers": {
       "Records": {
         "command": "node",
         "args": ["/path/to/examples/director-app/server.mjs"],
         "env": { "CALENDAR_FILE": "/path/to/calendar.json" }
       }
     }
   }
   ```

2. Call the Director and say “Director, look up Jordan Rivera.”
3. Say “Put lunch on my calendar tomorrow at noon.” Listen to the entry, then say “Director,
   confirm.”
4. Open the calendar file. The entry is there once.

The app runs on the CodeWrench server, so both paths are paths on that computer. Without
`CALENDAR_FILE`, entries are forgotten when the app closes.

## Make It Yours

- Replace `CUSTOMERS` and `lookUpCustomer` with a look-up in your own system.
- Keep `add_private_calendar_entry` exactly as it is listed, and change only where
  `addPrivateCalendarEntry` saves. Keep the check that stops the same entry from being saved twice.
- Write only messages to stdout. Use stderr for anything else.

[Connect Your Apps to the Director](../../docs/user/director-apps.md) explains how to name, describe
and mark a tool so it works well by voice.

## Test It

```sh
node --test examples/director-app/server.test.mjs
```

The test starts the app and sends it the same messages CodeWrench would.
