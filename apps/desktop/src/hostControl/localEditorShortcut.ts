// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off -- Local Electron lifecycle and operation identifiers.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import { createEditorFiles } from "./editorFiles.ts";
import { researchSite, publicSiteUrl } from "./editorResearch.ts";
import * as Electron from "electron";
import { EnvironmentId } from "@t3tools/contracts";
import type { HostControlController, LocalHostIdentity } from "./HostControlController.ts";
import type { LocalDirectorPermission, LocalDirectorPillState } from "./HostControlUi.ts";
import type { NoteMemory } from "./editorWorkflow.ts";
import { localEditorTrust } from "./localEditorTrust.ts";
import { beginEditorSession, correctionWords, isEditorInterruption } from "./localEditor.ts";
import {
  SPEAKER_VETO_CUTOFF,
  enrollSpeakerProfile,
  evaluateSpeakerVeto,
  sampleSpeakerAudio,
  speakerDistance,
  type SpeakerProfileToken,
} from "../voice/speakerVeto.ts";
import {
  STREAMING_SAMPLE_RATE,
  createStreamingSpeech,
  isStreamingCancelPhrase,
  isUsablePreview,
  type StreamingPreview,
} from "../voice/streamingSpeech.ts";

// Installation paths can change during Notepad updates. Reconfirm trust after an
// update without moving the owner’s existing notes into an inaccessible namespace.
export function editorBindings(ownerId: string, deviceId: string, appId: string, path?: string) {
  const hash = (fields: readonly string[]) =>
    NodeCrypto.createHash("sha256").update(fields.join("\0")).digest("hex");
  const identity = [ownerId, deviceId, appId];
  return { storage: hash(identity), trust: hash([...identity, path ?? ""]) };
}

const PERMISSION_NAMES: Record<LocalDirectorPermission, string> = {
  accessibility: "Accessibility",
  "screen-recording": "Screen Recording",
  microphone: "Microphone",
};

function formatMissingPermissionsDetail(missing: ReadonlyArray<LocalDirectorPermission>): string {
  const names = missing.map((item) => PERMISSION_NAMES[item]);
  const joined =
    names.length <= 1
      ? (names[0] ?? "Mac permission")
      : `${names.slice(0, -1).join(", ")} & ${names[names.length - 1]}`;
  return `Turn on ${joined} in System Settings, then click Retry.`;
}

function describeLocalEditorError(error: unknown, appName: string): LocalDirectorPillState {
  const message =
    error instanceof Error && error.message.trim()
      ? error.message.trim()
      : "Voice editing could not start.";
  const lower = message.toLowerCase();
  const missing: LocalDirectorPermission[] = [];
  if (lower.includes("accessibility")) missing.push("accessibility");
  if (lower.includes("screen recording")) missing.push("screen-recording");
  if (lower.includes("microphone") || lower.includes("notallowederror")) missing.push("microphone");
  if (missing.length > 0) {
    return {
      kind: "needs_permission",
      title: "Needs Permission",
      detail: formatMissingPermissionsDetail(missing),
      missing,
      retryable: true,
    };
  }
  if (
    appName === "TextEdit" &&
    error instanceof Error &&
    "code" in error &&
    error.code === "editor_unavailable"
  ) {
    return { kind: "error", title: "TextEdit Check Failed", detail: message, retryable: true };
  }
  if (message === "No verified editable field." && appName === "TextEdit") {
    return {
      kind: "error",
      title: "Focus the TextEdit Page",
      detail: "Click in a blank TextEdit page and retry.",
      retryable: true,
    };
  }
  if (lower.includes("blank document")) {
    return {
      kind: "error",
      title: "Blank document needed",
      detail: `Open a blank ${appName} document with the cursor inside it, then click Retry.`,
      retryable: true,
    };
  }
  if (lower.includes("focus changed")) {
    return {
      kind: "error",
      title: "Focus changed",
      detail: `Keep ${appName} focused while speaking, then click Retry.`,
      retryable: true,
    };
  }
  if (lower.includes("document changed")) {
    return {
      kind: "error",
      title: "Document changed",
      detail: `${appName} changed outside voice editing. Retry in a blank document.`,
      retryable: true,
    };
  }
  return {
    kind: "error",
    title: "Voice editing stopped",
    detail: message,
    retryable: true,
  };
}

