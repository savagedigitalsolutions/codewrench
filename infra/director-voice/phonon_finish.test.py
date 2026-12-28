"""python3 phonon_finish.test.py"""

import unittest

import numpy as np

from phonon_finish import AHEAD, BLOCK, CEILING, GAIN, RATE, Finish


def tone(seconds, level=0.2):
    return (level * np.sin(np.arange(int(seconds * RATE)) * 2 * np.pi * 220 / RATE)).astype("f4")


def rest(seconds):
    return np.zeros(int(seconds * RATE), "f4")


def run(sound, size):
    finish = Finish()
    out = [finish.push(sound[at : at + size]) for at in range(0, len(sound), size)]
    return np.concatenate([*out, finish.close()])


class FinishTest(unittest.TestCase):
    def test_same_sound_however_it_arrives(self):
        sound = np.concatenate([rest(0.2), tone(0.5, 0.6), rest(0.9), tone(0.333), rest(0.6)])
        whole = run(sound, len(sound))
        for size in (7, 240, 1920, 5001):
            np.testing.assert_allclose(run(sound, size), whole, atol=1e-5)

    def test_long_pauses_shrink_and_short_ones_stay(self):
        a, b = tone(0.5), tone(0.3)
        for before, after in ((0.8, 0.42), (0.3, 0.3)):
            out = run(np.concatenate([a, rest(before), b]), 1920)
            self.assertAlmostEqual(len(out) / RATE, 0.8 + after, delta=0.021)

    def test_one_sentence_after_another_leaves_one_pause(self):
        sentence = np.concatenate([rest(0.15), tone(0.5), rest(0.7)])
        self.assertAlmostEqual(len(run(sentence, 1920)) / RATE, 0.05 + 0.5 + 0.37, delta=0.021)

    def test_speech_is_louder_and_otherwise_unchanged(self):
        sound = tone(0.5, 0.2)
        np.testing.assert_allclose(run(sound, 1000)[: len(sound)], sound * GAIN, atol=1e-5)

    def test_peaks_stay_under_the_ceiling_without_flat_tops(self):
        sound = np.concatenate([tone(0.2, 0.1), tone(0.1, 0.99), tone(0.2, 0.1)])
        out = run(sound, 1920)
        self.assertLessEqual(np.abs(out).max(), CEILING + 1e-6)
        self.assertLess(np.sum(np.abs(out) > CEILING * 0.9999), 60)

    def test_nothing_is_lost_at_the_end(self):
        for extra in (1, BLOCK - 1, AHEAD + 3):
            sound = np.concatenate([tone(0.3), np.full(extra, 0.3, "f4")])
            self.assertAlmostEqual(float(run(sound, 500)[len(sound) - 1]), 0.3 * GAIN, places=4)

    def test_silence_alone_and_nothing_at_all(self):
        self.assertLessEqual(np.abs(run(rest(1), 1920)).max(initial=0), 0)
        self.assertEqual(np.abs(Finish().close()).max(initial=0), 0)


if __name__ == "__main__":
    unittest.main()
