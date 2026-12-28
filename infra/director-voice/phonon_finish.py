"""Evens out finished speech while it streams: long pauses get shorter, and all of it gets louder.

The voice itself is not touched. Phonon speaks at about -22 LUFS and leaves around 0.8 seconds
between sentences; calls want about -16 LUFS and 0.4 seconds.
"""

import numpy as np

RATE = 24_000
BLOCK = RATE // 100
QUIET = 0.01
# In blocks of 10 ms. A sentence is made on its own, so its end and the next one's start are
# together one pause.
LEAD, PAUSE, TAIL = 5, 42, 37
HALF = PAUSE // 2
GAIN = 2.1
CEILING = 0.84
AHEAD = RATE // 100


class Finish:
    """One for each request. Everything pushed in comes out of `push` or, at the end, of `close`."""

    def __init__(self):
        self._rest = np.zeros(0, np.float32)
        self._kept: list[np.ndarray] = []  # The end of a pause, needed only if speech follows.
        self._quiet = 0
        self._speaking = False
        self._window = np.zeros(AHEAD, np.float32)

    def push(self, chunk) -> np.ndarray:
        sound = np.concatenate([self._rest, np.asarray(chunk, np.float32).reshape(-1)])
        whole = len(sound) // BLOCK * BLOCK
        self._rest = sound[whole:]
        return self._louder(self._shorter(sound[:whole]))

    def close(self) -> np.ndarray:
        end = self._shorter(self._rest)
        if self._speaking:
            end = np.concatenate([end, *self._kept[: TAIL - HALF]])
        return self._louder(np.concatenate([end, np.zeros(AHEAD, np.float32)]))

    def _shorter(self, sound: np.ndarray) -> np.ndarray:
        out = [np.zeros(0, np.float32)]
        for at in range(0, len(sound), BLOCK):
            block = sound[at : at + BLOCK]
            if np.abs(block).max() >= QUIET:
                out += [*self._kept, block]
                self._kept, self._quiet, self._speaking = [], 0, True
            elif self._speaking and self._quiet < HALF:
                out.append(block)
                self._quiet += 1
            else:
                self._kept = [*self._kept, block][-(HALF if self._speaking else LEAD) :]
        return np.concatenate(out)

    def _louder(self, sound: np.ndarray) -> np.ndarray:
        """Looks 10 ms ahead, so a peak is turned down smoothly instead of being cut flat."""
        window = np.concatenate([self._window, sound * GAIN])
        ready = len(window) - 2 * AHEAD
        if ready <= 0:
            self._window = window
            return np.zeros(0, np.float32)
        allowed = np.minimum(1, CEILING / np.maximum(np.abs(window), CEILING))
        lowest = np.lib.stride_tricks.sliding_window_view(allowed, AHEAD + 1).min(axis=1)
        total = np.cumsum(np.concatenate([[0.0], lowest]))
        level = (total[AHEAD + 1 :] - total[: -AHEAD - 1]) / (AHEAD + 1)
        self._window = window[ready:]
        return (window[AHEAD : AHEAD + ready] * level[:ready]).astype(np.float32)