export function formatAcceleratorForDisplay(accelerator: string, isMac: boolean): string {
  const tokens = accelerator.split("+").map((token) => token.trim());
  if (isMac) {
    return tokens
      .map((token) => {
        if (token === "CommandOrControl" || token === "Command" || token === "Super") return "⌘";
        if (token === "Alt" || token === "Option") return "⌥";
        if (token === "Shift") return "⇧";
        if (token === "Control" || token === "Ctrl") return "⌃";
        return token;
      })
      .join("");
  }
  return tokens.map((token) => (token === "CommandOrControl" ? "Ctrl" : token)).join("+");
}

export function installEditorShortcut(options: {
  controller: HostControlController;
  deviceId: string;
  userDataDirectory?: string;
  owner: () => Promise<string | null>;
  identify: (identity: LocalHostIdentity | null) => void;
  read: () => Promise<Float32Array>;
  readStream?: () => AsyncIterable<Float32Array>;
  onPreview?: (preview: StreamingPreview) => void;
  onPreviewClear?: () => void;
  /** Optional local speaker veto. Disabled by default; never grants access or blocks spoken stop/cancel. */
  speakerVeto?: {
    readonly enabled?: boolean;
    readonly profile: SpeakerProfileToken | null;
  };
  transcribe: (
    audio: Float32Array,
    signal: AbortSignal,
    kind?: "preview" | "final",
  ) => Promise<string>;
  shortcut?: string;
  shortcutLabel?: string;
  extraShortcuts?: ReadonlyArray<string>;
  checkPermissions?: () => Promise<ReadonlyArray<LocalDirectorPermission>>;
  openPermissionHelp?: (missing: ReadonlyArray<LocalDirectorPermission>) => void;
  onStatus?: (status: LocalDirectorPillState | null) => void;
  onPhase?: (phase: "listening" | "working") => void;
}) {
  const { controller } = options;
  const shortcut = options.shortcut ?? "CommandOrControl+Alt+Shift+F9";
  const extraShortcuts = (options.extraShortcuts ?? []).filter(
    (key) => key && key !== shortcut && key !== "CommandOrControl+Alt+Shift+F10",
  );
  const revokeKey = "CommandOrControl+Alt+Shift+F10";
  const setup = localEditorTrust(options.userDataDirectory);
  let temporary: { binding: string; workflows: boolean } | null = null;
  let memory: { binding: string; notes: NoteMemory } | null = null;
  let lifetime: AbortController | undefined;
  let epoch = 0;
  let busy = false;
  let pending: AbortController | undefined;
  let activeStream: ReturnType<typeof createStreamingSpeech> | undefined;
  const stop = () => {
    epoch++;
    lifetime?.abort();
    lifetime = undefined;
    activeStream?.cancel();
    activeStream = undefined;
    options.onPreviewClear?.();
    pending?.abort();
    pending = undefined;
    busy = false;
    options.identify(null);
    controller.revokeLocalTrust();
  };
  const reset = () => {
    temporary = null;
    memory = null;
    stop();
  };
  const revoke = () => {
    reset();
    if (!setup.clear())
      Electron.dialog.showErrorBox(
        "Local Director",
        "Editing stopped, but saved permission could not be removed. Retry revocation before restarting.",
      );
  };
  const activate = async () => {
    if (busy) {
      stop();
      options.onStatus?.(null);
      return;
    }
    const snapshot = controller.snapshot();
    if (snapshot.blockedUntil > Date.now()) {
      options.onStatus?.({
        kind: "error",
        title: "Host control blocked",
        detail: "Control is temporarily blocked after emergency stop. Try again later.",
        retryable: false,
      });
      return;
    }
    if (snapshot.state !== "none") {
      options.onStatus?.({
        kind: "error",
        title: "Session already active",
        detail: "Stop the current control session before starting Local Director.",
        retryable: true,
      });
      return;
    }
    const generation = ++epoch;
    busy = true;
    const current = () => epoch === generation;
    let targetAppName = "TextEdit";
    try {
      const ownerId = await options.owner();
      if (
        !current() ||
        !ownerId ||
        [ownerId, options.deviceId].some((id) => !id || id.trim() !== id || id.includes("\0"))
      ) {
        if (current()) {
          options.onStatus?.({
            kind: "error",
            title: "Sign in required",
            detail: "Sign in to CodeWrench before starting voice editing.",
            retryable: true,
          });
        }
        return;
      }
      const helper = await controller.localHelper();
      if (!current() || (helper.os !== "mac" && helper.os !== "windows")) return;
      const isMac = helper.os === "mac";
      const appId = isMac ? "com.apple.TextEdit" : "notepad.exe";
      const name = isMac ? "TextEdit" : "Notepad";
      targetAppName = name;
      const shortcutDisplay = options.shortcutLabel ?? formatAcceleratorForDisplay(shortcut, isMac);

      // Check OS permissions BEFORE checking the frontmost window so missing Screen Recording,
      // Accessibility, or Microphone never fails silently or gets masked by a null window title.
      let missingPermissions: ReadonlyArray<LocalDirectorPermission> = [];
      if (options.checkPermissions) {
        missingPermissions = await options.checkPermissions();
      } else {
        const rawPermissions = await helper.request({ op: "permissions" });
        const checked: LocalDirectorPermission[] = [];
        if (rawPermissions.accessibility === false) checked.push("accessibility");
        if (rawPermissions.screenRecording === false) checked.push("screen-recording");
        missingPermissions = checked;
      }
      if (!current()) return;
      if (missingPermissions.length > 0) {
        options.onStatus?.({
          kind: "needs_permission",
          title: "Needs Permission",
          detail: formatMissingPermissionsDetail(missingPermissions),
          missing: missingPermissions,
          retryable: true,
        });
        options.openPermissionHelp?.(missingPermissions);
        return;
      }

      const window = await helper.request({ op: "frontmost" });
      const app = window.app;
      if (!current()) return;
      if (!app || app.id !== appId || window.elevated) {
        options.onStatus?.({
          kind: "waiting",
          title: `Focus ${name}`,
          detail: window.elevated
            ? `Switch to a non-elevated blank ${name} document, then press ${shortcutDisplay} or click Retry.`
            : `Switch to a blank ${name} document, then press ${shortcutDisplay} or click Retry.`,
          retryable: true,
        });
        return;
      }
      const path = helper.os === "windows" ? app.executable : undefined;
      if (
        helper.os === "windows" &&
        (!path ||
          !/^[a-z]:\\(?:Windows\\(?:System32\\)?|Program Files\\WindowsApps\\Microsoft\.WindowsNotepad_[a-z0-9._-]+\\Notepad\\)notepad\.exe$/iu.test(
            path,
          ))
      ) {
        options.onStatus?.({
          kind: "error",
          title: "Unsupported Notepad path",
          detail: "Open standard Windows Notepad, then click Retry.",
          retryable: true,
        });
        return;
      }
      const identity = {
        ownerId,
        deviceId: options.deviceId,
        environmentId: EnvironmentId.make("local-editor-" + options.deviceId),
      };
      const { storage, trust: binding } = editorBindings(ownerId, options.deviceId, appId, path);
      let trusted = temporary?.binding === binding ? temporary : setup.read(binding);
      if (trusted === "unavailable") {
        // One bounded retry for a locked key store. Never cache a decrypted
        // grant or outlive a stop, account change, or switch of application.
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
        if (!current() || (await options.owner()) !== ownerId || !current()) return;
        const front = await helper.request({ op: "frontmost" });
        if (!current()) return;
        if (
          front.elevated ||
          front.app?.id !== appId ||
          front.app.pid !== app.pid ||
          (path && front.app.executable !== path) ||
          front.title !== window.title
        ) {
          throw new Error("Focus changed");
        }
        trusted = setup.read(binding);
        if (trusted === null) throw new Error("Approval changed. Start again.");
      }
      if (trusted === "unavailable" || trusted === "invalid") {
        options.onStatus?.({
          kind: "error",
          title: "Saved Approval Unavailable",
          detail:
            trusted === "invalid"
              ? "Reset approval in Local Director."
              : "Retry or reset Local Director approval.",
          retryable: trusted === "unavailable",
        });
        return;
      }
      if (!trusted) {
        const remember = setup.available();
        const revokeLabel = isMac ? "⌘⌥⇧F10" : "Ctrl+Alt+Shift+F10";
        const { response, checkboxChecked } = await Electron.dialog.showMessageBox({
          type: "none",
          title: "Local Director",
          message: "Allow Voice Editing in " + name + "?",
          detail: [
            "In a blank document, say “Director” to start a command. Speech stays local. The microphone stops after one minute.",
            ...(path ? [path] : []),
            ...(options.userDataDirectory
              ? [
                  "Optional tools can save, load and copy local notes and open or read the Acme Studio and Northwind Labs websites. Anyone nearby can correct an edit within eight seconds.",
                ]
              : []),
            `${shortcutDisplay} starts editing. Esc stops. ${revokeLabel} revokes access. Lock, sleep or quit to end temporary access.`,
            ...(remember ? ["Remember keeps access for this account and app on this device."] : []),
          ].join("\n\n"),
          ...(options.userDataDirectory
            ? {
                checkboxLabel: "Corrections, Notes and Research",
                checkboxChecked: false,
              }
            : {}),
          buttons: ["Cancel", "Allow for Now", ...(remember ? ["Remember"] : [])],
          cancelId: 0,
          defaultId: 0,
          noLink: true,
        });
        if (!current() || (response !== 1 && !(remember && response === 2))) {
          if (current()) options.onStatus?.(null);
          return;
        }
        if ((await options.owner()) !== ownerId || !current()) return;
        const workflows = Boolean(options.userDataDirectory && checkboxChecked === true);
        memory = null;
        temporary = null;
        if (response === 1) {
          temporary = { binding, workflows };
          options.onStatus?.({
            kind: "waiting",
            title: `Allowed for ${name}`,
            detail: `Switch back to your blank ${name} document, then press ${shortcutDisplay} or click Retry.`,
            retryable: true,
          });
        } else if (!setup.save(binding, workflows)) {
          Electron.dialog.showErrorBox(
            "Local Director",
            "Permission could not be saved. Press the setup shortcut again to retry or allow temporarily.",
          );
          options.onStatus?.({
            kind: "error",
            title: "Could not save approval",
            detail: "Retry or choose Allow for Now.",
            retryable: true,
          });
        } else {
          options.onStatus?.({
            kind: "waiting",
            title: `Remembered for ${name}`,
            detail: `Switch back to your blank ${name} document, then press ${shortcutDisplay} or click Retry.`,
            retryable: true,
          });
        }
        return;
      }
      if (!current() || controller.snapshot().state !== "none") return;
      if (memory?.binding !== binding) memory = { binding, notes: {} };
      options.identify(identity);
      if (!controller.grantLocalTrust({ ...identity, appId, ...(path ? { path } : {}) })) return;
      const session = new AbortController();
      lifetime = session;
      const notes =
        trusted.workflows && options.userDataDirectory
          ? NodePath.join(options.userDataDirectory, "Director Notes", storage)
          : undefined;
      const edit = await beginEditorSession({
        ...(notes
          ? {
              followUps: true,
              vocabulary: correctionWords(process.env.CODEWRENCH_EDITOR_WORDS),
              workflow: {
                notes: memory.notes,
                files: createEditorFiles(notes),
                signal: session.signal,
                research: researchSite,
                openSite: (site) => Electron.shell.openExternal(publicSiteUrl(site)),
                reveal: (name) =>
                  Electron.shell.showItemInFolder(NodePath.join(notes, name + ".txt")),
                onNoteExists: (name) => {
                  if (current() && Electron.Notification.isSupported())
                    new Electron.Notification({
                      title: "Local Director",
                      body: `Note “${name}” already exists. Say another name to save.`,
                    }).show();
                },
              },
            }
          : {}),
        controller,
        identity,
        helper,
        pid: app.pid,
        appId,
        current,
        id: () => NodeCrypto.randomUUID(),
        now: Date.now,
        monotonicNow: () => performance.now(),
      });
      options.onStatus?.(null);
      options.onPhase?.("listening");
      const speakerVetoEnabled = options.speakerVeto?.enabled === true;
      const passesSpeakerVeto = async (
        audio: Float32Array,
        transcript: string,
        signal: AbortSignal,
      ) => {
        if (!speakerVetoEnabled || isEditorInterruption(transcript)) return true;
        const verdict = await evaluateSpeakerVeto({
          enabled: true,
          profile: options.speakerVeto?.profile,
          probe: sampleSpeakerAudio(audio),
          signal,
        });
        return !signal.aborted && !verdict.veto;
      };

      if (options.readStream) {
        const stream = createStreamingSpeech({
          transcribe: (audio, kind, signal) => options.transcribe(audio, signal, kind),
        });
        activeStream = stream;
        stream.selectDestination(`${appId}:${app.pid}`);
        while (current() && controller.snapshot().state === "active") {
          const turn = new AbortController();
          pending = turn;
          let expiry: ReturnType<typeof setTimeout> | undefined;
          try {
            stream.beginTurn(options.onPreview ? { onPreview: options.onPreview } : undefined);
            const collected: Float32Array[] = [];
            let total = 0;
            let hasFrames = false;
            for await (const frame of options.readStream()) {
              if (!current() || turn.signal.aborted) return;
              stream.push(frame);
              hasFrames = true;
              if (speakerVetoEnabled) {
                collected.push(new Float32Array(frame));
                total += frame.length;
              }
            }
            if (!current() || turn.signal.aborted) return;
            if (!hasFrames) {
              stream.cancel();
              continue;
            }
            const start = performance.now();
            expiry = setTimeout(() => {
              turn.abort();
              stream.cancel();
            }, 5000);
            options.onPhase?.("working");
            const result = await stream.finish();
            if (
              !current() ||
              (await options.owner()) !== ownerId ||
              turn.signal.aborted ||
              performance.now() - start >= 5000
            )
              return;
            if (result.kind === "cancel") {
              await edit(result.text);
              return;
            }
            if (result.kind !== "final") continue;
            if (speakerVetoEnabled) {
              const merged = new Float32Array(total);
              let offset = 0;
              for (const frame of collected) {
                merged.set(frame, offset);
                offset += frame.length;
              }
              if (!(await passesSpeakerVeto(merged, result.text, turn.signal))) continue;
              if (!current()) return;
            }
            if (!(await edit(result.text))) return;
          } finally {
            if (expiry !== undefined) clearTimeout(expiry);
            if (pending === turn) pending = undefined;
            options.onPreviewClear?.();
            options.onPhase?.("listening");
          }
        }
      } else {
        while (current() && controller.snapshot().state === "active") {
          const samples = await options.read();
          if (!current()) return;
          if (!samples.length) continue;
          const start = performance.now();
          const turn = new AbortController();
          pending = turn;
          const expiry = setTimeout(() => turn.abort(), 5000);
          let transcript: string;
          options.onPhase?.("working");
          try {
            transcript = await options.transcribe(samples, turn.signal, "final");
          } finally {
            clearTimeout(expiry);
            if (pending === turn) pending = undefined;
          }
          if (
            !current() ||
            (await options.owner()) !== ownerId ||
            turn.signal.aborted ||
            performance.now() - start >= 5000 ||
            !current()
          )
            return;
          if (!(await passesSpeakerVeto(samples, transcript, turn.signal))) {
            options.onPhase?.("listening");
            continue;
          }
          if (!current()) return;
          const keep = await edit(transcript);
          options.onPhase?.("listening");
          if (!keep) return;
        }
      }
    } catch (error) {
      if (current()) {
        const status = describeLocalEditorError(error, targetAppName);
        if (options.onStatus) {
          options.onStatus(status);
          if (status.missing && status.missing.length > 0) {
            options.openPermissionHelp?.(status.missing);
          }
        } else {
          new Electron.Notification({
            title: "Local Director",
            body: status.detail,
          }).show();
        }
      }
    } finally {
      if (current()) stop();
    }
  };
  const registeredKeys: string[] = [];
  const unregisterAll = () => {
    for (const key of registeredKeys.splice(0)) {
      Electron.globalShortcut.unregister(key);
    }
  };
  if (!Electron.globalShortcut.register(revokeKey, revoke)) return;
  registeredKeys.push(revokeKey);
  const trigger = () => {
    void activate();
  };
  if (!Electron.globalShortcut.register(shortcut, trigger)) {
    unregisterAll();
    return;
  }
  registeredKeys.push(shortcut);
  for (const extra of extraShortcuts) {
    if (Electron.globalShortcut.register(extra, trigger)) {
      registeredKeys.push(extra);
    }
  }
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    reset();
    options.onStatus?.(null);
    unregisterAll();
    Electron.powerMonitor.off?.("lock-screen", reset);
    Electron.powerMonitor.off?.("suspend", reset);
    Electron.app.off?.("window-all-closed", reset);
  };
  Electron.powerMonitor.on("lock-screen", reset);
  Electron.powerMonitor.on("suspend", reset);
  Electron.app.on("window-all-closed", reset);
  Electron.app.once("before-quit", dispose);
  return {
    stop,
    revoke,
    activate,
    dispose,
    shortcut,
    isActive: () => busy,
    speakerVeto: {
      sample: sampleSpeakerAudio,
      enroll: enrollSpeakerProfile,
      distance: speakerDistance,
      cutoff: SPEAKER_VETO_CUTOFF,
    },
    streaming: {
      sampleRate: STREAMING_SAMPLE_RATE,
      isUsablePreview,
      isCancelPhrase: isStreamingCancelPhrase,
    },
  };
}
