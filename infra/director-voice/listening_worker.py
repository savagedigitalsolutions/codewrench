"""Director listening on the processor. Private Unix socket, no network.

POST /v1/audio/transcriptions   a form with a 16-bit mono WAV -> {"text": ...}, and X-Unclear if a voice gave no words
POST /v1/turn-end               16 kHz mono s16le, up to 8 seconds -> {"probability": 0.0 .. 1.0}
POST /v1/voiceprint             a form with one person talking -> {"voiceprint": ..., "seconds": ...}

With an X-Voiceprint header the first two leave out everyone but that person, and say who spoke.

Audio, words and voiceprints stay in memory: none is ever logged, written down or kept for the next request.
"""

import contextlib
import json
import os
import socketserver
import threading
from concurrent.futures import Future, ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler

import numpy as np

import turn_end
import whose_voice
from listening_audio import RATE, Unsupported, form_fields, pieces, prepared, read_wav, reframed, spelled

SOCKET = os.environ.get("LISTENING_SOCKET", "/run/cw-listening/worker.sock")
HOME = os.environ.get("LISTENING_HOME", "/opt/cw-voice/listening")
THREADS = int(os.environ.get("LISTENING_THREADS", "4"))
ENROLL_MOST = 30  # Seconds. Three times what a voiceprint needs.
MAX_FORM = 3_300_000 + 16_384  # The app's own audio limit, and room for the other fields.
SLOTS = threading.BoundedSemaphore(4)
# Memory grows with the length of a piece, so long ones take turns. Commands never wait here.
LONG_SECONDS = 12
LONG = threading.Lock()
# No decode comes near this, however busy the machine. A stuck one would keep its place for good.
STUCK_SECONDS = 60
VOICE_STEP = 512
VOICE_BEFORE = 64
# Surer than has_voice, because what this marks is compared with a person, not only let through.
VOICED = 0.4


@contextlib.contextmanager
def restart_if_stuck():
    """Ends the process if the work inside never ends. systemd starts a new one."""
    timer = threading.Timer(STUCK_SECONDS, os._exit, (1,))
    timer.daemon = True
    timer.start()
    try:
        yield
    finally:
        timer.cancel()


