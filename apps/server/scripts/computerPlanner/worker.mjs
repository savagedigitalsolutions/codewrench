// Sends planner requests from the machine that hosts the model, so the times leave out the network
// between it and the runner. Reads one JSON job per line and writes one JSON result per line. A job
// with `bodies` instead of `body` sends them all at the same moment and comes back with `answers`.
// A job with `first` has that request answered before its time starts. `spareSlots` is how many slots a job has to leave free for other work before it is sent.
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";

const {
  servers,
  perServer,
  timeoutMs,
  background,
  spareSlots = 0,
} = JSON.parse(process.env.PLANNER_WORKER ?? "{}");
const queue = [];
const inFlight = new Map(servers.map((server) => [server, 0]));
let closed = false;

const readSlots = async (server) => {
  try {
    const response = await fetch(`${server}/slots`, { signal: AbortSignal.timeout(2_000) });
    return await response.json();
  } catch {
    return null;
  }
};
const countBusy = (slots) => slots?.filter((slot) => slot.is_processing).length ?? null;
const busySlots = async (server) => countBusy(await readSlots(server));

/** Holds a job back until enough slots are free and the server is there, so real work goes first. */
const waitForSlots = async (server, needed) => {
  const start = performance.now();
  for (;;) {
    const slots = await readSlots(server);
    if (slots !== null && countBusy(slots) + needed <= slots.length) break;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  return Math.round(performance.now() - start);
};
const systemLoad = () => Number(NodeFS.readFileSync("/proc/loadavg", "utf8").split(" ")[0]);

const post = async (server, body, signal) => {
  const response = await fetch(`${server}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) throw new Error(`status ${response.status}`);
  return response.json();
};

const ask = async (server, body) => {
  const start = performance.now();
  const answer = {};
  try {
    const reply = await post(server, body, AbortSignal.timeout(timeoutMs));
    answer.content = reply.choices?.[0]?.message?.content ?? null;
    // Two answers to one request, each with the chances of its tokens.
    if (reply.choices?.length > 0) {
      answer.choices = reply.choices.map((choice) => ({
        content: choice.message?.content ?? null,
        chances: (choice.logprobs?.content ?? []).map((entry) => ({
          token: entry.token,
          logprob: entry.logprob,
          top_logprobs: (entry.top_logprobs ?? []).map(({ token, logprob }) => ({
            token,
            logprob,
          })),
        })),
      }));
    }
    answer.promptTokens = reply.usage?.prompt_tokens;
    answer.cachedTokens = reply.timings?.cache_n;
    answer.answerTokens = reply.usage?.completion_tokens;
  } catch (error) {
    answer.content = null;
    answer.error = error.name === "TimeoutError" ? "timeout" : String(error.message);
  }
  answer.ms = Math.round(performance.now() - start);
  return answer;
};

const run = async (server, job) => {
  const bodies = job.bodies ?? [job.body];
  // A request for two answers takes two slots.
  const slots = bodies.reduce((total, body) => total + (body.n ?? 1), 0);
  const heldBackMs = await waitForSlots(server, slots + spareSlots);
  const before = await busySlots(server);
  const mine = inFlight.get(server);
  inFlight.set(server, mine + slots);
  const load = systemLoad();
  const first = job.first === undefined ? undefined : await ask(server, job.first);
  const answers = await Promise.all(bodies.map((body) => ask(server, body)));
  const result = {
    id: job.id,
    server,
    load,
    heldBackMs,
    ...(first === undefined
      ? {}
      : { firstMs: first.ms, ...(first.error === undefined ? {} : { firstError: first.error }) }),
    ...(job.bodies === undefined
      ? answers[0]
      : { answers, ms: Math.max(...answers.map((answer) => answer.ms)) }),
  };
  inFlight.set(server, inFlight.get(server) - slots);
  // Slots busy with something other than this runner's own requests, before or after this one.
  const after = await busySlots(server);
  result.otherBusy =
    before === null || after === null
      ? null
      : Math.max(0, before - mine, after - inFlight.get(server));
  process.stdout.write(`${JSON.stringify(result)}\n`);
};

const lane = async (server) => {
  for (;;) {
    const job = queue.shift();
    if (job !== undefined) await run(server, job);
    else if (closed) return;
    else await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

// Stand-in for other jobs on the same server: ordinary writing requests, one after another.
const stop = new AbortController();
const keepBusy = async (server, stream) => {
  for (let round = 0; !stop.signal.aborted; round += 1) {
    const notes = `Note ${stream}.${round}: the crew meets at the north door and loads in. `.repeat(
      80,
    );
    const body = {
      model: "qwen4-35b-a3b",
      max_tokens: 300,
      chat_template_kwargs: { enable_thinking: false },
      messages: [{ role: "user", content: `${notes}\nWrite a 200 word summary of these notes.` }],
    };
    await post(server, body, stop.signal).catch(
      () => new Promise((resolve) => setTimeout(resolve, 500)),
    );
  }
};
for (const server of servers) {
  for (let stream = 0; stream < background; stream += 1) void keepBusy(server, stream);
}

NodeReadline.createInterface({ input: process.stdin })
  .on("line", (line) => queue.push(JSON.parse(line)))
  .on("close", () => {
    closed = true;
  });
await Promise.all(
  servers.flatMap((server) => Array.from({ length: perServer }, () => lane(server))),
);
stop.abort();
