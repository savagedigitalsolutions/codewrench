# @codewrench/voice-input

Portable TypeScript voice capture and recovery, with optional React 18/19 controls. No runtime dependencies beyond React for the `/react` entry point. DOM capture/player components target web and Electron; transcript, queue and polish logic also work in native adapters.

```tsx
import {
  createPcmCapture,
  createTranscriptState,
  transcriptReducer,
  createVoiceRecovery,
  PcmReplayQueue,
  pauseAllVoicePlayback,
} from "@codewrench/voice-input";
import {
  VoiceInputButton,
  RecordingStrip,
  VoiceMessagePlayer,
} from "@codewrench/voice-input/react";
import "@codewrench/voice-input/styles.css";
```

`VoiceInputButton` forwards its native button props and ref. Supply `state` (`idle`, `starting`, `recording`, `transcribing`, `recoverable`), `aria-label`, `title`, `onClick`, and `disabled` (for busy/recoverable states). Optional `rms` is actual normalized microphone RMS; `elapsedMs` comes from the host. It has no capture, clock, or idle animation. Its twelve bars use a fixed envelope scaled by the square root of RMS, with a static silence baseline under reduced motion. Busy states show a static hourglass. The outlined control is 44px idle and 146px while recording; it inherits the host font and neutral theme colors.

`RecordingStrip` is controlled: supply `mode` (`dictation` or `audio`), `status` (`dictating`, `recording`, `paused`, `reconnecting`), `elapsedMs`, actual normalized `rms`, `onStop`, `onCancel`, and audio `onPause`/`onResume`. Cancel remains available while other controls are disabled. RMS updates are capped at 20Hz and static with reduced motion. Timers belong to the host; subtract paused time. CSS inherits font and theme `--background`, `--foreground`, `--muted`, `--border`, `--primary`, `--radius`. Override `--vi-*` on the root when the host stores HSL channels instead of full color values.

`VoiceMessagePlayer` requires `src`, `messageId`, `accountId`, `deviceId`; include `environmentId` to isolate servers. Optional `transcript`, real normalized `peaks`, and `durationMs`. Without peaks it shows progress. It never autoplays. Speed is remembered per account; position per account/environment/device/message. Supply synchronous `storage` (`getItem`/`setItem`) for non-localStorage persistence and `onError` for failures. One player runs per JS realm; call `pauseAllVoicePlayback()` before recording. Cross-tab or cross-device arbitration belongs to the host. MediaRecorder WebM with unknown duration uses a separate muted end-seek probe, bounded to five seconds; no whole-file fetch or PCM decode is used. Probe failures are nonfatal local messages, and `onError` is reserved for actual media load/play failures. A supplied `durationMs` enables seeking immediately and skips the probe.

## Capture and transport

Call `createPcmCapture({sessionId,onFrame,onRms,onError})` and `start()` only from a user gesture. It emits 100ms mono PCM16 LE frames at 16kHz with zero-based `sequence`. The last frame can be shorter. `pause()` flushes and disables tracks; `resume()` is explicit. `stop()` flushes, disconnects and closes audio resources. A stopped instance never reacquires the mic. Permission-prompt cancellation stops any tracks returned later. Pass `workletUrl` if the bundler does not serve the module-relative worklet asset; `@codewrench/voice-input/pcm-worklet.js` is exported for hosting with a strict CSP. Unsupported sample rates fail visibly rather than sending incorrectly labelled PCM.

`PcmReplayQueue` retains copied frames until **processed** acknowledgement, with at most 30s retained. `push` validates session, sequence and duration. Its `send` adapter must tolerate disconnected transport by retaining frames in the queue; don't throw merely because a socket is disconnected. `onOverflow` must stop capture visibly. Persist each incoming frame before enqueueing; a frame returning `false` must remain in host recovery and must not be silently discarded. Queue overflow is terminal for that capture instance. `replay(afterSequence)` sends retained frames newer than the received acknowledgement; `acknowledge(sessionId, sequence)` releases only committed audio.

