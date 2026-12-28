import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeTimersPromises from "node:timers/promises";

let dir;
let gateway;
const seen = [];
const running = {};
const heard = [];
const dropped = [];
const LISTENING_MAX = 6;
const UNCLEAR = { text: "", headers: { "X-Unclear": "voice" } };
const WAV = Buffer.concat([Buffer.from("RIFF    WAVE"), Buffer.from([0, 255, 13, 10, 13, 10])]);

async function start(name, { status = 200, delay = 0 } = {}) {
  const server = NodeHttp.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push({ name, ...JSON.parse(body || "{}") });
    const code = typeof status === "function" ? status() : status;
    await NodeTimersPromises.setTimeout(typeof delay === "function" ? delay() : delay);
    if (code !== 200) return res.writeHead(code).end();
    res.writeHead(200, { "X-Voice-Backend": name });
    res.end(name);
  });
  await new Promise((ready) => server.listen(NodePath.join(dir, name), ready));
  running[name] = server;
}
async function startListening(name, { status = 200, delay = 0, text = name, headers = {} } = {}) {
  const server = NodeHttp.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    res.on("close", () => !res.writableFinished && dropped.push(name));
    if (req.method === "POST")
      heard.push({
        name,
        path: req.url,
        type: req.headers["content-type"],
        body,
        ...(req.headers["x-voiceprint"] ? { voiceprint: req.headers["x-voiceprint"] } : {}),
      });
    await NodeTimersPromises.setTimeout(typeof delay === "function" ? delay(body) : delay);
    res.writeHead(status, { "Content-Type": "application/json", ...headers });
    res.end(JSON.stringify({ text: typeof text === "function" ? text(body) : text }));
  });
  await new Promise((ready) => server.listen(NodePath.join(dir, name), ready));
  running[name] = server;
}
async function stop(name) {
  if (!running[name]) return;
  running[name].closeAllConnections();
  await new Promise((done) => running[name].close(done));
  delete running[name];
}
function say(body, path = "/v1/audio/speech") {
  return new Promise((resolve, reject) => {
    const req = NodeHttp.request(
      {
        socketPath: NodePath.join(dir, "gateway"),
        path,
        method: "POST",
        headers: { "Content-Type": "application/json" },
      },
      async (res) => {
        let text = "";
        for await (const chunk of res) text += chunk;
        resolve({ status: res.statusCode, model: res.headers["x-voice-model"], text });
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}
function call(
  path,
  { body, type = "multipart/form-data; boundary=XX", method = "POST", length, voiceprint },
) {
  return new Promise((resolve, reject) => {
    const req = NodeHttp.request(
      {
        socketPath: NodePath.join(dir, "gateway"),
        path,
        method,
        headers: body
          ? {
              "Content-Type": type,
              ...(length ? { "Content-Length": length } : {}),
              ...(voiceprint ? { "X-Voiceprint": voiceprint } : {}),
            }
          : {},
      },
      async (res) => {
        let text = "";
        for await (const chunk of res) text += chunk;
        resolve({ status: res.statusCode, model: res.headers["x-listening-model"], text });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}
const hear = (body = WAV) => call("/v1/audio/transcriptions", { body });
const phonon = (extra) => ({ model: "phonon", voice: "zoey", input: "Hello there.", ...extra });

NodeTest.before(async () => {
  dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "voice-gateway-"));
  gateway = NodeChildProcess.spawn(
    process.execPath,
    [new URL("gateway.mjs", import.meta.url).pathname],
    {
      env: {
        ...process.env,
        CW_VOICE_LISTEN: NodePath.join(dir, "gateway"),
        CW_PHONON_SOCKET: NodePath.join(dir, "phonon"),
        CW_KOKORO_SOCKET: NodePath.join(dir, "kokoro"),
        CW_KOKORO_CPU_PORT: "1",
        CW_LISTENING_SOCKET: NodePath.join(dir, "parakeet"),
        CW_WHISPER_SOCKET: NodePath.join(dir, "whisper"),
        CW_LISTENER_ANSWER_MS: "300",
        CW_LISTENING_WAIT_MS: "4000",
        CW_RESTART_WAIT_MS: "1500",
        CW_PHONON_ANSWER_MS: "400",
        CW_REPLY_MEMORY_MS: "2500",
      },
      stdio: "inherit",
    },
  );
  await NodeTimersPromises.setTimeout(700);
});
NodeTest.after(async () => {
  gateway.kill();
  for (const name of Object.keys(running)) await stop(name);
  await NodeFSP.rm(dir, { recursive: true, force: true });
});
NodeTest.beforeEach(async () => {
  seen.length = 0;
  heard.length = 0;
  dropped.length = 0;
  for (const name of ["parakeet", "whisper"]) if (!running[name]) await startListening(name);
  for (const name of ["phonon", "kokoro"]) if (!running[name]) await start(name);
});

// First, because the gateway remembers when it last did this.
NodeTest.test("speech loads Whisper in the background, once, and never waits for it", async () => {
  await stop("whisper");
  await startListening("whisper", { delay: 1500 });
  const began = performance.now();
  NodeAssert.equal((await say(phonon())).status, 200);
  NodeAssert.ok(performance.now() - began < 1000);
  await say(phonon());
  await NodeTimersPromises.setTimeout(200);
  const asked = heard.filter(({ name }) => name === "whisper");
  NodeAssert.equal(asked.length, 1);
  NodeAssert.equal(asked[0].path, "/v1/audio/transcriptions");
  NodeAssert.ok(asked[0].body.includes("RIFF"));
  await stop("whisper");
});

NodeTest.test("requests the app sends today still reach Kokoro unchanged", async () => {
  const answer = await say({
    model: "kokoro",
    voice: "am_echo",
    input: "Hi",
    response_format: "pcm",
    stream: true,
  });
  NodeAssert.equal(answer.model, "kokoro");
  NodeAssert.deepEqual(seen, [
    {
      name: "kokoro",
      model: "kokoro",
      voice: "am_echo",
      speed: 1,
      response_format: "pcm",
      input: "Hi",
    },
  ]);
});

NodeTest.test(
  "a new reply uses Kokoro when Phonon is down, and stays there after Phonon returns",
  async () => {
    await stop("phonon");
    NodeAssert.equal((await say(phonon({ reply: "r1" }))).model, "kokoro");
    NodeAssert.equal(seen[0].voice, "af_heart");
    await start("phonon");
    NodeAssert.equal((await say(phonon({ reply: "r1" }))).model, "kokoro");
    NodeAssert.equal((await say(phonon({ reply: "r2" }))).model, "phonon");
  },
);

NodeTest.test("a reply that began in Phonon waits for it to restart", async () => {
  NodeAssert.equal((await say(phonon({ reply: "r3" }))).model, "phonon");
  await stop("phonon");
  const later = say(phonon({ reply: "r3" }));
  await NodeTimersPromises.setTimeout(500);
  await start("phonon");
  NodeAssert.equal((await later).model, "phonon");
});

NodeTest.test("it goes quiet rather than change voice when Phonon stays down", async () => {
  await say(phonon({ reply: "r4" }));
  await stop("phonon");
  const answer = await say(phonon({ reply: "r4" }));
  NodeAssert.equal(answer.status, 502);
  NodeAssert.ok(!seen.some((call) => call.name === "kokoro"));
});

NodeTest.test("pieces of one reply sent together all get the same voice", async () => {
  await stop("phonon");
  let calls = 0;
  await start("phonon", { status: () => (++calls === 1 ? 503 : 200), delay: 100 });
  const pieces = await Promise.all([1, 2, 3].map(() => say(phonon({ reply: "r5" }))));
  NodeAssert.deepEqual(
    pieces.map((piece) => piece.model),
    ["kokoro", "kokoro", "kokoro"],
  );
  await stop("phonon");
});

NodeTest.test("when the first piece fails, a waiting piece starts the reply again", async () => {
  await stop("phonon");
  await stop("kokoro");
  const first = say(phonon({ reply: "r6" }));
  NodeAssert.equal((await first).status, 502);
  await start("phonon");
  NodeAssert.equal((await say(phonon({ reply: "r6" }))).model, "phonon");
});

NodeTest.test("a long reply keeps its voice past the memory limit", async () => {
  await stop("phonon");
  await say(phonon({ reply: "r7" }));
  await start("phonon");
  for (let piece = 0; piece < 3; piece++) {
    await NodeTimersPromises.setTimeout(1200);
    NodeAssert.equal((await say(phonon({ reply: "r7" }))).model, "kokoro");
  }
});

NodeTest.test(
  "a Phonon that hangs or refuses the text hands a new reply to Kokoro quickly",
  async () => {
    for (const fault of [{ delay: 3000 }, { status: 400 }]) {
      await stop("phonon");
      await start("phonon", fault);
      const began = Date.now();
      NodeAssert.equal((await say(phonon())).model, "kokoro");
      NodeAssert.ok(Date.now() - began < 1200);
    }
    await stop("phonon");
  },
);

NodeTest.test("with every voice down the answer is 502, as before", async () => {
  await stop("kokoro");
  NodeAssert.equal((await say({ model: "kokoro", input: "Hi" })).status, 502);
});

NodeTest.test("anything outside the contract is refused", async () => {
  for (const bad of [
    phonon({ voice: "af_heart" }),
    phonon({ model: "constructor" }),
    phonon({ model: "kokoro" }),
    phonon({ reply: "no spaces allowed" }),
    phonon({ reply: 7 }),
    phonon({ speed: 3 }),
    phonon({ input: "..." }),
    phonon({ response_format: "mp3" }),
  ])
    NodeAssert.equal((await say(bad)).status, 400, JSON.stringify(bad));
  NodeAssert.equal((await say(phonon(), "/v1/models")).status, 404);
  NodeAssert.equal(seen.length, 0);
});

NodeTest.test("listening goes to Parakeet, byte for byte, and Whisper is left alone", async () => {
  const answer = await hear();
  NodeAssert.deepEqual(answer, {
    status: 200,
    model: "parakeet",
    text: JSON.stringify({ text: "parakeet" }),
  });
  NodeAssert.deepEqual(heard, [
    {
      name: "parakeet",
      path: "/v1/audio/transcriptions",
      type: "multipart/form-data; boundary=XX",
      body: WAV,
    },
  ]);
  NodeAssert.equal(seen.length, 0);
});

NodeTest.test("Whisper gets the same request when Parakeet cannot answer it", async () => {
  // Not running, not a WAV, busy, and hanging.
  for (const fault of [null, { status: 415 }, { status: 503 }, { delay: 5000 }]) {
    await stop("parakeet");
    if (fault) await startListening("parakeet", fault);
    heard.length = 0;
    const began = Date.now();
    NodeAssert.equal((await hear()).model, "whisper", JSON.stringify(fault));
    NodeAssert.ok(Date.now() - began < 1200);
    const asked = heard.find((request) => request.name === "whisper");
    NodeAssert.deepEqual([asked.body, asked.type], [WAV, "multipart/form-data; boundary=XX"]);
  }
  await stop("parakeet");
});

NodeTest.test("a slow Parakeet that finishes before Whisper is still used", async () => {
  await stop("parakeet");
  await stop("whisper");
  await startListening("parakeet", { delay: 600 });
  await startListening("whisper", { delay: 3000 });
  NodeAssert.equal((await hear()).model, "parakeet");
  NodeAssert.equal(heard.length, 2);
  await stop("parakeet");
  await stop("whisper");
});

NodeTest.test("Whisper answers first, and a Parakeet that comes late changes nothing", async () => {
  await stop("parakeet");
  await stop("whisper");
  await startListening("parakeet", { delay: 900 });
  await startListening("whisper", { delay: 100 });
  const answer = await hear();
  NodeAssert.deepEqual([answer.model, answer.text], ["whisper", '{"text":"whisper"}']);
  await NodeTimersPromises.setTimeout(500);
  NodeAssert.ok(dropped.includes("parakeet"));
  await stop("parakeet");
  await startListening("parakeet");
  NodeAssert.equal((await hear()).model, "parakeet");
});

NodeTest.test("a voice that gave Parakeet no words goes to Whisper", async () => {
  await stop("parakeet");
  await startListening("parakeet", UNCLEAR);
  NodeAssert.deepEqual(await hear(), {
    status: 200,
    model: "whisper",
    text: '{"text":"whisper"}',
  });
  // The same when Parakeet says so only after Whisper was asked.
  await stop("parakeet");
  await stop("whisper");
  await startListening("parakeet", { ...UNCLEAR, delay: 600 });
  await startListening("whisper", { delay: 400 });
  NodeAssert.equal((await hear()).model, "whisper");
  // Whisper cannot help either: no words, and no error for the caller.
  await stop("whisper");
  NodeAssert.deepEqual(await hear(), { status: 200, model: "parakeet", text: '{"text":""}' });
  await stop("parakeet");
});

NodeTest.test("no voice at all is an answer, and Whisper is not asked", async () => {
  await stop("parakeet");
  await startListening("parakeet", { text: "" });
  NodeAssert.deepEqual(await hear(), { status: 200, model: "parakeet", text: '{"text":""}' });
  NodeAssert.equal(heard.length, 1);
  await stop("parakeet");
});

NodeTest.test("callers at the same time each get their own words", async () => {
  await stop("parakeet");
  // The first to ask is the last to be answered, well inside the 300 ms the gateway waits.
  await startListening("parakeet", { text: String, delay: (body) => 100 - 50 * Number(body) });
  const answers = await Promise.all(["0", "1", "2"].map((words) => hear(Buffer.from(words))));
  NodeAssert.deepEqual(
    answers.map(({ text }) => JSON.parse(text).text),
    ["0", "1", "2"],
  );
  await stop("parakeet");
});

NodeTest.test("a caller who leaves stops the work and gives the place back", async () => {
  await stop("parakeet");
  await startListening("parakeet", { delay: 700 });
  for (let round = 0; round < 2; round++) {
    const callers = Array.from({ length: LISTENING_MAX }, () => {
      const req = NodeHttp.request({
        socketPath: NodePath.join(dir, "gateway"),
        path: "/v1/audio/transcriptions",
        method: "POST",
      });
      req.on("error", () => {});
      req.end(WAV);
      return req;
    });
    await NodeTimersPromises.setTimeout(200);
    NodeAssert.equal((await hear()).status, 503);
    // The other kind of question has places of its own.
    const turn = call("/v1/turn-end", { body: Buffer.alloc(8) });
    for (const req of callers) req.destroy();
    NodeAssert.equal((await turn).status, 200);
  }
  NodeAssert.equal(dropped.filter((name) => name === "parakeet").length, LISTENING_MAX * 2);
  await stop("parakeet");
});

NodeTest.test("when neither can hear, the caller learns why", async () => {
  await stop("parakeet");
  await stop("whisper");
  NodeAssert.equal((await hear()).status, 502);
  await startListening("whisper", { status: 400 });
  NodeAssert.equal((await hear()).status, 400);
  await stop("whisper");
});

NodeTest.test("the end of a turn is judged by the worker alone, with no waiting", async () => {
  const body = Buffer.alloc(256_000);
  const type = "application/octet-stream";
  NodeAssert.equal((await call("/v1/turn-end", { body, type })).status, 200);
  NodeAssert.deepEqual([heard[0].path, heard[0].type], ["/v1/turn-end", type]);
  await stop("parakeet");
  heard.length = 0;
  NodeAssert.equal((await call("/v1/turn-end", { body, type })).status, 503);
  NodeAssert.equal(heard.length, 0);
});

NodeTest.test("a voiceprint reaches the worker and never Whisper", async () => {
  // As long as a real one.
  const voiceprint = `campp-lm-1:${Buffer.alloc(1024, 7).toString("base64")}`;
  const type = "application/octet-stream";
  for (const path of ["/v1/audio/transcriptions", "/v1/turn-end", "/v1/voiceprint"]) {
    heard.length = 0;
    NodeAssert.equal((await call(path, { body: WAV, type, voiceprint })).status, 200);
    NodeAssert.deepEqual(heard, [{ name: "parakeet", path, type, body: WAV, voiceprint }]);
  }
  await stop("parakeet");
  await startListening("parakeet", UNCLEAR);
  heard.length = 0;
  const answer = await call("/v1/audio/transcriptions", { body: WAV, voiceprint });
  NodeAssert.equal(answer.model, "whisper");
  NodeAssert.deepEqual(
    heard.map((request) => [request.name, request.voiceprint]),
    [
      ["parakeet", voiceprint],
      ["whisper", undefined],
    ],
  );
});

NodeTest.test(
  "with a voiceprint, a slow worker still beats Whisper, which hears everyone",
  async () => {
    const voiceprint = "campp-lm-1:AAAA";
    const listen = () => call("/v1/audio/transcriptions", { body: WAV, voiceprint });
    await stop("parakeet");
    await stop("whisper");
    // Past the 450 ms after which Whisper is asked, and long after Whisper has answered.
    await startListening("parakeet", { delay: 900 });
    await startListening("whisper", { delay: 10 });
    NodeAssert.equal((await listen()).model, "parakeet");
    NodeAssert.equal(heard.length, 2);
    // Far too late, or gone: the call goes on with what Whisper heard.
    await stop("parakeet");
    await startListening("parakeet", { delay: 5000 });
    NodeAssert.equal((await listen()).model, "whisper");
    await stop("parakeet");
    NodeAssert.equal((await listen()).model, "whisper");
    await stop("whisper");
    NodeAssert.equal((await listen()).status, 502);
    await startListening("parakeet");
    await startListening("whisper");
  },
);

NodeTest.test(
  "with a voiceprint, a long clip gets Whisper's answer before time runs out",
  async () => {
    await stop("parakeet");
    await stop("whisper");
    await startListening("parakeet", { delay: 9000 });
    await startListening("whisper");
    // Three times the wait for this much audio is over ten seconds, and the request ends after four.
    const started = performance.now();
    const answer = await call("/v1/audio/transcriptions", {
      body: Buffer.alloc(800_000),
      voiceprint: "campp-lm-1:AAAA",
    });
    NodeAssert.deepEqual([answer.status, answer.model], [200, "whisper"]);
    NodeAssert.ok(performance.now() - started > 3400);
    await stop("parakeet");
    await startListening("parakeet");
  },
);

NodeTest.test("a voiceprint is made by the worker or not at all", async () => {
  const text = "too little speech";
  await stop("parakeet");
  await startListening("parakeet", { status: 422, text });
  const refused = await call("/v1/voiceprint", { body: WAV });
  NodeAssert.deepEqual([refused.status, refused.text], [422, JSON.stringify({ text })]);
  await stop("parakeet");
  NodeAssert.equal((await call("/v1/voiceprint", { body: WAV })).status, 503);
  NodeAssert.ok(heard.every((request) => request.name === "parakeet"));
});

NodeTest.test("audio over the app's own limit is refused before anyone hears it", async () => {
  const most = 3_300_000 + 16_384;
  NodeAssert.equal((await hear(Buffer.alloc(most))).status, 200);
  heard.length = 0;
  NodeAssert.equal(
    (await call("/v1/audio/transcriptions", { body: WAV, length: most + 1 })).status,
    413,
  );
  NodeAssert.equal((await call("/v1/turn-end", { body: WAV, length: 256_001 })).status, 413);
  NodeAssert.equal((await call("/v1/voiceprint", { body: WAV, length: 976_385 })).status, 413);
  NodeAssert.equal((await call("/v1/audio/transcriptions", { method: "GET" })).status, 404);
  NodeAssert.equal(heard.length, 0);
});

NodeTest.test("healthy means it can speak, and the header says who listens", async () => {
  const health = () => call("/health", { method: "GET" });
  NodeAssert.deepEqual(await health(), { status: 200, model: "parakeet", text: "kokoro" });
  await stop("parakeet");
  NodeAssert.equal((await health()).model, "whisper");
  await stop("whisper");
  NodeAssert.deepEqual(await health(), { status: 200, model: "none", text: "kokoro" });
  await startListening("whisper");
  await stop("kokoro");
  await stop("phonon");
  NodeAssert.equal((await health()).status, 502);
});

NodeTest.test(
  "a computer with only Phonon is healthy, and still says when nothing can speak",
  async () => {
    const health = () => call("/health", { method: "GET" });
    await stop("kokoro");
    await stop("phonon");
    NodeAssert.equal((await health()).status, 502);
    await start("phonon");
    NodeAssert.deepEqual([(await health()).status, (await health()).text], [200, "phonon"]);
    await stop("phonon");
    await start("phonon", { status: 503 });
    NodeAssert.equal((await health()).status, 503);
    await stop("phonon");
  },
);
