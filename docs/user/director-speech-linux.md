# Set Up Call Speech on Linux

With **Natural Conversation** on, Director calls use a voice and a listener that run on the
computer that runs your CodeWrench server. These services provide both. What you say, and what the
Director says, is turned into sound and text on that computer and nowhere else.

This guide covers speech only. The Director's answers come from a language model, which is set up
separately; without one, you can [choose a provider](./director.md#choose-what-answers-calls). If you would rather not run speech yourself, leave **Natural Conversation** off and
[use a voice provider](./director.md#call-the-director).

You need an administrator (`sudo`) account and should be comfortable in a terminal.

## What Each Service Does

| Service               | What It Does                                                                           | Needed                   |
| --------------------- | -------------------------------------------------------------------------------------- | ------------------------ |
| `cw-voice-route`      | The gateway. CodeWrench talks to it, and it passes each request to the right service   | Yes                      |
| `cw-phonon-worker`    | Speaks, with the Phonon model and a voice called Zoey                                  | Yes                      |
| `cw-listening-worker` | Turns speech into text, and hears when you have finished and whether it is you talking | Yes                      |
| `cw-voice-worker`     | A backup voice, Kokoro, in a container on an NVIDIA graphics card                      | No, and not covered here |

The gateway answers only on the computer itself, at `127.0.0.1:8881`. The speaking and listening
services have no network access at all. None of them stores or logs what is said.

The gateway can also use a Whisper service on `127.0.0.1:11440` as a backup listener. That is
optional too, and not covered here.

Without the backups, a reply that cannot be spoken stays on your screen, and audio that the listener
cannot take is not understood.

## What You Need

- **Linux with systemd**, on a 64-bit Intel or AMD processor (x86-64).
- **Python 3.14**, as `python3`, with its `venv` module. The installer accepts only packages built
  for this version.
- **Node 22 or later** at `/usr/bin/node`.
- `curl`, `git`, `tar` and `ss`. The sound check below also uses `aplay`, from `alsa-utils`.
- **About 2 GB of free disk space.** The models are a 770 MB download, and about 1.1 GB is in use
  after the install.
- **An internet connection for the install.** Calls do not need one for speech.

No graphics card is needed. Speaking and listening run on the processor.

These are the most each service may use. They are limits, not what a call normally takes:

| Service               | Memory | Processor Threads |
| --------------------- | ------ | ----------------- |
| `cw-voice-route`      | 256 MB | No limit set      |
| `cw-phonon-worker`    | 2 GB   | 6                 |
| `cw-listening-worker` | 3 GB   | 12                |

Three people on calls at the same moment can keep all 12 listening threads busy. We have not
measured the smallest computer that keeps up with one call.

## Install

### 1. Download the Models

Run this in a folder with enough space. It makes a folder called `director-models`:

```sh
set -eu
models=$PWD/director-models
hf=https://huggingface.co
mkdir -p "$models/speaking/model" "$models/speaking/voices/voices" "$models/listening/parakeet"

# Speaking
cd "$models/speaking"
from=$hf/gradium/phonon-31m-en/resolve/92741c5b07d085ff840e26fea8ce43110b87852f
for file in config.json default-voice.safetensors model.safetensors tokenizer.json; do
  curl -fL -o "model/$file" "$from/$file"
done
from=$hf/gradium/phonon-voices/resolve/48cc4f312168a83651a71485b58640f09ad4bc36
voice=NbpkqMVS3CJeq2j8
curl -fL -o "voices/voices/$voice.safetensors" "$from/voices/$voice.safetensors"
curl -fL "$from/voices.jsonl" | grep "$voice" > voices/voices.jsonl

# Listening
cd "$models/listening"
from=$hf/csukuangfj2/sherpa-onnx-nemo-parakeet-unified-en-0.6b-int8-non-streaming/resolve/8c3a10fb13408c7a7054f6898958bf1c64a8d6c7
for file in encoder.int8.onnx decoder.int8.onnx joiner.int8.onnx tokens.txt; do
  curl -fL -o "parakeet/$file" "$from/$file"
done
curl -fL -o check.wav "$from/test_wavs/0.wav"
curl -fL -o campplus-lm.onnx \
  https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/wespeaker_en_voxceleb_CAM++_LM.onnx
curl -fL -o silero-vad-v6.2.onnx \
  https://raw.githubusercontent.com/snakers4/silero-vad/v6.2/src/silero_vad/data/silero_vad.onnx
curl -fL -o smart-turn-v3.2-cpu.onnx \
  "$hf/pipecat-ai/smart-turn-v3/resolve/f766f81d3cfdf7737ac64aad813d91bbfd56bf93/smart-turn-v3.2-cpu.onnx"
```

Save it as a file and run it with `bash`, so that a failed download stops it. The spelling
`recongition` is correct: it is part of the address. The installer checks every file before it uses
it.

Each model has its own license. Phonon is Apache 2.0, Parakeet is under the NVIDIA Open Model
License, Silero is MIT, Smart Turn is BSD 2-Clause and CAM++ is CC BY 4.0.

### 2. Make a Copy Only Root Can Change

The installer runs as root, so it refuses to start from a folder that anyone else can change. In a
clone of the CodeWrench repository:

```sh
commit=$(git rev-parse HEAD)
copy=/root/director-voice-$commit
sudo install -d -m 700 -o root -g root "$copy"
git archive "$commit" infra/director-voice | sudo tar -x --no-same-owner --strip-components=2 -C "$copy"
```

Use the same terminal for the steps below, so `$copy` keeps its value.

### 3. Install Speaking, Then Listening

Keep this order, because the first command also sets up the gateway that the second one needs. Use the
full path to your `director-models` folder:

```sh
sudo "$copy/install.sh" install /path/to/director-models/speaking
sudo "$copy/install.sh" install-listening /path/to/director-models/listening
```

Each one ends with “Installed.” If one fails, it says why and puts back the gateway that was
running. If there was none before, it leaves none.

### 4. Tell CodeWrench to Use It

Give the CodeWrench server these three values:

```sh
CODEWRENCH_LOCAL_VOICE_TTS_URL=http://127.0.0.1:8881
CODEWRENCH_LOCAL_VOICE_STT_URL=http://127.0.0.1:8881
CODEWRENCH_LOCAL_TURN_URL=http://127.0.0.1:8881
```

If CodeWrench runs [in the background](./background-service.md), run
`systemctl --user edit t3code.service` and add:

```ini
[Service]
Environment=CODEWRENCH_LOCAL_VOICE_TTS_URL=http://127.0.0.1:8881
Environment=CODEWRENCH_LOCAL_VOICE_STT_URL=http://127.0.0.1:8881
Environment=CODEWRENCH_LOCAL_TURN_URL=http://127.0.0.1:8881
```

Then run `t3 service restart`. A restart interrupts agents that are working, so choose a quiet
moment. Without the first value, CodeWrench looks for the backup voice and says that calls are not
ready.

Last, turn on **Natural Conversation** under **Agents > Manage > Director switches**. It applies
from your next call.

## Check That It Works

```sh
curl -i http://127.0.0.1:8881/health
```

Look for `200` in the first line, which means a call can speak, and for
`X-Listening-Model: parakeet`, which means it can listen.

To hear the voice, make a short recording. It is raw sound, so tell your player the format:

```sh
curl -f -H 'Content-Type: application/json' -o hello.pcm \
  -d '{"model":"phonon","voice":"zoey","input":"Hello. I am ready."}' \
  http://127.0.0.1:8881/v1/audio/speech
aplay -f S16_LE -r 24000 -c 1 hello.pcm
```

Then call the Director and say something.

## Update

Repeat steps 1, 2 and 3 with the newer version of the repository. The installer waits until nobody
has used the voice for ten seconds, because a restart cuts off whatever is being said.

## Undo

First remove the three values from step 4 and restart CodeWrench. Then, in this order:

```sh
sudo "$copy/install.sh" undo-listening --gateway
sudo "$copy/install.sh" undo
```

This removes listening, then speaking, and puts back the gateway from before each one. If this
computer had no gateway before, the last command removes it too.

The models and programs stay in `/opt/cw-voice`, so a new install can use them. Delete that folder
yourself once you are sure you no longer need it.

To stop using only the listener and keep the voice, run `sudo "$copy/install.sh" undo-listening`.
Calls then listen only through the Whisper backup, or [on your Mac](#speech-without-the-services).

## If Something Goes Wrong

| What You See                                               | What to Do                                                                                                                      |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `Run this from a folder with mode 700`                     | Make the copy again as in step 2, and run the installer from there.                                                             |
| `There is no gateway to listen through yet`                | Install speaking first, then listening, as in step 3.                                                                           |
| `Phonon is the only voice the gateway has`                 | Run `undo-listening --gateway` first, then `undo`.                                                                              |
| `FAILED` beside a file name                                | Delete the file and run step 1 again. If it fails again, its publisher has changed it: update CodeWrench and start from step 1. |
| `No matching distribution found` or a message about hashes | `python3` is not version 3.14, or the processor is not x86-64. Check with `python3 --version` and `uname -m`.                   |
| `never became ready`                                       | Read the lines printed below it, or run `journalctl -u cw-phonon-worker -n 50` or `journalctl -u cw-listening-worker -n 50`.    |
| `A call has been using the voice for five minutes`         | End the call and run the command again. Nothing was changed on the gateway.                                                     |
| `The gateway does not answer well`                         | Run `journalctl -u cw-voice-route -n 50`. Check that Node is at `/usr/bin/node` and that nothing else uses port 8881.           |
| `X-Listening-Model: none`                                  | The listener is not running. Run `systemctl status cw-listening-worker`.                                                        |
| The Director speaks but does not understand you            | Check the values in step 4, and that CodeWrench was restarted after you added them.                                             |
| Replies come late or break up                              | The computer is busy. Check it with `top`. Speech needs free processor time while you talk.                                     |

## Speech Without the Services

When these services are set up, calls always use them. When one is missing, your device can fill in:

| Missing   | What Fills In                                                                         |
| --------- | ------------------------------------------------------------------------------------- |
| Speaking  | An English voice installed on your computer or phone                                  |
| Listening | The Mac app, using Apple's speech recognition on the Mac. Your voice stays on the Mac |

Dictate a message once in the Mac app so it can ask for speech recognition access, then call. On
other computers, type during the call instead.

Your device sounds less natural and is slower to notice that you have finished. It also cannot check
that it is you talking, so while your voice check is on, calls need the listening service.

## What Is Not Supported Yet

- **Mac and Windows.** These services run only on Linux.
- **Listening on a Windows computer.** The Whisper program that comes with the Windows app for
  dictation could do it, but calls do not use it yet. It needs a downloaded model, and words would
  arrive only after you stop talking.
- **ARM processors**, such as a Raspberry Pi or an ARM server.
- **Any Python version other than 3.14.**
- **Languages other than English**, for both speaking and listening.
- **Another voice.** Zoey is the only one the installer sets up.
- **A one-step install.** The models and the copy for root are made by hand, as above.
- **The backup voice and the backup listener.** The installer does not set them up.
- **A speech service on another computer.** CodeWrench uses only an address on its own computer.
