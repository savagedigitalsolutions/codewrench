// Archives or unpins the threads listed by scripts/tidy-threads-report.mjs, through the server.
//
// Every thread gets the app's own `thread.archive` or `thread.unpin` command over the same
// connection the web client uses, so the server applies its usual checks (a thread that is still
// working is refused) and every open window sees the change. The database is never written here.
//
//   CODEWRENCH_TOKEN=<token> node scripts/tidy-threads-apply.mjs <ids.json> <archive|unpin> \
//     --origin http://127.0.0.1:<port> [--batch 50] [--pause-seconds 5] [--apply]
//
// Without --apply nothing is sent: it prints what it would do. The token is an access token from
// `t3 auth session issue --token-only`; it is read from the environment and never printed.

import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeTimersPromises from "node:timers/promises";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { RpcClient, RpcSerialization } from "effect/unstable/rpc";
import { Socket } from "effect/unstable/socket";

import {
  CommandId,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  WsRpcGroup,
} from "../packages/contracts/src/index.ts";

const COMMAND_TYPE = { archive: "thread.archive", unpin: "thread.unpin" };

const fail = (message) => {
  console.error(`tidy-threads-apply: ${message}`);
  process.exit(1);
};
const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? undefined : (args[index + 1] ?? fail(`--${name} needs a value`));
};
const wholeNumber = (name, fallback, min) => {
  const value = Number(option(name) ?? fallback);
  if (!Number.isInteger(value) || value < min) fail(`--${name} must be a whole number >= ${min}`);
  return value;
};

const [idsFile, action] = args;
const commandType = COMMAND_TYPE[action];
if (idsFile === undefined || commandType === undefined) {
  fail(
    "usage: <ids.json> <archive|unpin> --origin <server url> [--batch 50] [--pause-seconds 5] [--apply]",
  );
}
const apply = args.includes("--apply");
if (apply && args.includes("--dry-run")) fail("choose --dry-run or --apply, not both");
const batchSize = wholeNumber("batch", 50, 1);
const pauseSeconds = wholeNumber("pause-seconds", 5, 0);

const parsed = JSON.parse(NodeFS.readFileSync(idsFile, "utf8"));
if (!Array.isArray(parsed) || parsed.some((id) => typeof id !== "string" || id.trim() === "")) {
  fail(`${idsFile} must be a JSON array of thread ids`);
}
const threadIds = [...new Set(parsed)];
const batches = [];
for (let index = 0; index < threadIds.length; index += batchSize) {
  batches.push(threadIds.slice(index, index + batchSize));
}

if (!apply) {
  console.log(
    `Dry run: would send ${commandType} for ${threadIds.length} thread(s) in ${batches.length} batch(es) of up to ${batchSize}, pausing ${pauseSeconds}s between batches. Nothing was sent. Add --apply to do it.`,
  );
  process.exit(0);
}

const origin = option("origin") ?? fail("--origin <server url> is required with --apply");
const token = process.env.CODEWRENCH_TOKEN;
if (token === undefined || token.trim() === "") {
  fail("set CODEWRENCH_TOKEN to an access token for the server");
}

const ticketResponse = await fetch(new URL("/api/auth/websocket-ticket", origin), {
  method: "POST",
  headers: {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    [ORCHESTRATION_PROTOCOL_HEADER]: String(ORCHESTRATION_PROTOCOL_VERSION),
  },
}).catch(() => fail(`could not reach the server at ${origin}`));
if (!ticketResponse.ok) fail(`the server refused the token (HTTP ${ticketResponse.status})`);
const { ticket } = await ticketResponse.json();
if (typeof ticket !== "string") fail("the server returned no connection ticket");

const socketUrl = new URL("/ws", origin);
socketUrl.protocol = socketUrl.protocol === "https:" ? "wss:" : "ws:";
socketUrl.searchParams.set("orchestrationProtocol", String(ORCHESTRATION_PROTOCOL_VERSION));
socketUrl.searchParams.set("wsTicket", ticket);
const protocol = RpcClient.layerProtocolSocket().pipe(
  Layer.provide(
    Socket.layerWebSocket(socketUrl.toString()).pipe(
      Layer.provide(Socket.layerWebSocketConstructorGlobal),
    ),
  ),
  Layer.provide(RpcSerialization.layerJson),
);

const refused = [];
let done = 0;
const program = Effect.gen(function* () {
  const client = yield* RpcClient.make(WsRpcGroup);
  for (const [index, batch] of batches.entries()) {
    for (const threadId of batch) {
      const exit = yield* Effect.exit(
        client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
          type: commandType,
          commandId: CommandId.make(NodeCrypto.randomUUID()),
          threadId: ThreadId.make(threadId),
        }),
      );
      if (Exit.isSuccess(exit)) done += 1;
      else refused.push({ threadId, reason: Cause.pretty(exit.cause).split("\n")[0] });
    }
    console.log(
      `Batch ${index + 1} of ${batches.length}: ${done} done, ${refused.length} refused so far.`,
    );
    if (index < batches.length - 1 && pauseSeconds > 0) {
      yield* Effect.promise(() => NodeTimersPromises.setTimeout(pauseSeconds * 1000));
    }
  }
});
await Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(protocol)));

console.log(
  JSON.stringify({ action, requested: threadIds.length, done, refused: refused.length }, null, 2),
);
for (const entry of refused) console.log(`refused ${entry.threadId}: ${entry.reason}`);
process.exit(refused.length === 0 ? 0 : 2);
