"""Tells whether one enrolled person is the one talking, with WeSpeaker's CAM++ model.

A voiceprint identifies a person. It comes in with a request and goes out with the answer that made it, and nothing
here keeps it, writes it down or puts it in an error.
"""

import base64
import binascii
from typing import NamedTuple

import numpy as np

RATE = 16_000
# Starts every voiceprint. A print from another model means nothing here, so a new model needs a new name.
KIND = "campp-lm-1:"
SIZE = 512
STEP = 512  # What the voice check hears at once.
WINDOW = 2 * RATE
HOP = RATE
# Under a second of voice says too little about whose it is: "yes" and "stop" are always let through.
UNSURE_SECONDS = 1.0
# How alike a stretch must be to count as the person. Losing the person is worse than letting someone else through, so
# both are low: measured on 29 people, see "Whose Voice" in README.md.
SHORT_ALIKE = 0.10
ALIKE = 0.20
# In more than two seconds of voice, one second at least must be this much like the person, or none of it was them.
ALIKE_SOMEWHERE = 0.25
# Alike enough to stop the machine for: someone else rarely gets here, and the person does in about a second.
CLEAR = 0.35
# A piece of voice short enough to notice somebody else who says only part of a sentence, and how far apart they are.
PIECE = RATE * 3 // 2
PIECE_HOP = RATE // 2
# More voice than this is not looked at in pieces: that would hold up the words, and no command is as long.
PIECES_SECONDS = 15.0
# Every stretch of an enrollment has to be this much like the whole, or more than one person was talking.
CERTAIN = 0.35
ENROLL_SECONDS = 8.0
# Kept around the person's words, so that a cut never takes a syllable.
MARGIN = int(0.3 * RATE)
GAP = int(0.2 * RATE)


class BadVoiceprint(ValueError):
    """Not a voiceprint this model made."""


class Unusable(ValueError):
    """Audio that cannot make a voiceprint. The message is safe to answer with."""


class Verdict(NamedTuple):
    speaker: str  # "owner", "other", "unsure" (too short to tell) or "none" (no voice at all)
    score: float | None
    audio: np.ndarray  # What to listen to: the same array when nothing was dropped.
    dropped: float  # Seconds of other people taken out.
    quiet: float | None = None  # Seconds from the last word that may be the owner's to the end.

    @property
    def clear(self) -> bool:
        return self.speaker == "owner" and self.score is not None and self.score >= CLEAR


def unit(vector: np.ndarray) -> np.ndarray:
    return vector / max(float(np.linalg.norm(vector)), 1e-9)


def packed(vector: np.ndarray) -> str:
    return KIND + base64.b64encode(unit(vector).astype("<f2").tobytes()).decode()


def unpacked(text: str) -> np.ndarray:
    if not text.startswith(KIND):
        raise BadVoiceprint
    try:
        data = base64.b64decode(text[len(KIND) :], validate=True)
    except (binascii.Error, ValueError):
        raise BadVoiceprint from None
    if len(data) != SIZE * 2:
        raise BadVoiceprint
    vector = np.frombuffer(data, "<f2").astype(np.float32)
    if not np.isfinite(vector).all() or not 0.9 < float(np.linalg.norm(vector)) < 1.1:
        raise BadVoiceprint
    return unit(vector)


def voiced_only(audio: np.ndarray, voiced: np.ndarray) -> np.ndarray:
    return audio[np.repeat(voiced, STEP)[: len(audio)]]


def windows(length: int) -> list[tuple[int, int]]:
    """Two-second stretches a second apart. The last one ends where the audio does."""
    if length <= WINDOW:
        return [(0, length)]
    starts = [*range(0, length - WINDOW, HOP), length - WINDOW]
    return [(at, at + WINDOW) for at in starts]


def judge(embed, audio: np.ndarray, voiced: np.ndarray, owner: np.ndarray) -> Verdict:
    """What the owner said in this audio. voiced has one yes or no for every STEP samples."""
    places = np.flatnonzero(np.repeat(voiced, STEP)[: len(audio)])
    seconds = len(places) / RATE
    quiet = (len(audio) - 1 - places[-1]) / RATE if len(places) else None
    if not len(places):
        return Verdict("none", None, audio, 0.0)
    if seconds < UNSURE_SECONDS:
        return Verdict("unsure", None, audio, 0.0, quiet)
    # Silence says nothing about a voice, so the stretches are cut from the voiced parts put together.
    speech = audio[places]
    spans = windows(len(speech))
    prints = [embed(speech[start:end]) for start, end in spans]
    score = float(unit(np.sum(prints, axis=0)) @ owner)
    if len(spans) == 1:
        mine = np.array([score >= (ALIKE if len(speech) >= WINDOW else SHORT_ALIKE)])
        cells = np.zeros(len(speech), int)
    else:
        # Every second is judged by all the stretches that cover it together: steadier than any one of them.
        cells = np.minimum(np.arange(len(speech)) // HOP, (len(speech) - 1) // HOP)
        heard = list(zip(prints, spans))
        alike = np.array(
            [
                unit(np.sum([p for p, (start, end) in heard if start < at + HOP and end > at], axis=0)) @ owner
                for at in range(0, len(speech), HOP)
            ]
        )
        mine = (alike >= ALIKE) & (alike.max() >= ALIKE_SOMEWHERE)
    if not mine.any():
        return Verdict("other", score, audio[:0], seconds)
    if mine.all():
        return Verdict("owner", score, audio, 0.0, quiet)
    kept = mine[cells]
    keep = np.zeros(len(audio), bool)
    lost = places[~kept]
    edges = np.flatnonzero(np.diff(np.r_[False, kept, False]))
    for start, end in zip(edges[::2], edges[1::2]):
        keep[max(0, places[start] - MARGIN) : places[end - 1] + MARGIN] = True
    dropped = float((~keep[lost]).sum() / RATE)
    runs = np.flatnonzero(np.diff(np.r_[False, keep, False]))
    gap = np.zeros(GAP, audio.dtype)
    parts = [gap]
    for start, end in zip(runs[::2], runs[1::2]):
        parts += [audio[start:end], gap]
    return Verdict("owner", score, np.concatenate(parts), dropped, (len(audio) - 1 - places[kept][-1]) / RATE)


def throughout(embed, audio: np.ndarray, voiced: np.ndarray, owner: np.ndarray) -> tuple[float, float] | None:
    """How alike the last of the voice is, and how alike the least alike piece of it. For audio the owner speaks in.

    None when there is too much voice.
    """
    speech = voiced_only(audio, voiced)
    if len(speech) > PIECES_SECONDS * RATE:
        return None
    last = max(0, len(speech) - PIECE)
    pieces = [float(embed(speech[at : at + PIECE]) @ owner) for at in (*range(0, last, PIECE_HOP), last)]
    # The mean of two lengths is steadier than either.
    return (float(embed(speech[-RATE:]) @ owner) + pieces[-1]) / 2, min(pieces)


def enrolled(embed, audio: np.ndarray, voiced: np.ndarray) -> tuple[str, float]:
    """A voiceprint from someone talking alone, and the seconds of voice it was made from."""
    speech = voiced_only(audio, voiced)
    seconds = len(speech) / RATE
    if seconds < ENROLL_SECONDS:
        raise Unusable("too little speech")
    whole = unit(embed(speech))
    alike = [float(unit(embed(speech[start:end])) @ whole) for start, end in windows(len(speech))]
    if min(alike) < CERTAIN:
        raise Unusable("more than one voice, or too much noise")
    return packed(whole), seconds
