"""What the listening worker does with a request before any model hears it."""

import math
import re

import numpy as np

RATE = 16_000
# Quiet at both ends. Around one short word the model often answers nothing, and how much quiet there is decides
# it: with 0.3 s it lost 184 of 1,235 recordings of "yes", "no" and "stop", with 0.6 s it lost 32. With none it
# took other words and noise for "yeah".
PAD_SECONDS = 0.6
# Longer audio is heard in pieces: memory grows with the length of a piece.
PIECE_SECONDS = 30


class Unsupported(ValueError):
    """Not something this worker hears. The gateway sends it to Whisper instead."""


def form_fields(content_type: str, body: bytes) -> dict[str, bytes]:
    match = re.match(r'multipart/form-data;.*?boundary=(?:"([^"]{1,70})"|([^\s;"]{1,70}))', content_type, re.I)
    if not match:
        raise Unsupported
    mark = b"--" + (match[1] or match[2]).encode()
    fields = {}
    for part in (b"\r\n" + body).split(b"\r\n" + mark)[1:]:
        if part.startswith(b"--"):
            return fields
        head, blank, value = part.partition(b"\r\n\r\n")
        name = re.search(rb'^content-disposition:.*?;\s*name="([^"]*)"', head, re.I | re.M)
        if blank and name:
            fields[name[1].decode("utf-8", "replace")] = value
    raise Unsupported  # The last boundary never came, so the body is not whole.


def read_wav(data: bytes) -> tuple[np.ndarray, int]:
    """Samples and rate of a 16-bit mono WAV, whatever other chunks a recorder adds."""
    if data[:4] != b"RIFF" or data[8:12] != b"WAVE":
        raise Unsupported
    at, rate = 12, 0
    while at + 8 <= len(data):
        name, size = data[at : at + 4], int.from_bytes(data[at + 4 : at + 8], "little")
        chunk = data[at + 8 : at + 8 + size]
        if name == b"fmt " and len(chunk) >= 16:
            kind, channels = (int.from_bytes(chunk[i : i + 2], "little") for i in (0, 2))
            if kind == 0xFFFE:  # The extensible header keeps the real kind further on.
                kind = int.from_bytes(chunk[24:26], "little")
            rate = int.from_bytes(chunk[4:8], "little")
            bits = int.from_bytes(chunk[14:16], "little")
            if (kind, channels, bits) != (1, 1, 16) or not 8_000 <= rate <= 48_000:
                raise Unsupported
        elif name == b"data" and rate:
            # A recorder that never went back to fill in the size left it at zero.
            chunk = chunk if size else data[at + 8 :]
            whole = chunk[: len(chunk) // 2 * 2]
            return np.frombuffer(whole, "<i2").astype(np.float32) / 32768, rate
        at += 8 + size + size % 2
    raise Unsupported


def prepared(samples: np.ndarray, rate: int) -> np.ndarray:
    """The clip at 16 kHz with quiet around it."""
    samples = np.pad(samples, int(rate * PAD_SECONDS))
    if rate == RATE:
        return samples
    # The whole clip is here, so its spectrum can be cut or extended exactly. Nothing folds back.
    common = math.gcd(rate, RATE)
    up, down = RATE // common, rate // common
    samples = np.pad(samples, (0, -len(samples) % down))
    length = len(samples) // down * up
    spectrum = np.fft.rfft(samples)[: length // 2 + 1]
    return (np.fft.irfft(spectrum, length) * (up / down)).astype(np.float32)


def reframed(audio: np.ndarray) -> np.ndarray:
    """The same clip with 1 s of quiet before it and 0.3 s after. It loses other words than the usual framing."""
    before, less_after = int(0.4 * RATE), int(0.3 * RATE)
    return np.concatenate([np.zeros(before, audio.dtype), audio[:-less_after]])


def pieces(audio: np.ndarray) -> list[np.ndarray]:
    """Cuts long audio at the quietest moment in the last third of each piece."""
    longest, step = PIECE_SECONDS * RATE, RATE // 10
    out = []
    while len(audio) > longest:
        first = longest * 2 // 3
        loudness = np.square(audio[first:longest]).reshape(-1, step).sum(axis=1)
        cut = first + int(loudness.argmin()) * step + step // 2
        out.append(audio[:cut])
        audio = audio[cut:]
    return [*out, audio]


def spelled(text: str, vocabulary: str) -> str:
    """The model writes the name Qwen as it sounds."""
    return re.sub(r"\bQuen\b", "Qwen", text) if "qwen" in vocabulary.lower() else text
