"""Needs numpy, but no model: the models are replaced by fakes."""

import contextlib
import io
import json
import socket
import threading
import unittest
from unittest import mock

import numpy as np

import listening_worker as service
import turn_end
import whose_voice
from listening_audio import RATE, Unsupported, form_fields, pieces, prepared, read_wav, spelled

OWNER, OTHER = ((np.ones(RATE) * level).astype("<i2").tobytes() for level in (9_000, 3_000))
OWNER_PRINT = whose_voice.packed(np.eye(whose_voice.SIZE, dtype=np.float32)[0])
SPOKEN = (np.sin(np.arange(4_000) * 0.2) * 9_000).astype("<i2").tobytes()


class FakeEars(service.Ears):
    """The real order of work around a fake voice check and a fake Parakeet."""

    def __init__(self, chances=(0.9,), answers=("Ask Quen.",)):
        self.heard = []
        self.scored = []
        self.chances = chances
        self.answers = answers
        self.voice = self

    def run(self, _outputs, inputs):
        assert inputs["input"].shape == (1, 576)
        step = int(inputs["state"][0, 0, 0])
        chance = self.chances[step % len(self.chances)]
        return np.array([[chance]], np.float32), np.full((2, 1, 128), step + 1, np.float32)

    def recognize(self, audio):
        self.heard.append(audio)
        return self.answers[(len(self.heard) - 1) % len(self.answers)]

    def turn_end(self, pcm):
        self.scored.append(pcm)
        return 0.75

    def embed(self, audio):
        """The owner is loud and everyone else is not."""
        loud, there = np.abs(audio) > 0.2, np.abs(audio) > 0.01
        vector = np.zeros(whose_voice.SIZE, np.float32)
        vector[:2] = loud.sum(), 4 * (there & ~loud).sum()
        return whose_voice.unit(vector + 1e-6)


def wav(samples=SPOKEN, rate=RATE, kind=1, channels=1, bits=16, before=b"", size=None):
    fmt = b"".join(
        n.to_bytes(w, "little")
        for n, w in ((kind, 2), (channels, 2), (rate, 4), (rate * 2, 4), (2, 2), (bits, 2))
    )
    if kind == 0xFFFE:
        fmt += b"\x16\x00\x10\x00\x04\x00\x00\x00\x01\x00" + bytes(14)
    size = len(samples) if size is None else size
    body = b"WAVEfmt " + len(fmt).to_bytes(4, "little") + fmt + before
    return b"RIFF\xff\xff\xff\xff" + body + b"data" + size.to_bytes(4, "little") + samples


def form(audio, **fields):
    parts = [
        b'--XX\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\n'
        b"Content-Type: audio/wav\r\n\r\n" + audio
    ]
    for name, value in fields.items():
        parts.append(
            f'--XX\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}'.encode()
        )
    return b"\r\n".join([*parts, b"--XX--\r\n"])


def ask(ears, body, path="/v1/audio/transcriptions", length=None, voiceprint=None):
    answer = ask_whole(ears, body, path, length, voiceprint)
    return answer and answer[:2]


def ask_whole(ears, body, path="/v1/audio/transcriptions", length=None, voiceprint=None):
    head = f"POST {path} HTTP/1.1\r\nContent-Type: multipart/form-data; boundary=XX\r\n"
    if length != "none":
        head += f"Content-Length: {len(body) if length is None else length}\r\n"
    if voiceprint is not None:
        head += f"X-Voiceprint: {voiceprint}\r\n"
    client, server = socket.socketpair()
    handler = type("TestHandler", (service.Handler,), {"ears": ears})
    worker = threading.Thread(target=lambda: (handler(server, None, None), server.close()))
    worker.start()
    client.sendall(head.encode() + b"\r\n" + body)
    client.shutdown(socket.SHUT_WR)
    answer = b"".join(iter(lambda: client.recv(4096), b""))
    worker.join()
    client.close()
    head, _, body = answer.partition(b"\r\n\r\n")
    return (int(head.split()[1]), json.loads(body), head.decode()) if head else None


