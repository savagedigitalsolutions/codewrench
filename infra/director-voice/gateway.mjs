// Only fixed local destinations. Forward exactly the Director speech and listening contracts.
import * as NodeHttp from "node:http";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeStreamPromises from "node:stream/promises";

const env = process.env;
const PHONON = {
  name: "phonon",
  socketPath: env.CW_PHONON_SOCKET ?? "/run/cw-phonon/worker.sock",
};
const KOKORO = { name: "kokoro", socketPath: env.CW_KOKORO_SOCKET ?? "/run/cw-voice/worker.sock" };
const KOKORO_CPU = {
  name: "kokoro",
  host: "127.0.0.1",
  port: Number(env.CW_KOKORO_CPU_PORT ?? 8880),
  backend: "shared-cpu",
};
const LISTENER = { socketPath: env.CW_LISTENING_SOCKET ?? "/run/cw-listening/worker.sock" };
const WHISPER = env.CW_WHISPER_SOCKET
  ? { socketPath: env.CW_WHISPER_SOCKET }
  : { host: "127.0.0.1", port: 11440 };
const LISTENING_WAIT_MS = Number(env.CW_LISTENING_WAIT_MS) || 24_000;
const LISTENING = {
  // The app's own audio limit, and room for the other form fields.
  "/v1/audio/transcriptions": {
    limit: 3_300_000 + 16_384,
    backup: true,
    wait: LISTENING_WAIT_MS,
    active: 0,
  },
  "/v1/turn-end": { limit: 256_000, backup: false, wait: 1000, active: 0 },
  // Thirty seconds at 16 kHz, one person enrolling at a time.
  "/v1/voiceprint": { limit: 960_000 + 16_384, backup: false, wait: 10_000, active: 0, most: 1 },
};
// Of each of the other kinds. Everything together is at most 23 MB of audio, held twice for a moment.
const LISTENING_MAX = 6;
// The worker answers in about 0.2 s, and longer audio takes longer. Past this, Whisper is asked too.
const LISTENER_ANSWER_MS = Number(env.CW_LISTENER_ANSWER_MS ?? 1000);
const LISTENER_BYTES_PER_MS = 400;
// Whisper unloads after five idle minutes and needs seconds to load again. A call speaks its greeting before
// anyone talks to it, so speech is the moment to load it.
const WHISPER_WARM_MS = Number(env.CW_WHISPER_WARM_MS ?? 4 * 60_000);
const WARM_WAIT_MS = 20_000;
let whisperAsked = -Infinity;
// Telling whose voice it is takes the worker up to half as long again.
const VOICEPRINT_PATIENCE = 1.5;
const VOICES = {
  kokoro: new Set([
    "af_heart",
    "af_bella",
    "af_nova",
    "am_michael",
    "am_echo",
    "bf_emma",
    "bm_george",
  ]),
  phonon: new Set(["zoey"]),
};
const BACKUP_VOICE = "af_heart";
// A reply keeps the voice it started with. Phonon restarts in a few seconds, so wait for it.
const RESTART_WAIT_MS = Number(env.CW_RESTART_WAIT_MS ?? 5000);
// Phonon answers in under 0.1 s. One that hangs must not use up the caller's time.
const PHONON_ANSWER_MS = Number(env.CW_PHONON_ANSWER_MS ?? 2500);
const REPLY_MEMORY_MS = Number(env.CW_REPLY_MEMORY_MS ?? 5 * 60_000);
const REPLY_MEMORY_MAX = 256;
const replies = new Map();
let active = 0;