For Acme v1 map `frame.sequence + 1` to wire `seq`, encode `pcm` as base64. On ack use `queue.acknowledge(sessionId, processedSeq - 1)`, **never** `ackSeq`. On ready use `queue.replay(ackSeq - 1)`. Await capture stop before waiting for all received acknowledgements and sending `{type:'finish',lastSeq}`. Server restarts after committed data require explicit recovery/new session to avoid colliding segment IDs. Transport authentication/reconnect belongs to the host; the package never retries mic acquisition.

## Transcript, recovery and polish

`transcriptReducer(createTranscriptState(sessionId), event)` commits final segments once, rejects stale revisions/other sessions and keeps active revisions separately. `transcriptText(state)` includes active text by default; pass `{includeActive:false}` for committed text. Segment timestamps order out-of-order final events when present; otherwise final arrival order is retained. Final text is immutable.

`createVoiceRecovery({accountId,environmentId,conversationId},{onError})` uses IndexedDB. Await `saveDraft`, `appendChunk`, `readDraft`, `readChunks`, and `clear`; call `close` on disposal. Drafts need a monotonic revision. Stale writes return false; different-session drafts cannot replace recoverable data until explicit clear. Saves merge immutable committed segments. Chunk duplicates cannot overwrite original audio. Quota and storage errors reject as `RecoveryError` and notify `onError`; show that error while retaining the in-memory draft. Reads never clear data, expire it, or restart the microphone. Clear only on confirmed send or explicit discard. Account switching must close the previous store and create a store with the new scope.

`createPolishController({sessionId,request,onChange})`: use `setRaw(text,revision)`, `manualEdit(text)`, `setMode('verbatim'|'cleanup'|'polished')`, `polish`, `accept`, `reject`, `undo`, `getSnapshot`, `dispose`. Requests start at most every 5 seconds, one pending request at a time, with a 5-second deadline and abort signal. Adapters must honor abort to terminate network work. Snapshot includes raw text, displayed text, mode, revision, busy, error and suggestion. Identity fields from a server result are checked when present; manual edits, newer revisions, mode changes and undo invalidate pending results. Raw undo remains available after acceptance. `requiresAcceptance` or guard reasons hold suggestions for explicit accept; `guarded` suggestions require explicit acceptance; `unavailable` never applies. Only adapter-declared safe results (`requiresAcceptance:false`) apply directly. Acme currently requires acceptance for every changed suggestion. `verbatim` never calls a model. Nothing sends a chat message.

## Build and portable artifact

```sh
npm ci --workspaces=false
npm test
npm run typecheck
npm run artifact -- /absolute/output-directory
```

Export builds ESM/declarations, copies the worklet, then creates a deterministic npm tarball and `voice-input-artifact.json` with version, SHA256 and npm integrity. The tarball contains no workspace imports, node_modules or credentials. Verify `sha256sum -c *.tgz.sha256`, copy it into the consuming app's vendor directory, and pin a `file:vendor/codewrench-voice-input-0.1.1.tgz` dependency plus the app lockfile. `/source` and `/source/react` expose TypeScript for source-aware bundlers. Export never publishes or edits another app.

`VoiceInputButton` independently implements the circle-to-capsule layout in [molecule-lab-rushil’s 21st.dev voice-input](https://21st.dev/@molecule-lab-rushil/components/voice-input), inspected from its public example: outlined circular mic, stop square, twelve narrow bars and a padded `mm:ss` timer. It uses real RMS instead of the example’s random waveform, keeps the stop square still, and uses CSS content transitions without a motion dependency. `RecordingStrip` retains its separate status/action layout; `VoiceMessagePlayer` takes design direction from Delta Components’ MIT mp3-player. These controls use scoped CSS and no UI framework or video runtime.

Recovery pagination: `readChunks(sessionId, {afterSequence?: number, limit?: number})` uses an exclusive sequence lower bound and a cursor bounded to namespace/session. Default limit 128, maximum 512. Pass the last returned sequence for the next page; an empty result ends iteration. No whole-scope getAll is used.
