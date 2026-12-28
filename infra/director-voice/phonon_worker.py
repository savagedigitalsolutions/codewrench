"""Director speech with Phonon 31M on the processor. Private Unix socket, no network.

Streams 24 kHz mono s16le as it is made. Never logs what was said.
"""

import json
import os
import socketserver
import threading
from http.server import BaseHTTPRequestHandler

import numpy as np
import ptts

from phonon_finish import Finish
from phonon_text import spoken

SOCKET = os.environ.get("PHONON_SOCKET", "/run/cw-phonon/worker.sock")
HOME = os.environ.get("PHONON_HOME", "/opt/cw-voice/phonon")
VOICES = {"zoey": "Zoey"}
# One fixed seed keeps the voice the same from sentence to sentence and call to call.
SEED = 42
SLOTS = threading.BoundedSemaphore(4)  # The same limit as the gateway.
# Measured lengths for this voice. Beyond these limits it starts dropping words.
SPEEDS = ((0.86, 0.6), (0.92, 0.15), (1.0, 0.0), (1.11, -0.15), (1.18, -0.3), (1.25, -0.5))

ptts.set_num_threads(int(os.environ.get("PHONON_THREADS", "3")))
_models: dict[float, ptts.TTS] = {}
_models_lock = threading.Lock()


def pace(speed: float) -> float:
    delta = np.interp(speed, [s for s, _ in SPEEDS], [d for _, d in SPEEDS])
    return round(float(delta) * 20) / 20


def model_for(speed: float) -> ptts.TTS:
    """Pace is a setting of the loaded model, so each pace has its own small copy."""
    delta = pace(speed)
    with _models_lock:
        if delta in _models:
            return _models[delta]
    # Loaded outside the lock, so other callers keep talking meanwhile.
    model = ptts.TTS(
        f"{HOME}/model",
        quant="q8_0",
        voice="Zoey",
        lang="en",
        voice_catalog=f"{HOME}/voices",
        conditions={"duration_delta": str(delta)} if delta else None,
    )
    with _models_lock:
        if len(_models) >= 6:
            _models.pop(next(key for key in _models if key != 0.0))
        return _models.setdefault(delta, model)


def checked(raw: bytes):
    data = json.loads(raw)
    text, voice, speed = data.get("input"), data.get("voice"), data.get("speed", 1)
    if data.get("model") != "phonon" or voice not in VOICES:
        raise ValueError
    if not isinstance(text, str) or len(text) > 2400:
        raise ValueError
    if isinstance(speed, bool) or not isinstance(speed, (int, float)) or not 0.75 <= speed <= 1.5:
        raise ValueError
    text = spoken(text)
    if not any(c.isalnum() for c in text):
        raise ValueError
    return text, VOICES[voice], float(speed)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 15

    def log_message(self, *_args):
        pass

    def address_string(self):
        return "local"

    def reply(self, status: int, body: bytes = b""):
        self.close_connection = True
        self.send_response_only(status)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self.reply(200, b'{"status":"healthy"}') if self.path == "/health" else self.reply(404)

    def do_POST(self):
        if self.path != "/v1/audio/speech":
            return self.reply(404)
        try:
            length = int(self.headers.get("Content-Length", ""))
            if not 0 < length <= 16384:
                return self.reply(413)
            text, voice, speed = checked(self.rfile.read(length))
        except (ValueError, AttributeError):
            return self.reply(400)
        if not SLOTS.acquire(blocking=False):
            return self.reply(503)
        try:
            self.speak(text, voice, speed)
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            self.close_connection = True  # The caller hung up or interrupted.
        finally:
            SLOTS.release()

    def speak(self, text: str, voice: str, speed: float):
        started = False
        finish = Finish()

        def send(sound):
            pcm = (np.clip(sound, -1, 1) * 32767).astype("<i2").tobytes()
            if pcm:
                self.wfile.write(b"%x\r\n%s\r\n" % (len(pcm), pcm))

        try:
            with model_for(speed).stream(text, voice=voice, seed=SEED) as audio:
                for chunk in audio:
                    if not started:
                        self.send_response_only(200)
                        self.send_header("Content-Type", "application/octet-stream")
                        self.send_header("X-Voice-Backend", "phonon")
                        self.send_header("Transfer-Encoding", "chunked")
                        self.send_header("Connection", "close")
                        self.end_headers()
                        started = True
                    send(finish.push(chunk))
            if started:
                send(finish.close())
        except (OSError, TimeoutError):
            raise
        except BaseException as error:  # A crash inside the speech library is not an Exception.
            print(f"speech failed: {type(error).__name__}", flush=True)
            self.close_connection = True
            # Without the closing chunk the gateway sees a broken stream, not a short sentence.
            return None if started else self.reply(503)
        self.close_connection = True
        if not started:
            return self.reply(503)
        self.wfile.write(b"0\r\n\r\n")


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True
    request_queue_size = 16


def warm(speed: float):
    """Load a pace and use it once, so no call pays for a cold start."""
    model_for(speed).synth("Ready.", voice="Zoey", seed=SEED)


def main():
    warm(1.0)
    if os.path.exists(SOCKET):
        os.unlink(SOCKET)
    with Server(SOCKET, Handler) as server:
        os.chmod(SOCKET, 0o600)
        # A crash message from the speech library can quote the text, so it goes nowhere.
        os.dup2(os.open(os.devnull, os.O_WRONLY), 2)
        print("ready", flush=True)
        # A call may be waiting for a restart, so the other paces load after the doors open.
        threading.Thread(target=lambda: [warm(s) for s in (0.9, 1.15, 1.25)], daemon=True).start()
        server.serve_forever()


if __name__ == "__main__":
    main()