class Transcription(unittest.TestCase):
    def test_answers_the_form_the_app_sends(self):
        ears = FakeEars()
        body = form(wav(), language="en", vad_filter="true", prompt="Vocabulary: Qwen4, Codex.")
        self.assertEqual(ask(ears, body), (200, {"text": "Ask Qwen."}))
        self.assertEqual(len(ears.heard), 1)

    def test_sound_without_a_voice_gives_no_words(self):
        for chances in ((0.0,), (0.9, 0.1)):
            ears = FakeEars(chances)
            self.assertEqual(ask(ears, form(wav(SPOKEN * 5))), (200, {"text": ""}))
            self.assertEqual(ears.heard, [])
        self.assertEqual(ask(FakeEars((0.0,)), form(wav(b""))), (200, {"text": ""}))

    def test_hears_a_blank_clip_once_more_with_other_quiet_around_it(self):
        ears = FakeEars(answers=("", "Stop."))
        self.assertEqual(ask(ears, form(wav())), (200, {"text": "Stop."}))
        first, again = ears.heard
        self.assertEqual(len(first) - len(again), -int(0.1 * RATE))
        spoken = [int(np.abs(clip).argmax()) for clip in ears.heard]
        self.assertEqual(spoken[1] - spoken[0], int(0.4 * RATE))

    def test_never_shortens_a_piece_of_a_longer_recording(self):
        ears = FakeEars(answers=("",))
        ears.transcribe(np.ones(RATE * 40, np.float32))
        self.assertEqual(sum(map(len, ears.heard)), RATE * 40)

    def test_says_when_a_voice_gave_no_words(self):
        for chances, unclear in (((0.9,), True), ((0.0,), False)):
            status, answer, head = ask_whole(FakeEars(chances, answers=("",)), form(wav()))
            self.assertEqual((status, answer), (200, {"text": ""}))
            self.assertEqual("X-Unclear: voice" in head, unclear)

    def test_two_callers_each_get_their_own_words(self):
        together = threading.Barrier(2, timeout=10)

        class Echo(FakeEars):
            def recognize(self, audio):
                together.wait()
                return f"{len(audio) - int(1.2 * RATE)} samples."

        ears, answers = Echo(), {}

        def call(size):
            answers[size] = ask(ears, form(wav(SPOKEN[: size * 2])))

        callers = [threading.Thread(target=call, args=(size,)) for size in (2_000, 3_000)]
        for caller in callers:
            caller.start()
        for caller in callers:
            caller.join()
        for size in (2_000, 3_000):
            self.assertEqual(answers[size], (200, {"text": f"{size} samples."}))

    def test_a_stuck_decode_ends_the_process(self):
        ended = threading.Event()

        class Stuck:
            create_stream = mock.Mock()

            def decode_stream(self, _stream):
                assert ended.wait(10)

        ears = FakeEars()
        ears.words = Stuck()
        with mock.patch.object(service, "STUCK_SECONDS", 0.05):
            with mock.patch.object(service.os, "_exit", lambda code: ended.set()):
                service.Ears.recognize(ears, np.zeros(RATE, np.float32))
        self.assertTrue(ended.is_set())
        with mock.patch.object(service.os, "_exit") as leave:
            with service.restart_if_stuck():
                pass
        leave.assert_not_called()

    def test_leaves_everything_else_to_whisper(self):
        ears = FakeEars()
        for audio in (b"\x1aE\xdf\xa3 webm", b"", wav(channels=2), wav(bits=8), wav(kind=3), wav(rate=96_000)):
            self.assertEqual(ask(ears, form(audio))[0], 415)
        self.assertEqual(ask(ears, form(wav(), language="es"))[0], 415)
        self.assertEqual(ask(ears, form(wav())[:-8])[0], 415)
        self.assertEqual(ears.heard, [])

    def test_bounds_the_body_and_the_queue(self):
        ears = FakeEars()
        self.assertEqual(ask(ears, b"", length=service.MAX_FORM + 1)[0], 413)
        self.assertEqual(ask(ears, b"", length="none")[0], 411)
        self.assertIsNone(ask(ears, b"cut short", length=900))
        self.assertEqual(ask(ears, form(wav()), path="/v1/models")[0], 404)
        taken = [service.SLOTS.acquire(blocking=False) for _ in range(4)]
        self.assertEqual(taken, [True] * 4)
        self.assertEqual(ask(ears, form(wav()))[0], 503)
        for _ in taken:
            service.SLOTS.release()
        self.assertEqual(ask(ears, form(wav()))[0], 200)