// Pieces of one reply can arrive together, so the first one decides and the rest wait for it.
async function voiceOf(reply) {
  for (;;) {
    const known = replies.get(reply);
    if (!known || Date.now() - known.at >= REPLY_MEMORY_MS) break;
    const name = await known.decided;
    if (name) {
      // Every piece keeps its reply remembered, however long the reply runs.
      known.at = Date.now();
      if (replies.get(reply) === known) {
        replies.delete(reply);
        replies.set(reply, known);
      }
      return { name };
    }
    // The first piece never got a voice. Whoever looks next takes its place.
    if (replies.get(reply) === known) replies.delete(reply);
  }
  let decide;
  const decided = new Promise((resolve) => (decide = resolve));
  replies.delete(reply);
  replies.set(reply, { decided, at: Date.now() });
  if (replies.size > REPLY_MEMORY_MAX) replies.delete(replies.keys().next().value);
  return { name: null, decide };
}
function fail(res, status) {
  if (res.headersSent || res.destroyed) return res.destroy();
  res.writeHead(status, { "Cache-Control": "no-store", Connection: "close" });
  res.end();
}
function open({ target, body, answerMs }, signal) {
  const speech = body !== null;
  return new Promise((resolve, reject) => {
    let answerTimer;
    const req = NodeHttp.request(
      {
        ...(target.socketPath
          ? { socketPath: target.socketPath }
          : { host: target.host, port: target.port }),
        method: speech ? "POST" : "GET",
        path: speech ? "/v1/audio/speech" : "/health",
        agent: false,
        signal,
        headers: speech
          ? { "Content-Type": "application/json", "Content-Length": body.length }
          : {},
      },
      (res) => {
        clearTimeout(answerTimer);
        resolve(res);
      },
    );
    if (answerMs) answerTimer = setTimeout(() => req.destroy(new Error("no answer")), answerMs);
    req.on("error", (error) => {
      clearTimeout(answerTimer);
      reject(error);
    });
    req.setTimeout(speech ? 22000 : 1000, () => req.destroy(new Error("deadline")));
    req.end(body ?? undefined);
  });
}
function plan(input, startedWith) {
  const kokoroBody = (voice) =>
    Buffer.from(
      JSON.stringify({
        model: "kokoro",
        voice,
        speed: input.speed,
        response_format: "pcm",
        input: input.text,
      }),
    );
  if (input.model === "kokoro") {
    const body = kokoroBody(input.voice);
    return [
      { target: KOKORO, body },
      { target: KOKORO_CPU, body },
    ];
  }
  const phonon = {
    target: PHONON,
    answerMs: PHONON_ANSWER_MS,
    body: Buffer.from(
      JSON.stringify({
        model: "phonon",
        voice: input.voice,
        speed: input.speed,
        input: input.text,
      }),
    ),
  };
  const body = kokoroBody(BACKUP_VOICE);
  const backup = [
    { target: KOKORO, body },
    { target: KOKORO_CPU, body },
  ];
  if (startedWith === "phonon") return [{ ...phonon, waitForRestart: true }];
  if (startedWith === "kokoro") return backup;
  return [phonon, ...backup];
}
async function openStep(step, signal) {
  const until = Date.now() + (step.waitForRestart ? RESTART_WAIT_MS : 0);
  for (;;) {
    let upstream = null;
    try {
      upstream = await open(step, signal);
    } catch {
      // Not running, or it closed before answering.
    }
    if (upstream && upstream.statusCode < 500) return { upstream };
    upstream?.destroy();
    if (signal.aborted || Date.now() >= until) return { failure: upstream ? 503 : 502 };
    await NodeTimersPromises.setTimeout(200, undefined, { signal }).catch(() => {});
  }
}
function ask(target, { path, type, body, voiceprint }, signal) {
  return new Promise((resolve, reject) => {
    const req = NodeHttp.request(
      {
        ...target,
        method: "POST",
        path,
        agent: false,
        signal,
        headers: {
          "Content-Type": type,
          "Content-Length": body.length,
          // It identifies a person, and only the worker can use it. Whisper never gets it.
          ...(voiceprint !== undefined && target === LISTENER
            ? { "X-Voiceprint": voiceprint }
            : {}),
        },
      },
      async (res) => {
        try {
          const chunks = [];
          let length = 0;
          for await (const chunk of res) {
            if ((length += chunk.length) > 262_144) throw new Error("answer too long");
            chunks.push(chunk);
          }
          const unclear = res.headers["x-unclear"] !== undefined;
          resolve({ status: res.statusCode, body: Buffer.concat(chunks), unclear });
        } catch (error) {
          reject(error);
        }
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}
// Half a second of silence, as the app would send it.
const SILENCE = (() => {
  const audio = Buffer.alloc(44 + 16_000);
  audio.write("RIFF", 0);
  audio.writeUInt32LE(audio.length - 8, 4);
  audio.write("WAVEfmt ", 8);
  audio.writeUInt32LE(16, 16);
  audio.writeUInt16LE(1, 20);
  audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(16_000, 24);
  audio.writeUInt32LE(32_000, 28);
  audio.writeUInt16LE(2, 32);
  audio.writeUInt16LE(16, 34);
  audio.write("data", 36);
  audio.writeUInt32LE(audio.length - 44, 40);
  const field = 'Content-Disposition: form-data; name="file"; filename="warm.wav"';
  return {
    path: "/v1/audio/transcriptions",
    type: "multipart/form-data; boundary=warm",
    body: Buffer.concat([
      Buffer.from(`--warm\r\n${field}\r\nContent-Type: audio/wav\r\n\r\n`),
      audio,
      Buffer.from("\r\n--warm--\r\n"),
    ]),
  };
})();
function warmWhisper() {
  if (performance.now() - whisperAsked < WHISPER_WARM_MS) return;
  whisperAsked = performance.now();
  // Nobody waits for this. If it fails, a call is no worse off than without it.
  ask(WHISPER, SILENCE, AbortSignal.timeout(WARM_WAIT_MS)).catch(() => {});
}
// The worker first. Whisper gets the same request if the worker is down, slow, cannot hear this
// audio, or heard a voice and no words: a quiet "stop" must not vanish.
async function hear(request, signal) {
  const accepted = async (name, target) => {
    const answer = await ask(target, request, signal);
    if (answer.status !== 200) throw Object.assign(new Error("refused"), { answer });
    return { ...answer, name };
  };
  const worker = accepted("parakeet", LISTENER);
  const patience =
    (LISTENER_ANSWER_MS + request.body.length / LISTENER_BYTES_PER_MS) *
    (request.voiceprint === undefined ? 1 : VOICEPRINT_PATIENCE);
  const late = NodeTimersPromises.setTimeout(patience, null, { signal });
  const early = await Promise.race([worker, late]).catch(() => null);
  if (early && !early.unclear) return early;
  const whisper = accepted("whisper", WHISPER);
  // The worker may still finish first.
  const sure = worker.then((answer) => (answer.unclear ? whisper.catch(() => answer) : answer));
  if (request.voiceprint === undefined) return first(sure, whisper);
  // Whisper would write down everyone in the room. Its answer waits until the worker has failed or is far too late.
  whisper.catch(() => {});
  // It must still get out before the request itself is given up.
  const left = Math.max(0, request.answerBy - performance.now());
  const over = NodeTimersPromises.setTimeout(Math.min(2 * patience, left), null, { signal });
  const unfiltered = Promise.race([over, worker.catch(() => null)]).then(() => whisper);
  return first(sure, unfiltered);
}
const first = (worker, whisper) =>
  Promise.any([worker, whisper]).catch(({ errors }) => errors?.[1]?.answer ?? null);
async function listen(req, res, route) {
  const { limit, backup, wait, most = LISTENING_MAX } = route;
  if (route.active >= most) return fail(res, 503);
  if (Number(req.headers["content-length"]) > limit) return fail(res, 413);
  route.active++;
  const cancel = new AbortController();
  res.on("close", () => cancel.abort());
  const deadline = setTimeout(() => cancel.abort(), wait);
  const answerBy = performance.now() + 0.9 * wait;
  try {
    const chunks = [];
    let length = 0;
    for await (const chunk of req) {
      if ((length += chunk.length) > limit) return fail(res, 413);
      chunks.push(chunk);
    }
    const request = {
      path: req.url,
      type: req.headers["content-type"] ?? "application/octet-stream",
      body: Buffer.concat(chunks),
      voiceprint: req.headers["x-voiceprint"],
      answerBy,
    };
    const answer = await (backup
      ? hear(request, cancel.signal)
      : ask(LISTENER, request, cancel.signal).catch(() => null));
    if (!answer) return fail(res, backup ? 502 : 503);
    if (res.destroyed) return;
    res.writeHead(answer.status, {
      "Content-Type": "application/json",
      "Content-Length": answer.body.length,
      "Cache-Control": "no-store",
      ...(answer.name ? { "X-Listening-Model": answer.name } : {}),
    });
    res.end(answer.body);
  } finally {
    clearTimeout(deadline);
    cancel.abort();
    route.active--;
  }
}
async function hearing(signal) {
  const [worker, whisper] = [LISTENER, WHISPER].map((target) =>
    open({ target, body: null }, signal).then(
      (upstream) => {
        upstream.destroy();
        return upstream.statusCode === 200;
      },
      () => false,
    ),
  );
  if (await worker) return "parakeet";
  return (await whisper) ? "whisper" : "none";
}
async function serve(req, res) {
  if (req.method === "POST" && Object.hasOwn(LISTENING, req.url))
    return listen(req, res, LISTENING[req.url]);
  const speech = req.method === "POST" && req.url === "/v1/audio/speech";
  if (!speech && !(req.method === "GET" && req.url === "/health")) return fail(res, 404);
  let steps = [
    { target: KOKORO, body: null },
    { target: KOKORO_CPU, body: null },
    // A computer set up from the guide has no Kokoro. Phonon alone can still hold a call.
    { target: PHONON, body: null },
  ];
  let input;
  if (speech) {
    if (active >= 4) return fail(res, 503);
    if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] ?? ""))
      return fail(res, 415);
    const chunks = [];
    let length = 0;
    for await (const chunk of req) {
      if ((length += chunk.length) > 16384) return fail(res, 413);
      chunks.push(chunk);
    }
    try {
      input = JSON.parse(Buffer.concat(chunks).toString());
    } catch {
      return fail(res, 400);
    }
    const {
      model = "kokoro",
      voice = model === "phonon" ? "zoey" : BACKUP_VOICE,
      speed = 1,
      response_format = "pcm",
      input: text,
    } = input ?? {};
    const reply = input?.reply;
    if (
      typeof text !== "string" ||
      text.length > 2400 ||
      !/[\p{L}\p{N}]/u.test(text) ||
      !Object.hasOwn(VOICES, model) ||
      !VOICES[model].has(voice) ||
      response_format !== "pcm" ||
      typeof speed !== "number" ||
      !(speed >= 0.75 && speed <= 1.5) ||
      (reply !== undefined && !(typeof reply === "string" && /^[\w:.-]{1,80}$/.test(reply)))
    )
      return fail(res, 400);
    input = { model, voice, speed, text, reply };
    if (active >= 4) return fail(res, 503);
    active++;
    warmWhisper();
  }
  const cancel = new AbortController();
  res.on("close", () => cancel.abort());
  const deadline = setTimeout(() => cancel.abort(), speech ? 24000 : 2000);
  let claim;
  let failure = 503;
  // Speech decides health. A call that cannot listen can still speak, so that is only reported.
  const heardBy = speech ? null : hearing(cancel.signal);
  try {
    if (speech) {
      if (input.model === "phonon" && input.reply) claim = await voiceOf(input.reply);
      steps = plan(input, claim?.name);
    }
    for (const step of steps) {
      if (cancel.signal.aborted || res.destroyed) return;
      const answer = await openStep(step, cancel.signal);
      if (answer.failure) {
        failure = answer.failure;
        continue;
      }
      const { upstream } = answer;
      if (upstream.statusCode !== 200) {
        upstream.destroy();
        // Nothing has been said yet, so text only Phonon refuses can still go to Kokoro.
        if (step.target === PHONON && !step.waitForRestart) continue;
        return fail(res, upstream.statusCode >= 400 ? upstream.statusCode : 503);
      }
      const { name, backend = upstream.headers["x-voice-backend"] } = step.target;
      claim?.decide?.(name);
      res.writeHead(200, {
        "Content-Type": speech ? "application/octet-stream" : "application/json",
        "Cache-Control": "no-store",
        ...(backend ? { "X-Voice-Backend": backend } : {}),
        ...(speech ? { "X-Voice-Model": name } : { "X-Listening-Model": await heardBy }),
      });
      // After committing to a stream, a disconnect must never replay its beginning.
      await NodeStreamPromises.pipeline(upstream, res, { signal: cancel.signal });
      return;
    }
    return fail(res, failure);
  } finally {
    claim?.decide?.(null);
    clearTimeout(deadline);
    if (speech) active--;
  }
}
const server = NodeHttp.createServer(
  { maxHeaderSize: 4096, headersTimeout: 5000, requestTimeout: 10000 },
  (req, res) => {
    serve(req, res).catch(() => fail(res, 502));
  },
);
server.maxConnections = 32;
server.setTimeout(26000);
server.listen(env.CW_VOICE_LISTEN ?? 8881, ...(env.CW_VOICE_LISTEN ? [] : ["127.0.0.1"]));
