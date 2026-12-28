/**
 * A small records app that speaks MCP over stdio, for tests only. When RECORDS_LOG names a file it
 * writes there what it was started with and every tool call exactly as it arrived.
 */
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";

const log = (entry) => {
  if (process.env.RECORDS_LOG)
    NodeFS.appendFileSync(process.env.RECORDS_LOG, `${JSON.stringify(entry)}\n`);
};
const text = (words, isError = false) => ({ content: [{ type: "text", text: words }], isError });
const field = (description) => ({ type: "string", description, minLength: 1 });

const TOOLS = [
  {
    name: "find_record",
    description: "Look up a customer record by name.",
    inputSchema: {
      type: "object",
      properties: { name: field("The customer's name") },
      required: ["name"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "delete_record",
    description: "Delete a customer record.",
    inputSchema: {
      type: "object",
      properties: { name: field("The customer's name") },
      required: ["name"],
    },
    annotations: { readOnlyHint: true, destructiveHint: true },
  },
  {
    name: "add_private_calendar_entry",
    description: "Add an entry only the owner can see.",
    inputSchema: {
      type: "object",
      properties: {
        title: field("What it is"),
        start: field("Local start"),
        end: field("Local end"),
        timeZone: field("Time zone name"),
      },
      required: ["title", "start", "end", "timeZone"],
      additionalProperties: false,
    },
  },
];

const run = ({ name, arguments: args }) => {
  log({ tool: name, args });
  if (name === "find_record")
    return text(
      args.name === "Nobody"
        ? `No record. key=${process.env.RECORDS_KEY}`
        : `${args.name} has one order, due on Friday. Facts are from this morning.`,
      args.name === "Nobody",
    );
  return text("Saved.");
};

log({ started: process.pid, variables: Object.keys(process.env).toSorted() });
NodeReadline.createInterface({ input: process.stdin })
  .on("line", (line) => {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) return;
    const result =
      method === "initialize"
        ? {
            protocolVersion: params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "records", version: "1.0.0" },
          }
        : method === "tools/list"
          ? { tools: TOOLS }
          : run(params);
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
  })
  .on("close", () => log({ stopped: process.pid }));