class Audio(unittest.TestCase):
    def test_reads_what_recorders_write(self):
        plain, rate = read_wav(wav())
        self.assertEqual((len(plain), rate), (4_000, RATE))
        for other in (
            wav(kind=0xFFFE),
            wav(before=b"FLLR\x05\x00\x00\x00abcde\x00"),
            wav(size=0),
            wav(size=0xFFFFFFFF),
        ):
            np.testing.assert_array_equal(read_wav(other)[0], plain)
        with self.assertRaises(Unsupported):
            read_wav(wav()[:36])

    def test_resamples_without_folding_high_sounds_down(self):
        for rate in (8_000, 22_050, 24_000, 44_100, 48_000):
            time = np.arange(rate) / rate
            heard = prepared(np.sin(2 * np.pi * 1_000 * time).astype(np.float32), rate)
            self.assertAlmostEqual(len(heard) / RATE, 2.2, places=2)
            middle = heard[RATE : RATE + RATE // 2]
            loudest = np.abs(np.fft.rfft(middle)).argmax() * 2
            self.assertEqual(loudest, 1_000)
            self.assertAlmostEqual(float(np.abs(middle).max()), 1.0, places=1)
        time = np.arange(48_000) / 48_000
        high = prepared(np.sin(2 * np.pi * 11_000 * time).astype(np.float32), 48_000)
        self.assertLess(float(np.abs(high[RATE : RATE + RATE // 2]).max()), 0.01)

    def test_cuts_long_audio_where_it_is_quiet(self):
        audio = np.ones(RATE * 70, np.float32)
        audio[RATE * 25 : RATE * 25 + 3_200] = 0
        cut = pieces(audio)
        self.assertEqual(sum(map(len, cut)), len(audio))
        self.assertTrue(all(len(piece) <= RATE * 30 for piece in cut))
        self.assertAlmostEqual(len(cut[0]) / RATE, 25.1, delta=0.11)
        self.assertEqual(len(pieces(audio[: RATE * 30])), 1)

    def test_reads_quoted_boundaries_and_keeps_binary_whole(self):
        body = form(b"\r\n--X\r\n\r\n\x00", prompt="")
        fields = form_fields('multipart/form-data; charset=utf-8; boundary="XX"', body)
        self.assertEqual(fields, {"file": b"\r\n--X\r\n\r\n\x00", "prompt": b""})

    def test_spells_qwen_only_when_the_app_names_it(self):
        self.assertEqual(spelled("Quen and Quench.", "Qwen4"), "Qwen and Quench.")
        self.assertEqual(spelled("Quen.", "Codex"), "Quen.")


class TurnEnd(unittest.TestCase):
    def test_scores_the_samples_it_was_sent(self):
        ears = FakeEars()
        self.assertEqual(ask(ears, SPOKEN, "/v1/turn-end"), (200, {"probability": 0.75}))
        self.assertEqual(ears.scored, [SPOKEN])

    def test_refuses_what_the_model_cannot_take(self):
        ears = FakeEars()
        for size in (0, 3, turn_end.MAX_BYTES + 2):
            self.assertEqual(ask(ears, bytes(size), "/v1/turn-end")[0], 400)
        self.assertEqual(ears.scored, [])

    def test_short_audio_sits_at_the_end_of_the_window(self):
        result = turn_end.features(SPOKEN * 4)
        self.assertEqual(result.shape, (1, 80, 800))
        loudness = result[0].max(axis=0)
        self.assertLess(loudness[:690].max(), loudness[710:].min())


class WhoseVoice(unittest.TestCase):
    def test_the_owner_alone_is_heard_as_without_a_voiceprint(self):
        plain, ears = FakeEars(), FakeEars()
        body = form(wav(OWNER * 4))
        ask(plain, body)
        status, answer = ask(ears, body, voiceprint=OWNER_PRINT)
        self.assertEqual((status, answer["text"], answer["speaker"]), (200, "Ask Quen.", "owner"))
        self.assertEqual(answer["dropped_seconds"], 0)
        self.assertGreater(answer["score"], 0.99)
        np.testing.assert_array_equal(ears.heard[0], plain.heard[0])

    def test_someone_else_is_not_the_same_as_nobody(self):
        ears = FakeEars()
        status, answer, head = ask_whole(ears, form(wav(OTHER * 4)), voiceprint=OWNER_PRINT)
        self.assertEqual((status, answer["text"], answer["speaker"]), (200, "", "other"))
        self.assertNotIn("X-Unclear", head)  # Whisper would write down what they said.
        self.assertEqual(ears.heard, [])
        _, answer = ask(FakeEars((0.0,)), form(wav(OWNER * 4)), voiceprint=OWNER_PRINT)
        self.assertEqual((answer["text"], answer["speaker"]), ("", "none"))

    def test_leaves_out_whoever_goes_on_talking(self):
        for spoken in (OWNER * 4 + OTHER * 5, OTHER * 5 + OWNER * 4):
            ears = FakeEars(answers=("",))
            _, answer, head = ask_whole(ears, form(wav(spoken)), voiceprint=OWNER_PRINT)
            self.assertEqual(answer["speaker"], "owner")
            self.assertGreater(answer["dropped_seconds"], 2)
            self.assertNotIn("X-Unclear", head)
            self.assertGreaterEqual((ears.heard[0] > 0.2).sum(), 4 * RATE)
            self.assertLess((np.abs(ears.heard[0] - 3_000 / 32768) < 1e-3).sum(), 3 * RATE)

    def test_a_short_word_is_let_through(self):
        # Two steps of voice, then none.
        ears = FakeEars((0.9,) * 8 + (0.0,) * 100)
        _, answer = ask(ears, form(wav(OTHER)), voiceprint=OWNER_PRINT)
        self.assertEqual((answer["text"], answer["speaker"]), ("Ask Quen.", "unsure"))
        self.assertIsNone(answer["score"])

    def test_only_a_clear_match_says_so(self):
        for spoken, speaker, clear in ((OWNER * 4, "owner", True), (OTHER * 4, "other", False)):
            for body, path in ((form(wav(spoken)), "/v1/audio/transcriptions"), (spoken, "/v1/turn-end")):
                _, answer = ask(FakeEars(), body, path, voiceprint=OWNER_PRINT)
                self.assertEqual((answer["speaker"], answer["clear"]), (speaker, clear))
        _, answer = ask(FakeEars(), form(wav(OWNER * 4)))
        self.assertNotIn("clear", answer)

    def test_a_transcription_says_when_part_of_it_is_in_another_voice(self):
        _, alone = ask(FakeEars(), form(wav(OWNER * 6)), voiceprint=OWNER_PRINT)
        self.assertGreater(min(alone["ending"], alone["lowest"]), 0.99)
        # A second of somebody else is too little to be left out, and shows only here.
        _, finished = ask(FakeEars(), form(wav(OWNER * 8 + OTHER * 4)), voiceprint=OWNER_PRINT)
        self.assertEqual((finished["speaker"], finished["clear"]), ("owner", True))
        self.assertGreater(finished["score"], 0.8)
        self.assertLess(max(finished["ending"], finished["lowest"]), 0.4)
        for spoken in (OTHER * 4 + OWNER * 8, OWNER * 5 + OTHER * 3 + OWNER * 5):
            _, answer = ask(FakeEars(), form(wav(spoken)), voiceprint=OWNER_PRINT)
            self.assertEqual((answer["speaker"], answer["clear"]), ("owner", True))
            self.assertGreater(answer["ending"], 0.99)
            self.assertLess(answer["lowest"], 0.4)
        for body, path in ((form(wav(OTHER * 6)), "/v1/audio/transcriptions"), (OWNER * 4, "/v1/turn-end")):
            _, answer = ask(FakeEars(), body, path, voiceprint=OWNER_PRINT)
            self.assertFalse({"ending", "lowest"} & set(answer))
        # Too little of a voice, or none, to look at in parts.
        for spoken, chances in ((OWNER, (0.9,) * 8 + (0.0,) * 100), (OWNER * 4, (0.0,))):
            _, answer = ask(FakeEars(chances), form(wav(spoken)), voiceprint=OWNER_PRINT)
            self.assertIn(answer["speaker"], ("unsure", "none"))
            self.assertFalse({"ending", "lowest"} & set(answer))

    def test_a_long_recording_is_heard_as_ever_and_only_its_parts_are_not_looked_at(self):
        limit, step = int(whose_voice.PIECES_SECONDS * RATE), whose_voice.STEP
        voice = np.frombuffer(OWNER * 20, "<i2").astype(np.float32) / 32_768
        owner = whose_voice.unpacked(OWNER_PRINT)
        for steps, is_told in ((limit // step, True), (limit // step + 1, False)):
            marks = np.arange(len(voice) // step) < steps
            told = whose_voice.throughout(FakeEars().embed, voice, marks, owner)
            self.assertEqual(told is not None, is_told, steps)
        answers = {}
        # The quiet put around a recording counts as voice here, about a second of it.
        for seconds, told in ((13, 2), (16, 0), (28, 0)):
            ears = FakeEars()
            status, answer = ask(ears, form(wav(OWNER * seconds)), voiceprint=OWNER_PRINT)
            self.assertEqual((status, len({"ending", "lowest"} & set(answer))), (200, told))
            self.assertEqual(answer.pop("too_long", False), told == 0)
            self.assertGreaterEqual(sum(map(len, ears.heard)), seconds * RATE)
            answers[seconds] = {name: answer[name] for name in answer if name not in ("ending", "lowest")}
        self.assertEqual(answers[13] | {"text": ""}, answers[16] | {"text": ""})
        for answer in answers.values():
            self.assertTrue(answer["text"].startswith("Ask Quen."))
            self.assertEqual((answer["speaker"], answer["clear"]), ("owner", True))

    def test_words_arrive_when_looking_at_the_parts_fails(self):
        class Failing(FakeEars):
            def throughout(self, audio, owner):
                raise RuntimeError("private")

        with contextlib.redirect_stdout(io.StringIO()) as log:
            status, answer = ask(Failing(), form(wav(OWNER * 6)), voiceprint=OWNER_PRINT)
        self.assertEqual((status, answer["text"], answer["speaker"]), (200, "Ask Quen.", "owner"))
        self.assertFalse({"ending", "lowest", "too_long"} & set(answer))
        self.assertEqual(log.getvalue(), "listening failed: RuntimeError\n")

    def test_a_long_stretch_needs_one_second_that_is_more_alike(self):
        owner = np.eye(1, whose_voice.SIZE, dtype=np.float32)[0]

        def judged(alike, seconds):
            other = np.eye(1, whose_voice.SIZE, 1, dtype=np.float32)[0]
            heard = alike * owner + np.sqrt(1 - alike**2) * other
            audio = np.ones(seconds * RATE, np.float32)
            voiced = np.ones(len(audio) // whose_voice.STEP + 1, bool)
            verdict = whose_voice.judge(lambda _: heard, audio, voiced, owner)
            return verdict.speaker, verdict.clear

        self.assertEqual(judged(0.22, 2), ("owner", False))
        self.assertEqual(judged(0.22, 4), ("other", False))
        self.assertEqual(judged(0.30, 4), ("owner", False))
        self.assertEqual(judged(0.40, 4), ("owner", True))

    def test_the_end_of_a_turn_says_who_and_how_long_ago(self):
        ears = FakeEars()
        _, answer = ask(ears, OWNER * 4 + OTHER * 4, "/v1/turn-end", voiceprint=OWNER_PRINT)
        self.assertEqual((answer["probability"], answer["speaker"]), (0.75, "owner"))
        self.assertGreater(answer["quiet_ms"], 1000)
        self.assertLess(len(ears.scored[0]), len(OWNER) * 8)
        _, answer = ask(ears, OTHER * 4, "/v1/turn-end", voiceprint=OWNER_PRINT)
        self.assertEqual((answer["probability"], answer["speaker"]), (0.75, "other"))
        self.assertEqual(ears.scored[1], OTHER * 4)

    def test_makes_a_voiceprint_that_works(self):
        status, made = ask(FakeEars(), form(wav(OWNER * 10)), "/v1/voiceprint")
        self.assertEqual((status, sorted(made)), (200, ["seconds", "voiceprint"]))
        self.assertLess(len(made["voiceprint"]), 1500)  # It has to fit in the gateway's headers.
        _, answer = ask(FakeEars(), form(wav(OTHER * 4)), voiceprint=made["voiceprint"])
        self.assertEqual(answer["speaker"], "other")

    def test_refuses_audio_that_cannot_make_one(self):
        for audio, said in (
            (OWNER * 3, "too little speech"),
            (OWNER * 6 + OTHER * 6, "more than one voice, or too much noise"),
        ):
            answer = ask(FakeEars(), form(wav(audio)), "/v1/voiceprint")
            self.assertEqual(answer, (422, {"error": said}))
        self.assertEqual(ask(FakeEars(), form(b"m4a"), "/v1/voiceprint")[0], 415)
        self.assertEqual(ask(FakeEars(), form(wav(OWNER * 31)), "/v1/voiceprint")[0], 413)

    def test_a_voiceprint_it_cannot_read_never_costs_a_turn(self):
        for bad in ("", "other-model:AAAA", whose_voice.KIND + "AAAA", OWNER_PRINT[:-8] + "////////"):
            self.assertEqual(
                ask(FakeEars(), form(wav(OTHER * 4)), voiceprint=bad),
                (200, {"text": "Ask Quen.", "speaker": "unchecked"}),
            )
            self.assertEqual(
                ask(FakeEars(), OTHER * 4, "/v1/turn-end", voiceprint=bad),
                (200, {"probability": 0.75, "speaker": "unchecked"}),
            )

    def test_nothing_is_said_about_a_voiceprint(self):
        out, ears = io.StringIO(), FakeEars()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            for audio in (OWNER * 4, OTHER * 4):
                ask(ears, form(wav(audio)), voiceprint=OWNER_PRINT)
            ears.judge = mock.Mock(side_effect=ValueError(OWNER_PRINT))
            self.assertEqual(ask(ears, form(wav()), voiceprint=OWNER_PRINT)[0], 503)
        self.assertEqual(out.getvalue(), "listening failed: ValueError\n")


if __name__ == "__main__":
    unittest.main()
