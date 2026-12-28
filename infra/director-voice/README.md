# Director Voice Service

What speaks and listens on Director calls. It runs on the CodeWrench server, and what is said never leaves it.

| Part                  | Runs As                                           | Job                                                                    |
| --------------------- | ------------------------------------------------- | ---------------------------------------------------------------------- |
| `gateway.mjs`         | `cw-voice-route` on `127.0.0.1:8881`              | Checks each request and picks the service                              |
| `phonon_worker.py`    | `cw-phonon-worker`, private socket, no network    | Phonon 31M, voice Zoey, on the processor                               |
| `kokoro_worker.py`    | `cw-voice-worker`, container, no network          | Kokoro on the graphics card, the backup voice                          |
| `listening_worker.py` | `cw-listening-worker`, private socket, no network | Parakeet turns speech into text; Smart Turn hears when someone is done |

Zoey won a blind listening test of five voices on 2026-12-23.

## Asking for Speech

`POST /v1/audio/speech` returns 24 kHz mono 16-bit PCM as it is made.
Phonon’s speech is made louder on the way out, from about -22 to -16 LUFS, and no pause is longer than
0.42 seconds (`phonon_finish.py`). The backup voice is sent as it is.

| Field   | Values                                                                                     |
| ------- | ------------------------------------------------------------------------------------------ |
| `model` | `kokoro` (default) or `phonon`                                                             |
| `voice` | `zoey` for `phonon`; `af_heart` and six others for `kokoro`                                |
| `input` | Up to 2,400 characters                                                                     |
| `speed` | 0.75 to 1.5. Phonon goes no slower than 0.86 and no faster than 1.25, where it stays clear |
| `reply` | Optional. The same short id on every piece of one spoken reply                             |

`X-Voice-Model` on the answer says which voice spoke.

**A reply never changes voice partway.** The gateway remembers which voice began each `reply`:

- Phonon is down when a reply starts: Kokoro speaks the whole reply.
- Pieces of one reply sent together wait for the first one to get a voice.
- Phonon hangs: after 2.5 seconds a new reply goes to Kokoro.
- Phonon stops partway: the next piece waits up to 5 seconds for it to restart, then fails with 502 or 503. The app should stop speaking and leave the words on screen.

## Asking What Was Said

`POST /v1/audio/transcriptions` takes the form the app already sends (`file`, `language`, `vad_filter`, `prompt`) and
returns `{"text": ...}`. `X-Listening-Model` on the answer says who heard it: `parakeet` or `whisper`.

Parakeet hears English in a 16-bit mono WAV, 8 to 48 kHz. Whisper, on `127.0.0.1:11440`, gets the same request when:

