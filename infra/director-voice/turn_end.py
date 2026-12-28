"""Tells whether a person sounds finished talking, with pipecat's Smart Turn v3 model."""

import numpy as np

RATE = 16_000
SAMPLES = RATE * 8
MAX_BYTES = SAMPLES * 2
FFT = 400
HOP = 160
MELS = 80


def mel_filters() -> np.ndarray:
    """The Slaney-scale filter bank Whisper features use."""
    linear = 200.0 / 3
    corner = 1000.0 / linear
    step = np.log(6.4) / 27.0

    def to_hz(mel: np.ndarray) -> np.ndarray:
        return np.where(mel < corner, mel * linear, 1000.0 * np.exp(step * (mel - corner)))

    top = corner + np.log((RATE / 2) / 1000.0) / step
    edges = to_hz(np.linspace(0.0, top, MELS + 2))
    bins = np.linspace(0.0, RATE / 2, FFT // 2 + 1)
    rising = (bins[None, :] - edges[:-2, None]) / (edges[1:-1] - edges[:-2])[:, None]
    falling = (edges[2:, None] - bins[None, :]) / (edges[2:] - edges[1:-1])[:, None]
    weights = np.maximum(0.0, np.minimum(rising, falling))
    return weights * (2.0 / (edges[2:] - edges[:-2]))[:, None]


FILTERS = mel_filters()
WINDOW = np.hanning(FFT + 1)[:-1]


def features(pcm: bytes) -> np.ndarray:
    """Whisper log-mel features of the last eight seconds, with silence added in front."""
    audio = np.frombuffer(pcm, dtype="<i2").astype(np.float64) / 32768.0
    audio = audio[-SAMPLES:]
    audio = np.pad(audio, (SAMPLES - len(audio), 0))
    audio = (audio - audio.mean()) / np.sqrt(audio.var() + 1e-7)
    padded = np.pad(audio, FFT // 2, mode="reflect")
    frames = np.lib.stride_tricks.sliding_window_view(padded, FFT)[::HOP]
    power = np.abs(np.fft.rfft(frames * WINDOW, axis=1)) ** 2
    log = np.log10(np.maximum(1e-10, FILTERS @ power.T))[:, :-1]
    log = np.maximum(log, log.max() - 8.0)
    return ((log + 4.0) / 4.0).astype(np.float32)[None]


def probability(session, pcm: bytes) -> float:
    (output,) = session.run(None, {"input_features": features(pcm)})[:1]
    return float(np.clip(np.asarray(output).reshape(-1)[0], 0.0, 1.0))
