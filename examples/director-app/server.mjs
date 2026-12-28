#!/usr/bin/env node
/**
 * A small app the Director can use on a call. It is a Model Context Protocol server over stdio: one JSON message on
 * each line, in on stdin and out on stdout. It needs only Node, and every record in it is made up.
 *
 *   look_up_customer            reads, so the Director may use it during a call
 *   add_private_calendar_entry  the one kind of change a call can make, after "Director, confirm"
 *
 * Calendar entries are kept in the file named by CALENDAR_FILE. Without it they last until the app is closed.
 */
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";

const CUSTOMERS = [
  {
    name: "Jordan Rivera",
    company: "Northwind Garden Supply",
    status: "active",
    openOrders: 2,
    nextVisit: "Thursday, March 4 at 10 AM",
  },
  {
    name: "Jordan Ellis",
    company: "Harbor Street Books",
    status: "active",
    openOrders: 0,
    nextVisit: null,
  },
  {
    name: "Priya Shah",
    company: "Lakeside Bakery",
    status: "on hold",
    openOrders: 1,
    nextVisit: "Monday, March 8 at 2:30 PM",
  },
];

const TOOLS = [
  {
    name: "look_up_customer",
    title: "Look Up a Customer",
    description:
      "Find a customer by name. Gives their company, status, open orders and next visit.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "The customer's full name, or part of it" },
      },
      required: ["name"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    // The Director recognises this tool by its exact name and exactly these four text fields. Any other field, or any
    // other rule in the schema, makes it an ordinary tool that changes something, which a call never runs.
    name: "add_private_calendar_entry",
    title: "Add a Private Calendar Entry",
    description: "Add an entry to your own calendar. Nobody is invited.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "What the entry is called" },
        start: { type: "string", description: "Local start time, as YYYY-MM-DDTHH:MM" },
        end: { type: "string", description: "Local end time, as YYYY-MM-DDTHH:MM" },
        timeZone: { type: "string", description: "Time zone name, such as America/Chicago" },
      },
      required: ["title", "start", "end", "timeZone"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
];

const told = (text) => ({ content: [{ type: "text", text }] });
const refused = (text) => ({ ...told(text), isError: true });

/** Whole sentences, not labels and values: the answer is going to be heard, not read. */
const inWords = ({ name, company, status, openOrders, nextVisit }) =>
  [
    `${name} is with ${company}.`,
    `The account is ${status}, with ${openOrders} open ${openOrders === 1 ? "order" : "orders"}.`,
    nextVisit ? `The next visit is ${nextVisit}.` : "No visit is booked.",
  ].join(" ");

const lookUpCustomer = ({ name }) => {
  const words = name.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return refused("A name is needed.");
  const found = CUSTOMERS.filter((customer) =>
    words.every((word) => customer.name.toLowerCase().includes(word)),
  );
  if (found.length === 0) return told(`No customer matches ${name}.`);
  return told(found.map(inWords).join("\n"));
};

const calendarFile = process.env.CALENDAR_FILE;
let entries = [];
// Read again for each save, because a coding agent may have its own copy of this app open on the same file. There is
// no lock: two saves at the very same moment keep only one. A real calendar should do better.
const savedEntries = () => {
  if (!calendarFile) return entries;
  return NodeFS.existsSync(calendarFile)
    ? JSON.parse(NodeFS.readFileSync(calendarFile, "utf8"))
    : [];
};

const isLocalTime = (value) => {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return false;
  const time = new Date(`${value}Z`);
  return !Number.isNaN(time.getTime()) && time.toISOString().startsWith(value);
};

const isTimeZone = (value) => {
  try {
    return Boolean(new Intl.DateTimeFormat("en-US", { timeZone: value }));
  } catch {
    return false;
  }
};

const addPrivateCalendarEntry = ({ title, start, end, timeZone }) => {
  if (!title.trim()) return refused("Not saved. The entry needs a title.");
  if (!isLocalTime(start) || !isLocalTime(end)) {
    return refused("Not saved. Times must look like 2027-03-04T10:00.");
  }
  if (end <= start) return refused("Not saved. The end must be after the start.");
  if (!isTimeZone(timeZone)) return refused("Not saved. That time zone is not known.");

  try {
    const saved = savedEntries();
    // If an answer is lost on the way back, the Director can offer to send the same entry once more. The same four
    // values are therefore the same entry, never a second one.
    const same = saved.some(
      (entry) =>
        entry.title === title &&
        entry.start === start &&
        entry.end === end &&
        entry.timeZone === timeZone,
    );
    if (same) return told("Saved. This entry was already on your calendar.");
    entries = [...saved, { title, start, end, timeZone }];
    if (calendarFile) {
      // Written beside the old file and then moved over it, so a stop half way never leaves half a calendar.
      const fresh = `${calendarFile}.${process.pid}`;
      NodeFS.writeFileSync(fresh, `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600 });
      NodeFS.renameSync(fresh, calendarFile);
    }
  } catch {
    return refused("Not saved. The calendar file could not be read or written.");
  }
  return told("Saved.");
};

const RUN = {
  look_up_customer: lookUpCustomer,
  add_private_calendar_entry: addPrivateCalendarEntry,
};

/** Every field in both tools is required text, so one check covers them. */
const wrongArguments = (tool, args) => {
  const { properties, required } = tool.inputSchema;
  const unknown = Object.keys(args).find((key) => !Object.hasOwn(properties, key));
  if (unknown !== undefined) return `There is no field called ${unknown}.`;
  const missing = required.find((key) => typeof args[key] !== "string");
  return missing ? `The field ${missing} must be text.` : null;
};

class RequestError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const KNOWN_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

const handle = (method, params) => {
  switch (method) {
    case "initialize":
      return {
        protocolVersion: KNOWN_VERSIONS.includes(params.protocolVersion)
          ? params.protocolVersion
          : KNOWN_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "director-example-app", version: "1.0.0" },
      };
    case "ping":
      return {};
    case "tools/list":
      return { tools: TOOLS };
    case "tools/call": {
      const tool = TOOLS.find(({ name }) => name === params.name);
      if (!tool) throw new RequestError(-32602, "Unknown tool.");
      const args = params.arguments ?? {};
      if (!isObject(args)) throw new RequestError(-32602, "The arguments must be an object.");
      const wrong = wrongArguments(tool, args);
      return wrong ? refused(wrong) : RUN[tool.name](args);
    }
    default:
      throw new RequestError(-32601, "Unknown method.");
  }
};

// Only messages may go to stdout. Anything else the app has to say belongs on stderr.
const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

NodeReadline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    send({ id: null, error: { code: -32700, message: "That was not JSON." } });
    return;
  }
  if (!isObject(message) || typeof message.method !== "string") {
    send({ id: null, error: { code: -32600, message: "That was not a request." } });
    return;
  }
  // A message without an id is a notice, and notices are never answered.
  if (message.id === undefined) return;
  try {
    send({
      id: message.id,
      result: handle(message.method, isObject(message.params) ? message.params : {}),
    });
  } catch (error) {
    const known = error instanceof RequestError;
    send({
      id: message.id,
      error: {
        code: known ? error.code : -32603,
        message: known ? error.message : "Something went wrong in the app.",
      },
    });
  }
});