- the audio is anything else, such as the m4a some phones send;
- the worker is down or busy;
- the worker has not answered after 1 second, plus 1 second for every 400 KB of audio. Whoever finishes first is used;
- someone spoke and no words came out (`X-Unclear` on the worker's answer).

Parakeet answers noise with a "Yeah." or "Okay.", which could approve something nobody approved. So Silero first checks
for a voice, and without one the text is empty and Whisper is not asked. Neither audio nor words are logged or stored.

Around one short word Parakeet often answers nothing, and how much quiet surrounds the word decides it. So the worker
adds 0.6 s of quiet at both ends, and tries once more with other quiet when nothing came out. Of 1,647 recordings of
people saying "yes", "no" or "stop", 11 are now lost instead of 249.

The gateway takes six transcriptions and six turn-end checks at a time. The worker takes four transcriptions, and the
rest go to Whisper. A decode that has not ended after 60 seconds ends the worker, and systemd starts it again.

`POST /v1/turn-end` takes up to 8 seconds of 16 kHz mono 16-bit PCM and returns `{"probability": 0.0 .. 1.0}` that the
person is done. It has no backup: when the worker is down it answers 503 and the app decides by the length of the pause.

Both take an optional `X-Voiceprint` header: see [Whose Voice](#whose-voice).

Whisper unloads after five idle minutes, so speech, such as a call's greeting, makes the gateway send it half a second of
silence, at most every four minutes. It is then loaded by the time someone talks. The services also have
`MemorySwapMax=0`: on a busy server, half of the listening service had gone to disk and first words took ten seconds.

`GET /health` is 200 when a call can speak. `X-Listening-Model` on it says who would listen: `parakeet`, `whisper` or
`none`.

To use it, set these on the CodeWrench server:

```sh
CODEWRENCH_LOCAL_VOICE_STT_URL=http://127.0.0.1:8881
CODEWRENCH_LOCAL_TURN_URL=http://127.0.0.1:8881
```

Natural Voice needs no setting: while it is on, replies are always asked of the gateway on port 8881, wherever
`CODEWRENCH_LOCAL_VOICE_TTS_URL` points. If the gateway listens on another port, set `CODEWRENCH_NATURAL_VOICE_URL` to its
address. Only an address on this machine is used.

## Whose Voice

The worker can listen to one person and leave out everyone else. It compares voices with WeSpeaker's CAM++ model, on this
machine.

`POST /v1/voiceprint` takes the same form as a transcription, with one person talking for about 15 to 20 seconds (at
least 8 of them speech, at most 30 in all):

| Answer | Body                                                                               |
| ------ | ---------------------------------------------------------------------------------- |
| 200    | `{"voiceprint": "campp-lm-1:...", "seconds": 16.4}`; the text is 1,379 characters  |
| 422    | `{"error": ...}`: `too little speech`, or `more than one voice, or too much noise` |
| 413    | More than 30 seconds                                                               |
| 415    | Not a 16-bit mono WAV                                                              |
| 503    | Busy or down. There is no backup                                                   |

Send that text as `X-Voiceprint` with a transcription or a turn-end check. The answer is the usual one and also has:

- `speaker`: `owner`; `other`, someone spoke and it was not them, so `text` is empty; `unsure`, under a second of voice,
  so it was let through; `none`, no voice at all; or `unchecked`, this worker cannot read that voiceprint;
- `clear`: whether the match is good enough to stop the Director for;
- `score`: how alike the voices are, up to 1, or `null`;
- `ending` and `lowest`, on a transcription in the person's voice only, with at most 15 seconds of voice: how alike the
  last second or so of the voice is, and the least alike second and a half anywhere in it;
- `too_long`, instead of those two, when there was more voice than that;
- `dropped_seconds`: how much of other people was cut out before Parakeet listened;
- `quiet_ms`, on turn-end only: how long ago the person's own last word ended, whoever has talked since. It is missing for
  `other` and `none`.

`probability` is about the person's own words, except for `other`, where it is about whoever spoke. An answer without
`speaker` came from Whisper, which cannot tell voices apart. With no `X-Voiceprint`, nothing here runs.

There are two standards on purpose. Words are kept on a weak match, because a stricter one loses the person on a poor phone
line. Cutting the Director off needs a `clear` one. In 120 replays of each kind, someone else talking near the phone cut in
within 8 seconds about 80% of the time on a weak match and 7% on a clear one. The person was as quick either way: about 0.9
seconds close to the phone and 1.2 across the room.

A voiceprint identifies a person, so treat it as private data. The worker keeps nothing between requests, neither process
logs it, and the gateway never gives it to Whisper. Whoever calls the gateway must keep the header out of logs and traces.

With a voiceprint, the worker gets half as long again before Whisper is asked, and twice that on top before Whisper's
answer is used, because Whisper writes down everyone in the room. That is never more than about 22 seconds, so the longest
clips still get an answer. If the worker is down, the call goes on with Whisper, unfiltered.

This is a filter for a noisy room, not a lock. Never use `speaker` on its own to decide who may do something: its limits
favor the person (see `whose_voice.py`), so it takes many strangers for them. Commands on a computer need `speaker: owner`,
`clear`, a `score` of at least 0.40, an `ending` of at least 0.35 and a `lowest` of at least 0.30 (the `COMMAND_` limits in
`apps/server/src/voice/VoiceLock.ts`). An answer without them, one from Whisper or from an older worker for instance,
never starts a command. Neither does a recording with more than 15 seconds of voice, and the person is told that it was
too long.

The limits were chosen on 40 people and measured on 40 others, in pieces of speech with 1 to 3 seconds of voice. All 80
read audiobooks aloud. The room, the noise and the phone lines were simulated. Nothing was measured with a real microphone
at a computer, or with people speaking commands. The figures are from the 40 people the limits were not chosen on:

| How It Was Heard                               | Other People Accepted | The Person Refused   | Sentences Finished by Somebody Else |
| ---------------------------------------------- | --------------------- | -------------------- | ----------------------------------- |
| Near a computer (clean, in a room, with noise) | 0.5% (347 of 74,880)  | 9.1% (127 of 1,392)  | 2.9% (62 of 2,160)                  |
| Those and two poor phone lines                 | 0.3% (384 of 124,800) | 34.9% (809 of 2,320) | 2.0% (62 of 3,120)                  |

Somebody else in the same sentence, near a computer, without a pause and equally loud. Each kind was tried 720 times:

| Who Spoke, in Seconds                  | Accepted | With the `score` Alone |
| -------------------------------------- | -------- | ---------------------- |
| The person 2, somebody else 1.5        | 1.0%     | 79%                    |
| The person 1, somebody else 1          | 3.1%     | 40%                    |
| The person 3, somebody else 1          | 4.6%     | 95%                    |
| Somebody else 1.5, the person 2        | 3.6%     | 94%                    |
| Somebody else 1, the person 1          | 21%      | 45%                    |
| The person 1.5, else 1, the person 1.5 | 15%      | 90%                    |
| The person 1, else 1.5, the person 1   | 4.0%     | 41%                    |

`ending` is the mean of two likenesses, of the last second and of the last second and a half, because one length alone lets
through more or refuses the person more. Both fields are worked out while Parakeet writes down the words. On the busy
server that adds 6 to 39 ms to a transcription with up to 8 seconds of voice, and nothing that could be measured with 14.
With 28 seconds it added about 190 ms, so above 15 they are left out. A turn-end check does not ask.

Do not take the figures for a forecast. Which of the two rows should count was decided after the first results were known,
and about 45 versions of the rule were compared on the same 40 people, which makes the one that was kept look better than
it is. With the 80 people divided in 200 other ways and the limit for `lowest` chosen again each time, the first row stayed
within 1% of others accepted, 10% of the person refused and 5% of finished sentences 75% of the time. In the other 25% it
was always the person who was refused too often, up to 18.8%. Others stayed under 1% in all 200. New limits need recordings
of new people.

A command needs a turn that names the computer (`deviceId`). Of the clients we ship only the desktop app sends one, so a
call from a phone or a browser starts no command. The server does not enforce that: it takes the `deviceId` from anybody
signed in with full access. A poor microphone or a wireless headset on the computer itself is not recognized, and is
nearer to the second row. Poor sound costs the person more than it helps others: on the phone lines alone 0.1% of other
people were accepted, and the person was refused 73% of the time. A voice learned over a poor phone line and then used near
a computer refused the person 30% of the time on the `score` alone, so it is best learned at the computer.

It is still no lock:

- A recording of the person passes.
- About a second of somebody else, right before the person or in the middle of their sentence, still passes 15% to 21% of the
  time. That is time for a word or two.
- A beginning or an ending of under a second by somebody else was not measured: the person says "Could you please open", for
  example, and somebody else says "Mail". The room was simulated too.
- Somebody who sounds much like them can pass. One pair of the 3,120 passed 56% of the time. Relatives were not tested.
- People of the same sex pass more often: 0.9% of the time.
- Under a second of voice nobody passes. With about 1.1 seconds the person is refused 14% of the time, with 3 seconds 8%.
- It is uneven. 13 of 60 people were refused more than 10% of the time, and one of them 79%. Somebody who is refused often
  should say "Learn my voice" again at the computer, and speak a full sentence instead of two words. Do not lower the limits
  for them: they are the same for everybody else who speaks.

The known gaps of the filter itself:

- It cannot take apart two people talking at the same moment.
- Audio with under a second of voice in all is let through, whoever spoke.
- Words too quiet for the voice detector (0.4) are written down without a likeness check. That was not measured, and is
  older than `ending` and `lowest`.
- A very short phrase next to someone else's long one can be lost. With 3 seconds of another voice 0.3 seconds before or
  after it, the person was kept in 247 of 320 phrases of 0.6 seconds, 311 of 320 of 0.9 seconds and all 640 of 1.3
  seconds or more.
- Someone else talking alone is still taken for the person at times: 15% of 4-second turns and 20% of 8-second ones.
- On a poor phone line the person is lost more often: 7% of 2-second turns and 2% of 4-second ones. Clear or in loud
  noise, it is 4% or less.
- It was measured on recordings of 29 to 40 strangers. Relatives with similar voices were not tested.

The scripts behind these numbers are not in this repository, because they need recordings that are too large for it.

## Install, Check and Undo

Root runs these files, so run them from a copy that only root can change and that is the merged commit. `install.sh`
refuses any other kind of folder. In a clone of this repository:

```sh
commit=...   # the merged commit
copy=/root/director-voice-$commit
sudo install -d -m 700 -o root -g root "$copy"
git archive "$commit" infra/director-voice | sudo tar -x --no-same-owner --strip-components=2 -C "$copy"

# Compares the copy with GitHub. No output means every file is the same.
diff <(gh api "repos/{owner}/{repo}/contents/infra/director-voice?ref=$commit" --jq '.[] | "\(.sha) \(.name)"') \
  <(sudo bash -c 'export LC_ALL=C; cd "$1" && for file in *; do echo "$(git hash-object "$file") $file"; done' _ "$copy")
```

| Command, After `sudo "$copy/install.sh"` | What It Does                                                                                                   |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `install MODEL_DIR`                      | Phonon and the gateway. Files and checksums: `model.sha256`                                                    |
| `check-listening MODEL_DIR`              | Starts only the listening service, in its real sandbox, compares what it hears in `check.wav`, and removes it  |
| `install-listening MODEL_DIR`            | Makes the same check, then puts in the gateway that can listen. Files and checksums: `listening.sha256`        |
| `undo-listening`                         | Removes the listening service. The gateway stays and Whisper hears calls, so the settings above keep working   |
| `undo-listening --gateway`               | Also puts back the gateway and unit from before listening, with Phonon. Remove the two settings above first    |
| `undo`                                   | Removes Phonon and returns to the gateway from before Phonon. While the gateway that listens is in, that stays |

On a computer that never had these services, run `install` before `install-listening`. It also makes the gateway start
with the computer. `undo` then removes the gateway, because there was none before.

To go all the way back, run `undo-listening --gateway`, then `undo`. If your session drops during
`undo-listening --gateway`, run it again. The way back is kept in `before-listening` and
`before-phonon` in `/opt/cw-voice`. Installed models stay there too.

`MODEL_DIR` may belong to anyone: the files are copied into root's folder first and checked there, and links are
refused. Each command that restarts the gateway waits for ten quiet seconds, because a restart cuts whatever is being
said. If an install fails, is stopped with Ctrl-C or loses its session, the gateway that was running comes back and
nothing half-done stays. If `install-listening` fails where listening was already installed, Whisper hears calls until
it succeeds, unless it stopped at the files: then the service that was running stays.

To update listening, `MODEL_DIR` needs every file in `listening.sha256` again, including `campplus-lm.onnx`. To go back to
an earlier version, run `install-listening` from a copy of that version's commit.

The model comes from `gradium/phonon-31m-en` at `92741c5b07d085ff840e26fea8ce43110b87852f` and the voice from
`gradium/phonon-voices` at `48cc4f312168a83651a71485b58640f09ad4bc36`. Both are Apache 2.0.
`voices/voices.jsonl` holds only Zoey's line.

What `listening.sha256` lists comes from:

| Files                                             | Source                                                                                                                                                                               | License                   |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------- |
| `parakeet/`; `check.wav` is its `test_wavs/0.wav` | NVIDIA Parakeet Unified EN 0.6B, int8, from `csukuangfj2/sherpa-onnx-nemo-parakeet-unified-en-0.6b-int8-non-streaming` on Hugging Face at `8c3a10fb13408c7a7054f6898958bf1c64a8d6c7` | NVIDIA Open Model License |
| `silero-vad-v6.2.onnx`                            | `snakers4/silero-vad` tag `v6.2`, `src/silero_vad/data/silero_vad.onnx`                                                                                                              | MIT                       |
| `smart-turn-v3.2-cpu.onnx`                        | `pipecat-ai/smart-turn-v3` at `f766f81d3cfdf7737ac64aad813d91bbfd56bf93`                                                                                                             | BSD 2-Clause              |
| `campplus-lm.onnx`                                | WeSpeaker CAM++ trained on VoxCeleb, `wespeaker_en_voxceleb_CAM++_LM.onnx` in the sherpa-onnx release `speaker-recongition-models` (their spelling)                                  | CC BY 4.0                 |

The sherpa-onnx release on GitHub with the same name was replaced on 2026-12-25 and no longer matches.

Silero stays at v6.2: v5.1.2 and v6.3 took some noise for a voice.

```sh
python3 phonon_text.test.py
python3 phonon_finish.test.py      # needs numpy
python3 listening_worker.test.py   # needs numpy
node --test gateway.check.mjs install.check.mjs
```

`kokoro_worker.py`, `run-kokoro-worker` and `cw-voice-worker.service` are copies of what is installed. `install.sh` does not touch them.
