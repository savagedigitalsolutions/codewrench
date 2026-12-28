// Starts the app the way CodeWrench does and speaks real JSON-RPC to it: node --test examples/director-app/server.test.mjs
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

const SERVER = NodeURL.fileURLToPath(new URL("./server.mjs", import.meta.url));
const ENTRY = {
  title: "Dentist",
  start: "2027-03-04T10:00",
  end: "2027-03-04T11:00",
  timeZone: "America/Chicago",
};

const start = async (t, env = {}) => {
  const child = NodeChildProcess.spawn(process.execPath, [SERVER], {
    env: { PATH: process.env.PATH, ...env },
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(async () => {
    const closed = NodeEvents.once(child, "exit");
    child.stdin.end();
    // The app closes by itself once nobody is talking to it.
    NodeAssert.deepEqual(await closed, [0, null]);
  });
  const lines = NodeReadline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  const write = (text) => child.stdin.write(`${text}\n`);
  const read = async () => JSON.parse((await lines.next()).value);
  const request = async (method, params) => {
    id += 1;
    write(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    const answer = await read();
    NodeAssert.equal(answer.jsonrpc, "2.0");
    NodeAssert.equal(answer.id, id);
    return answer;
  };
  const call = async (name, args) =>
    (await request("tools/call", { name, arguments: args })).result;
  const hello = await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "1.0.0" },
  });
  write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
  return { call, hello: hello.result, read, request, write };
};

const textOf = (result) => result.content.map(({ text }) => text).join("\n");

NodeTest.test("says hello, and never answers a notice", async (t) => {
  const app = await start(t);
  NodeAssert.equal(app.hello.protocolVersion, "2025-06-18");
  NodeAssert.deepEqual(app.hello.capabilities, { tools: {} });
  // The next line out answers this ping, so the "initialized" notice before it got no answer.
  NodeAssert.deepEqual((await app.request("ping")).result, {});
});

NodeTest.test("lists one tool that reads and the calendar tool in the exact format", async (t) => {
  const app = await start(t);
  const { tools } = (await app.request("tools/list")).result;
  NodeAssert.deepEqual(
    tools.map(({ name }) => name),
    ["look_up_customer", "add_private_calendar_entry"],
  );
  const [lookUp, calendar] = tools;
  NodeAssert.equal(lookUp.annotations.readOnlyHint, true);
  NodeAssert.deepEqual(lookUp.inputSchema.required, ["name"]);

  const { inputSchema } = calendar;
  NodeAssert.notEqual(calendar.annotations.destructiveHint, true);
  NodeAssert.deepEqual(Object.keys(inputSchema).sort(), [
    "additionalProperties",
    "properties",
    "required",
    "type",
  ]);
  const fields = ["end", "start", "timeZone", "title"];
  NodeAssert.deepEqual(Object.keys(inputSchema.properties).sort(), fields);
  NodeAssert.deepEqual([...inputSchema.required].sort(), fields);
  NodeAssert.ok(
    Object.values(inputSchema.properties).every(
      (field) => field.type === "string" && Object.keys(field).sort().join() === "description,type",
    ),
  );
});

NodeTest.test("finds one customer, several, or none", async (t) => {
  const app = await start(t);
  NodeAssert.equal(
    textOf(await app.call("look_up_customer", { name: "jordan rivera" })),
    "Jordan Rivera is with Northwind Garden Supply. The account is active, with 2 open orders. The next visit is Thursday, March 4 at 10 AM.",
  );
  NodeAssert.equal(
    textOf(await app.call("look_up_customer", { name: "Jordan" })).split("\n").length,
    2,
  );
  const none = await app.call("look_up_customer", { name: "Sam Okafor" });
  NodeAssert.equal(textOf(none), "No customer matches Sam Okafor.");
  NodeAssert.notEqual(none.isError, true);
});

NodeTest.test("saves an entry once, however often the same one arrives", async (t) => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "director-app-"));
  t.after(() => NodeFS.rmSync(folder, { recursive: true, force: true }));
  const file = NodePath.join(folder, "calendar.json");
  const kept = () => JSON.parse(NodeFS.readFileSync(file, "utf8"));

  const first = await start(t, { CALENDAR_FILE: file });
  NodeAssert.equal(textOf(await first.call("add_private_calendar_entry", ENTRY)), "Saved.");
  const again = await first.call("add_private_calendar_entry", ENTRY);
  NodeAssert.notEqual(again.isError, true);
  NodeAssert.deepEqual(kept(), [ENTRY]);

  // A second copy of the app shares the file: it sees the entry, and neither loses the other's.
  const second = await start(t, { CALENDAR_FILE: file });
  await second.call("add_private_calendar_entry", ENTRY);
  NodeAssert.deepEqual(kept(), [ENTRY]);
  await second.call("add_private_calendar_entry", { ...ENTRY, title: "Haircut" });
  await first.call("add_private_calendar_entry", { ...ENTRY, title: "Lunch" });
  NodeAssert.deepEqual(
    kept().map(({ title }) => title),
    ["Dentist", "Haircut", "Lunch"],
  );
});

NodeTest.test("says so when an entry is not saved", async (t) => {
  const app = await start(t, { CALENDAR_FILE: "/dev/null/calendar.json" });
  const refusals = [
    await app.call("add_private_calendar_entry", { ...ENTRY, title: " " }),
    await app.call("add_private_calendar_entry", { ...ENTRY, start: "tomorrow at ten" }),
    await app.call("add_private_calendar_entry", { ...ENTRY, start: "2027-02-30T10:00" }),
    await app.call("add_private_calendar_entry", { ...ENTRY, end: ENTRY.start }),
    await app.call("add_private_calendar_entry", { ...ENTRY, timeZone: "Nowhere/Land" }),
    // Good, but the file cannot be written.
    await app.call("add_private_calendar_entry", ENTRY),
  ];
  NodeAssert.ok(refusals.every((result) => result.isError === true));
  NodeAssert.ok(refusals.every((result) => textOf(result).startsWith("Not saved.")));
});

NodeTest.test("refuses what it does not know and keeps going", async (t) => {
  const app = await start(t);
  NodeAssert.equal(
    (await app.request("tools/call", { name: "delete_customer" })).error.code,
    -32602,
  );
  NodeAssert.equal((await app.request("resources/list")).error.code, -32601);
  NodeAssert.equal((await app.call("look_up_customer", {})).isError, true);
  NodeAssert.equal((await app.call("look_up_customer", { name: 7 })).isError, true);
  NodeAssert.equal(
    (await app.call("add_private_calendar_entry", { ...ENTRY, guests: "a" })).isError,
    true,
  );
  app.write("not json");
  NodeAssert.equal((await app.read()).error.code, -32700);
  app.write("[]");
  NodeAssert.equal((await app.read()).error.code, -32600);
  NodeAssert.deepEqual((await app.request("ping")).result, {});
});