class Ears:
    """The four models. Each can be used by several callers at once."""

    def __init__(self):
        import onnxruntime
        import sherpa_onnx

        def small(name: str, threads: int):
            options = onnxruntime.SessionOptions()
            options.intra_op_num_threads = threads
            options.inter_op_num_threads = 1
            return onnxruntime.InferenceSession(
                f"{HOME}/{name}", options, providers=["CPUExecutionProvider"]
            )

        self.voice = small("silero-vad-v6.2.onnx", 1)
        self.turn = small("smart-turn-v3.2-cpu.onnx", 2)
        self.words = sherpa_onnx.OfflineRecognizer.from_transducer(
            encoder=f"{HOME}/parakeet/encoder.int8.onnx",
            decoder=f"{HOME}/parakeet/decoder.int8.onnx",
            joiner=f"{HOME}/parakeet/joiner.int8.onnx",
            tokens=f"{HOME}/parakeet/tokens.txt",
            num_threads=THREADS,
            model_type="nemo_transducer",
        )
        self.who = sherpa_onnx.SpeakerEmbeddingExtractor(
            sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=f"{HOME}/campplus-lm.onnx", num_threads=2)
        )

    def has_voice(self, audio: np.ndarray) -> bool:
        """Two steps in a row, so that a quiet "stop" counts. Given only noise, Parakeet answers "Yeah."."""
        audio = np.pad(audio, (VOICE_BEFORE, -len(audio) % VOICE_STEP)).astype(np.float32)
        state, rate, row = np.zeros((2, 1, 128), np.float32), np.array(RATE, np.int64), 0
        for at in range(0, len(audio) - VOICE_BEFORE, VOICE_STEP):
            step = audio[None, at : at + VOICE_BEFORE + VOICE_STEP]
            chance, state = self.voice.run(None, {"input": step, "state": state, "sr": rate})
            row = row + 1 if chance[0, 0] > 0.2 else 0
            if row == 2:
                return True
        return False

    def voiced(self, audio: np.ndarray) -> np.ndarray:
        """Which steps of the audio have a voice in them, with a little around each."""
        audio = np.pad(audio, (VOICE_BEFORE, -len(audio) % VOICE_STEP)).astype(np.float32)
        state, rate, marks = np.zeros((2, 1, 128), np.float32), np.array(RATE, np.int64), []
        for at in range(0, len(audio) - VOICE_BEFORE, VOICE_STEP):
            step = audio[None, at : at + VOICE_BEFORE + VOICE_STEP]
            chance, state = self.voice.run(None, {"input": step, "state": state, "sr": rate})
            marks.append(chance[0, 0] > VOICED)
        around = np.pad(np.array(marks, bool), 2)
        return np.any([around[i : len(around) - 4 + i] for i in range(5)], axis=0)

    def embed(self, audio: np.ndarray) -> np.ndarray:
        stream = self.who.create_stream()
        stream.accept_waveform(RATE, audio)
        stream.input_finished()
        return whose_voice.unit(np.array(self.who.compute(stream), np.float32))

    def judge(self, audio: np.ndarray, owner: np.ndarray) -> whose_voice.Verdict:
        return whose_voice.judge(self.embed, audio, self.voiced(audio), owner)

    def throughout(self, audio: np.ndarray, owner: np.ndarray) -> tuple[float, float] | None:
        return whose_voice.throughout(self.embed, audio, self.voiced(audio), owner)

    def recognize(self, audio: np.ndarray) -> str:
        stream = self.words.create_stream()
        stream.accept_waveform(RATE, audio)
        with LONG if len(audio) > LONG_SECONDS * RATE else contextlib.nullcontext(), restart_if_stuck():
            self.words.decode_stream(stream)
        return stream.result.text.strip()

    def transcribe(self, audio: np.ndarray) -> str | None:
        """The words, "" when no one spoke, or None when someone did and no words came out."""
        parts = pieces(audio)
        voiced = [part for part in parts if self.has_voice(part)]
        heard = [self.recognize(part) for part in voiced]
        # Only a clip in one piece has quiet at its end to give up; from any other this would cut words.
        if len(parts) == 1 and heard == [""]:
            heard = [self.recognize(reframed(audio))]
        return " ".join(filter(None, heard)) or (None if voiced else "")

    def turn_end(self, pcm: bytes) -> float:
        return turn_end.probability(self.turn, pcm)

    def warm(self):
        self.recognize(np.zeros(3 * RATE, np.float32))
        self.has_voice(np.zeros(RATE, np.float32))
        self.turn_end(bytes(turn_end.MAX_BYTES))
        self.embed(np.zeros(whose_voice.WINDOW, np.float32))


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 15
    ears: Ears

    def log_message(self, *_args):
        pass

    def address_string(self):
        return "local"

    def reply(self, status: int, answer: dict, headers: dict | None = None):
        body = json.dumps(answer).encode()
        self.close_connection = True
        self.send_response_only(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        for name, value in (headers or {}).items():
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            return self.reply(200, {"status": "healthy"})
        self.reply(404, {"error": "not found"})

    def do_POST(self):
        routes = {
            "/v1/audio/transcriptions": self.transcribe,
            "/v1/turn-end": self.score,
            "/v1/voiceprint": self.enroll,
        }
        length = self.headers.get("Content-Length", "")
        if not (length.isascii() and length.isdigit()):
            return self.reply(411, {"error": "content-length is required"})
        try:
            if int(length) > MAX_FORM:
                return self.reply(413, {"error": "too long"})
            # Read it all before answering: closing on unread bytes can lose the answer.
            body = self.body(int(length))
            if self.path not in routes:
                return self.reply(404, {"error": "not found"})
            self.reply(*routes[self.path](body))
        except OSError:
            self.close_connection = True  # The caller hung up.
        except Exception as error:
            print(f"listening failed: {type(error).__name__}", flush=True)
            self.reply(503, {"error": "failed"})

    def body(self, length: int) -> bytes:
        body = self.rfile.read(length)
        if len(body) != length:
            raise ConnectionError
        return body

    def owner(self) -> np.ndarray | None:
        """The person to listen for. Raises BadVoiceprint for a print this worker did not make."""
        given = self.headers.get("X-Voiceprint")
        return None if given is None else whose_voice.unpacked(given.strip())

    def clip(self, body: bytes) -> tuple:
        fields = form_fields(self.headers.get("Content-Type", ""), body)
        if fields.get("language", b"en").strip().lower() not in (b"", b"en", b"english"):
            raise Unsupported
        return fields, *read_wav(fields.get("file", b""))

    def transcribe(self, body: bytes) -> tuple:
        try:
            fields, samples, rate = self.clip(body)
        except Unsupported:
            return 415, {"error": "send English in a 16-bit mono WAV"}
        if not SLOTS.acquire(blocking=False):
            return 503, {"error": "busy"}
        verdict, whose = None, {}
        try:
            audio = prepared(samples, rate)
            try:
                owner = self.owner()
                if owner is not None:
                    verdict = self.ears.judge(audio, owner)
                    whose = said_by(verdict)
            except whose_voice.BadVoiceprint:
                whose = {"speaker": "unchecked"}
            if verdict and verdict.speaker == "other":
                return 200, {"text": "", **whose}
            with ThreadPoolExecutor(1) as side:
                # Meanwhile, because long clips take a second. Not at a turn's end, which starts nothing.
                parts = side.submit(self.ears.throughout, audio, owner) if whose.get("speaker") == "owner" else None
                text = self.ears.transcribe(verdict.audio if verdict else audio)
            if parts:
                whose |= in_parts(parts)
        finally:
            SLOTS.release()
        if verdict and verdict.speaker == "none" and text != "":
            whose["speaker"] = "unsure"  # Too quiet to compare with anyone, and still a voice.
        if text is None:
            # The gateway asks Whisper, which hears the whole clip: not when someone else is on it.
            unclear = {} if verdict and verdict.dropped else {"X-Unclear": "voice"}
            return 200, {"text": "", **whose}, unclear
        return 200, {"text": spelled(text, fields.get("prompt", b"").decode("utf-8", "replace")), **whose}

    def score(self, body: bytes) -> tuple:
        if not body or len(body) % 2 or len(body) > turn_end.MAX_BYTES:
            return 400, {"error": "send up to 8 seconds of 16-bit samples"}
        try:
            owner = self.owner()
        except whose_voice.BadVoiceprint:
            return 200, {"probability": self.ears.turn_end(body), "speaker": "unchecked"}
        if owner is None:
            return 200, {"probability": self.ears.turn_end(body)}
        verdict = self.ears.judge(np.frombuffer(body, "<i2").astype(np.float32) / 32768, owner)
        if verdict.dropped and verdict.speaker == "owner":
            body = (np.clip(verdict.audio, -1, 1) * 32767).astype("<i2").tobytes()
        whose = said_by(verdict)
        if verdict.quiet is not None:
            whose["quiet_ms"] = round(verdict.quiet * 1000)
        return 200, {"probability": self.ears.turn_end(body), **whose}

    def enroll(self, body: bytes) -> tuple:
        try:
            _, samples, rate = self.clip(body)
        except Unsupported:
            return 415, {"error": "send English in a 16-bit mono WAV"}
        if len(samples) > ENROLL_MOST * rate:
            return 413, {"error": "too long"}
        if not SLOTS.acquire(blocking=False):
            return 503, {"error": "busy"}
        try:
            audio = prepared(samples, rate)
            voiced = self.ears.voiced(audio)
            made = whose_voice.enrolled(self.ears.embed, audio, voiced)
        except whose_voice.Unusable as error:
            return 422, {"error": str(error)}
        finally:
            SLOTS.release()
        return 200, {"voiceprint": made[0], "seconds": round(made[1], 1)}


def said_by(verdict: whose_voice.Verdict) -> dict:
    score = None if verdict.score is None else round(verdict.score, 3)
    return {
        "speaker": verdict.speaker,
        "clear": verdict.clear,
        "score": score,
        "dropped_seconds": round(verdict.dropped, 1),
    }


def in_parts(parts: Future) -> dict:
    """Without either field no command starts. The words are worth having all the same."""
    try:
        found = parts.result()
    except Exception as error:
        print(f"listening failed: {type(error).__name__}", flush=True)
        return {}
    if found is None:
        return {"too_long": True}
    return {name: round(alike, 3) for name, alike in zip(("ending", "lowest"), found)}


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True
    request_queue_size = 16


def main():
    Handler.ears = Ears()
    Handler.ears.warm()
    if os.path.exists(SOCKET):
        os.unlink(SOCKET)
    with Server(SOCKET, Handler) as server:
        os.chmod(SOCKET, 0o600)
        # The speech libraries write their own messages there. Nothing about a call may be kept.
        os.dup2(os.open(os.devnull, os.O_WRONLY), 2)
        print("ready", flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
