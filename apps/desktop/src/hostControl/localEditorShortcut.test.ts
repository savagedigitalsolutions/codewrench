// @effect-diagnostics nodeBuiltinImport:off -- Isolated desktop profile fixtures.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, it, expect, vi } from "vite-plus/test";
import { bannerBounds } from "./controlArea.ts";
import { statusPillBounds, type LocalDirectorPillState } from "./HostControlUi.ts";
import { editorBindings, installEditorShortcut } from "./localEditorShortcut.ts";

const fake = vi.hoisted(() => ({
  available: vi.fn(() => true),
  encrypt: vi.fn((text: string) => Buffer.from(Buffer.from(text).map((byte) => byte ^ 91))),
  decrypt: vi.fn((bytes: Buffer) => Buffer.from(bytes.map((byte) => byte ^ 91)).toString()),
  error: vi.fn(),
  keys: new Map<string, () => void>(),
  events: new Map<string, () => void>(),
  prompt: vi.fn(async () => ({ response: 1, checkboxChecked: false })),
  begin: vi.fn(),
  edit: vi.fn(async (_text?: string) => false),
}));
vi.mock("electron", () => ({
  safeStorage: {
    isEncryptionAvailable: fake.available,
    encryptString: fake.encrypt,
    decryptString: fake.decrypt,
  },
  globalShortcut: {
    unregister: (key: string) => fake.keys.delete(key),
    register: (key: string, fn: () => void) => fake.keys.set(key, fn),
  },
  powerMonitor: { on: (key: string, fn: () => void) => fake.events.set(key, fn) },
  app: { on: vi.fn(), once: (key: string, fn: () => void) => fake.events.set(key, fn) },
  dialog: { showMessageBox: fake.prompt, showErrorBox: fake.error },
  Notification: Object.assign(vi.fn(), { isSupported: () => false }),
}));
vi.mock("./localEditor.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./localEditor.ts")>();
  return {
    ...actual,
    correctionWords: () => new Set<string>(),
    beginEditorSession: async (options: unknown) => {
      fake.begin(options);
      return fake.edit;
    },
  };
});

let directory: string;
beforeEach(() => {
  directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "editor-"));
});
afterEach(() => {
  NodeFS.rmSync(directory, { recursive: true, force: true });
  fake.keys.clear();
  fake.events.clear();
  fake.available.mockReturnValue(true);
  vi.useRealTimers();
  fake.prompt.mockReset();
  fake.decrypt.mockReset();
  vi.clearAllMocks();
});

it.each(["lock", "suspend", "revoke", "shortcut", "deadline"])(
  "cancels pending speech on %s and rejects late results",
  async (reason) => {
    const enabled = reason === "lock" || reason === "suspend" || reason === "revoke";
    fake.prompt.mockResolvedValueOnce({ response: 1, checkboxChecked: enabled });
    const pending = Promise.withResolvers<string>();
    const transcribe = vi.fn((_audio: Float32Array, _signal: AbortSignal) => pending.promise);
    let active = false;
    const controller = {
      snapshot: () => ({ state: active ? "active" : "none", blockedUntil: 0 }),
      localHelper: async () => ({
        os: "mac",
        request: async () => ({ app: { id: "com.apple.TextEdit", pid: 42 } }),
      }),
      grantLocalTrust: () => (active = true),
      revokeLocalTrust: () => {
        active = false;
      },
    };
    installEditorShortcut({
      controller: controller as unknown as Parameters<
        typeof installEditorShortcut
      >[0]["controller"],
      deviceId: "test",
      userDataDirectory: directory,
      owner: async () => "owner",
      identify: vi.fn(),
      read: async () => new Float32Array([1]),
      transcribe,
    });
    const activate = fake.keys.get("CommandOrControl+Alt+Shift+F9")!;
    activate();
    await vi.waitFor(() => expect(fake.prompt).toHaveBeenCalledTimes(1));
    expect(fake.prompt).toHaveBeenCalledWith(expect.objectContaining({ checkboxChecked: false }));
    expect(fake.begin).not.toHaveBeenCalled();
    expect(transcribe).not.toHaveBeenCalled();
    if (reason === "deadline") vi.useFakeTimers();
    activate();
    await vi.waitFor(() => expect(transcribe).toHaveBeenCalledTimes(1));
    const options = fake.begin.mock.calls[0]![0];
    expect(Boolean(options.workflow)).toBe(enabled);
    expect(Boolean(options.followUps)).toBe(enabled);
    expect(typeof options.monotonicNow).toBe("function");
    if (enabled) expect(options.workflow.signal.aborted).toBe(false);
    if (reason === "lock") fake.events.get("lock-screen")!();
    if (reason === "suspend") fake.events.get("suspend")!();
    if (reason === "revoke") fake.keys.get("CommandOrControl+Alt+Shift+F10")!();
    if (reason === "shortcut") activate();
    if (reason === "deadline") {
      await vi.advanceTimersByTimeAsync(5000);
      vi.useRealTimers();
    }
    expect(transcribe.mock.calls[0]![1].aborted).toBe(true);
    if (enabled) expect(options.workflow.signal.aborted).toBe(true);
    pending.resolve("Director type exactly late");
    await pending.promise;
    await vi.waitFor(() => expect(active).toBe(false));
    if (reason === "lock") {
      activate();
      await vi.waitFor(() => expect(fake.prompt).toHaveBeenCalledTimes(2));
    }
    expect(fake.edit).not.toHaveBeenCalled();
    expect(active).toBe(false);
  },
);

it("reprompts after an executable change while preserving the same owner’s notes", () => {
  const first = editorBindings("alice", "desktop", "notepad.exe", "version1");
  const updated = editorBindings("alice", "desktop", "notepad.exe", "version2");
  expect(updated.trust).not.toBe(first.trust);
  expect(updated.storage).toBe(first.storage);
  expect(editorBindings("bob", "desktop", "notepad.exe", "version1").storage).not.toBe(
    first.storage,
  );
  expect(editorBindings("alice", "other", "notepad.exe", "version1").storage).not.toBe(
    first.storage,
  );
});

it("clamps the active-control banner width within narrow displays while centering it", () => {
  expect(bannerBounds({ x: 0, y: 0, width: 1440, height: 900 })).toEqual({
    x: 460,
    y: 6,
    width: 520,
    height: 56,
  });
  expect(bannerBounds({ x: 0, y: 0, width: 390, height: 844 })).toEqual({
    x: 8,
    y: 6,
    width: 374,
    height: 56,
  });
});

function desktop(os: "mac" | "windows", executable = "C:\\Windows\\System32\\notepad.exe") {
  const statuses: Array<LocalDirectorPillState | null> = [];
  const grant = vi.fn(() => true);
  const front = { pid: 42 };
  const finished = vi.fn();
  const controller = {
    snapshot: () => ({ state: "none", blockedUntil: 0 }),
    localHelper: async () => ({
      os,
      request: async () => ({
        app:
          os === "mac"
            ? { id: "com.apple.TextEdit", pid: front.pid }
            : { id: "notepad.exe", executable, pid: 42 },
      }),
    }),
    grantLocalTrust: grant,
    revokeLocalTrust: finished,
  };
  const shortcut = installEditorShortcut({
    controller: controller as unknown as Parameters<typeof installEditorShortcut>[0]["controller"],
    onStatus: (status) => statuses.push(status),
    deviceId: "device",
    userDataDirectory: directory,
    owner: async () => "owner",
    identify: vi.fn(),
    read: vi.fn(),
    transcribe: vi.fn(),
  })!;
  const press = async () => {
    finished.mockClear();
    fake.keys.get("CommandOrControl+Alt+Shift+F9")!();
    await vi.waitFor(() => expect(finished).toHaveBeenCalled());
  };
  return { press, grant, shortcut, statuses, front };
}

it.each(["mac", "windows"] as const)(
  "restores only explicit %s setup and F10 removes it across launches",
  async (os) => {
    const workflows = os === "windows";
    fake.prompt.mockResolvedValueOnce({ response: 2, checkboxChecked: workflows });
    const first = desktop(os);
    await first.press();
    expect(first.grant).not.toHaveBeenCalled();
    expect(fake.prompt).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultId: 0,
        cancelId: 0,
        checkboxChecked: false,
        buttons: ["Cancel", "Allow for Now", "Remember"],
      }),
    );
    fake.events.get("before-quit")!();
    const second = desktop(os);
    await second.press();
    expect(Boolean(fake.begin.mock.calls[0]![0].workflow)).toBe(workflows);
    fake.events.get("lock-screen")!();
    fake.events.get("suspend")!();
    await second.press();
    expect(second.grant).toHaveBeenCalledTimes(2);
    expect(fake.prompt).toHaveBeenCalledTimes(1);
    fake.keys.get("CommandOrControl+Alt+Shift+F10")!();
    const third = desktop(os);
    await third.press();
    expect(third.grant).not.toHaveBeenCalled();
    expect(fake.prompt).toHaveBeenCalledTimes(2);
  },
);

it("rejects a changed Windows path and clears stored setup on account revocation", async () => {
  fake.prompt.mockResolvedValueOnce({ response: 2, checkboxChecked: true });
  await desktop("windows").press();
  const changed = desktop("windows", "C:\\Windows\\notepad.exe");
  await changed.press();
  expect(changed.grant).not.toHaveBeenCalled();
  changed.shortcut.revoke();
  await desktop("windows").press();
  expect(fake.prompt).toHaveBeenCalledTimes(3);
});

it("never remembers cancellation or temporary permission when encryption is unavailable", async () => {
  fake.available.mockReturnValue(false);
  fake.prompt.mockResolvedValueOnce({ response: 0, checkboxChecked: true });
  const first = desktop("mac");
  await first.press();
  await first.press();
  expect(first.grant).not.toHaveBeenCalled();
  expect(fake.prompt).toHaveBeenCalledWith(
    expect.objectContaining({ buttons: ["Cancel", "Allow for Now"] }),
  );
  fake.available.mockReturnValue(true);
  await desktop("mac").press();
  expect(fake.prompt).toHaveBeenCalledTimes(3);
  expect(fake.encrypt).not.toHaveBeenCalled();
});

it("rejects a late remember response after revocation", async () => {
  const consent = Promise.withResolvers<{ response: number; checkboxChecked: boolean }>();
  fake.prompt.mockReturnValueOnce(consent.promise);
  const first = desktop("mac");
  const pending = first.press();
  await vi.waitFor(() => expect(fake.prompt).toHaveBeenCalled());
  first.shortcut.revoke();
  consent.resolve({ response: 2, checkboxChecked: true });
  await pending;
  expect(fake.encrypt).not.toHaveBeenCalled();
  expect(first.grant).not.toHaveBeenCalled();
});

it("rechecks saved consent on every activation and fails closed on corrupt or unreadable data", async () => {
  fake.prompt.mockResolvedValueOnce({ response: 2, checkboxChecked: true });
  const profile = desktop("mac");
  await profile.press();
  const file = NodePath.join(directory, NodeFS.readdirSync(directory)[0]!);
  const encrypted = NodeFS.readFileSync(file);
  const payload = fake.encrypt.mock.calls[0]![0];
  expect(encrypted.includes(payload)).toBe(false);
  const { trust } = editorBindings("owner", "device", "com.apple.TextEdit");
  expect(JSON.parse(payload)).toEqual({ version: 1, binding: trust, workflows: true });
  fake.prompt.mockResolvedValue({ response: 0, checkboxChecked: false });
  try {
    for (const record of [
      "invalid",
      JSON.stringify({ version: 2, binding: trust, workflows: true }),
      JSON.stringify({ version: 1, binding: trust, workflows: "false" }),
      JSON.stringify({ version: 1, binding: trust }),
      ...[
        editorBindings("other", "device", "com.apple.TextEdit"),
        editorBindings("owner", "other", "com.apple.TextEdit"),
        editorBindings("owner", "device", "notepad.exe"),
      ].map(({ trust: binding }) => JSON.stringify({ version: 1, binding, workflows: true })),
    ]) {
      NodeFS.writeFileSync(file, Buffer.from(Buffer.from(record).map((byte) => byte ^ 91)));
      await profile.press();
      expect(profile.grant).not.toHaveBeenCalled();
    }
    NodeFS.writeFileSync(file, encrypted);
    fake.decrypt
      .mockImplementationOnce(() => {
        throw new Error("key unavailable");
      })
      .mockImplementationOnce(() => {
        throw new Error("still unavailable");
      });
    await profile.press();
    expect(profile.grant).not.toHaveBeenCalled();
    await profile.press();
    expect(profile.grant).toHaveBeenCalledTimes(1);
    NodeFS.writeFileSync(file, "broken");
    await profile.press();
    expect(profile.grant).toHaveBeenCalledTimes(1);
  } finally {
    fake.prompt.mockResolvedValue({ response: 1, checkboxChecked: false });
  }
});

it("does not grant a temporary fallback after encryption fails", async () => {
  fake.encrypt.mockImplementationOnce(() => {
    throw new Error("key unavailable");
  });
  fake.prompt.mockResolvedValueOnce({ response: 2, checkboxChecked: true });
  const profile = desktop("mac");
  await profile.press();
  expect(fake.error).toHaveBeenCalledOnce();
  expect(NodeFS.readdirSync(directory)).toEqual([]);
  await profile.press();
  expect(fake.prompt).toHaveBeenCalledTimes(2);
  expect(profile.grant).not.toHaveBeenCalled();
});

it("blocks reuse after a failed removal until revocation succeeds", async () => {
  fake.prompt.mockResolvedValueOnce({ response: 2, checkboxChecked: false });
  const profile = desktop("mac");
  await profile.press();
  const file = NodePath.join(directory, NodeFS.readdirSync(directory)[0]!);
  const bytes = NodeFS.readFileSync(file);
  NodeFS.unlinkSync(file);
  NodeFS.mkdirSync(file);
  profile.shortcut.revoke();
  expect(fake.error).toHaveBeenCalledOnce();
  NodeFS.rmdirSync(file);
  NodeFS.writeFileSync(file, bytes);
  await profile.press();
  expect(fake.prompt).toHaveBeenCalledOnce();
  expect(profile.grant).not.toHaveBeenCalled();
  profile.shortcut.revoke();
  expect(NodeFS.existsSync(file)).toBe(false);
});

it("streams display-only previews and guarantees stop cancels delayed final results", async () => {
  fake.prompt.mockResolvedValueOnce({ response: 1, checkboxChecked: false });
  const previews: Array<{ readonly kind: "partial"; readonly text: string }> = [];
  const finalDeferred = Promise.withResolvers<string>();
  const transcribe = vi.fn(
    (_audio: Float32Array, _signal: AbortSignal, kind?: "preview" | "final") =>
      kind === "preview" ? Promise.resolve("Director type hello") : finalDeferred.promise,
  );
  let active = false;
  let readOnce = false;
  const voiced = new Float32Array(14_400);
  for (let i = 0; i < voiced.length; i++)
    voiced[i] = Math.sin((2 * Math.PI * 220 * i) / 16_000) * 0.25;

  const controller = {
    snapshot: () => ({ state: active ? "active" : "none", blockedUntil: 0 }),
    localHelper: async () => ({
      os: "mac",
      request: async () => ({ app: { id: "com.apple.TextEdit", pid: 42 } }),
    }),
    grantLocalTrust: () => (active = true),
    revokeLocalTrust: () => {
      active = false;
    },
  };
  const handle = installEditorShortcut({
    controller: controller as unknown as Parameters<typeof installEditorShortcut>[0]["controller"],
    deviceId: "stream-test",
    userDataDirectory: directory,
    owner: async () => "owner",
    identify: vi.fn(),
    read: async () => new Float32Array(),
    readStream: async function* () {
      if (readOnce) return;
      readOnce = true;
      yield voiced;
      // Yield microtasks like a live microphone so the preview resolves before end-of-turn.
      await Promise.resolve();
      await Promise.resolve();
    },
    onPreview: (p) => previews.push(p),
    transcribe,
  })!;

  const activate = fake.keys.get("CommandOrControl+Alt+Shift+F9")!;
  activate();
  await vi.waitFor(() => expect(fake.prompt).toHaveBeenCalledTimes(1));
  activate();
  await vi.waitFor(() =>
    expect(previews).toEqual([{ kind: "partial", text: "Director type hello" }]),
  );
  expect(fake.edit).not.toHaveBeenCalled();

  // Stopping while final decode is pending beats the delayed result.
  handle.stop();
  finalDeferred.resolve("Director type exactly stale");
  await Promise.resolve();
  await Promise.resolve();
  expect(fake.edit).not.toHaveBeenCalled();
});

it("applies optional speaker veto to edits while never blocking spoken stop commands", async () => {
  fake.prompt.mockResolvedValueOnce({ response: 1, checkboxChecked: false });
  const synth = (baseHz: number, tilt: number, v: number) => {
    const pcm = new Float32Array(32_000);
    for (let i = 0; i < pcm.length; i++) {
      const t = i / 16_000;
      const env = 0.2 + 0.8 * Math.max(0, Math.sin(2 * Math.PI * (2.6 + v * 0.13) * t));
      const f0 = baseHz * (1 + 0.04 * Math.sin(2 * Math.PI * (1.8 + v * 0.1) * t));
      let s = 0;
      for (let h = 1; h <= 14; h++) {
        const f = f0 * h;
        if (f >= 7600) break;
        const fc = tilt + 450 * Math.sin(2 * Math.PI * (1.3 + v * 0.07) * t);
        s +=
          Math.sin(2 * Math.PI * f * t + h * 0.31 * v) *
          (Math.exp(-(((f - fc) / 650) ** 2)) + 0.15 / h);
      }
      pcm[i] = Math.max(-0.95, Math.min(0.95, (s / 4.5) * env));
    }
    return pcm;
  };
  let active = false;
  let turnIndex = 0;
  const otherSpeaker = synth(245, 2900, 1);
  const controller = {
    snapshot: () => ({ state: active ? "active" : "none", blockedUntil: 0 }),
    localHelper: async () => ({
      os: "mac",
      request: async () => ({ app: { id: "com.apple.TextEdit", pid: 42 } }),
    }),
    grantLocalTrust: () => (active = true),
    revokeLocalTrust: () => {
      active = false;
    },
  };
  const baseHandle = installEditorShortcut({
    controller: controller as unknown as Parameters<typeof installEditorShortcut>[0]["controller"],
    deviceId: "veto-seed",
    userDataDirectory: directory,
    owner: async () => "owner",
    identify: vi.fn(),
    read: async () => new Float32Array(),
    transcribe: async () => "",
  })!;
  const enrolled = baseHandle.speakerVeto.enroll(
    Array.from({ length: 6 }, (_, i) => baseHandle.speakerVeto.sample(synth(118, 900, i + 1))!),
  )!;
  fake.keys.clear();

  const transcripts = ["Director type exactly intruder", "Stop listening."];
  fake.edit.mockImplementation(async (t?: string) => !/stop/i.test(t ?? ""));
  installEditorShortcut({
    controller: controller as unknown as Parameters<typeof installEditorShortcut>[0]["controller"],
    deviceId: "veto-test",
    userDataDirectory: directory,
    owner: async () => "owner",
    identify: vi.fn(),
    speakerVeto: { enabled: true, profile: enrolled },
    read: async () => (turnIndex < 2 ? otherSpeaker : new Float32Array()),
    transcribe: async () => transcripts[turnIndex++] ?? "",
  });

  const activate = fake.keys.get("CommandOrControl+Alt+Shift+F9")!;
  activate();
  await vi.waitFor(() => expect(fake.prompt).toHaveBeenCalledTimes(1));
  activate();
  await vi.waitFor(() => expect(fake.edit).toHaveBeenCalledTimes(1));
  // First utterance from mismatched speaker was vetoed; second ("Stop listening.") still passed through!
  expect(fake.edit).toHaveBeenCalledWith("Stop listening.");
});

it("copies reused streaming PCM buffers before evaluating speaker veto", async () => {
  fake.prompt.mockResolvedValueOnce({ response: 1, checkboxChecked: false });
  const synth = (baseHz: number, tilt: number, v: number) => {
    const pcm = new Float32Array(32_000);
    for (let i = 0; i < pcm.length; i++) {
      const t = i / 16_000;
      const env = 0.2 + 0.8 * Math.max(0, Math.sin(2 * Math.PI * (2.6 + v * 0.13) * t));
      const f0 = baseHz * (1 + 0.04 * Math.sin(2 * Math.PI * (1.8 + v * 0.1) * t));
      let s = 0;
      for (let h = 1; h <= 14; h++) {
        const f = f0 * h;
        if (f >= 7600) break;
        const fc = tilt + 450 * Math.sin(2 * Math.PI * (1.3 + v * 0.07) * t);
        s +=
          Math.sin(2 * Math.PI * f * t + h * 0.31 * v) *
          (Math.exp(-(((f - fc) / 650) ** 2)) + 0.15 / h);
      }
      pcm[i] = Math.max(-0.95, Math.min(0.95, (s / 4.5) * env));
    }
    return pcm;
  };
  let active = false;
  let streamedOnce = false;
  const controller = {
    snapshot: () => ({ state: active ? "active" : "none", blockedUntil: 0 }),
    localHelper: async () => ({
      os: "mac",
      request: async () => ({ app: { id: "com.apple.TextEdit", pid: 42 } }),
    }),
    grantLocalTrust: () => (active = true),
    revokeLocalTrust: () => {
      active = false;
    },
  };
  const baseHandle = installEditorShortcut({
    controller: controller as unknown as Parameters<typeof installEditorShortcut>[0]["controller"],
    deviceId: "stream-copy-seed",
    userDataDirectory: directory,
    owner: async () => "owner",
    identify: vi.fn(),
    read: async () => new Float32Array(),
    transcribe: async () => "",
  })!;
  const enrolled = baseHandle.speakerVeto.enroll(
    Array.from({ length: 6 }, (_, i) => baseHandle.speakerVeto.sample(synth(118, 900, i + 1))!),
  )!;
  fake.keys.clear();

  const ownerVoice = synth(119, 915, 7);
  const sharedBuffer = new Float32Array(16_000);
  fake.edit.mockResolvedValueOnce(false);
  installEditorShortcut({
    controller: controller as unknown as Parameters<typeof installEditorShortcut>[0]["controller"],
    deviceId: "stream-copy-test",
    userDataDirectory: directory,
    owner: async () => "owner",
    identify: vi.fn(),
    speakerVeto: { enabled: true, profile: enrolled },
    read: async () => new Float32Array(),
    readStream: async function* () {
      if (streamedOnce) return;
      streamedOnce = true;
      // Reuse the exact same Float32Array ring buffer across chunks, then zero it out.
      sharedBuffer.set(ownerVoice.subarray(0, 16_000));
      yield sharedBuffer;
      sharedBuffer.set(ownerVoice.subarray(16_000, 32_000));
      yield sharedBuffer;
      sharedBuffer.fill(0);
    },
    transcribe: async (_audio, _signal, kind) =>
      kind === "preview" ? "" : "Director type exactly copied",
  });

  const activate = fake.keys.get("CommandOrControl+Alt+Shift+F9")!;
  activate();
  await vi.waitFor(() => expect(fake.prompt).toHaveBeenCalledTimes(1));
  activate();
  await vi.waitFor(() => expect(fake.edit).toHaveBeenCalledWith("Director type exactly copied"));
});

it("streaming shortcut clears display-only preview on turn completion and stop", async () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "editor-preview-clear-"));
  const controller = {
    state: "none" as "none" | "active",
    snapshot() {
      return { state: this.state, blockedUntil: 0 };
    },
    localHelper: async () => ({
      os: "mac" as const,
      request: async () => ({ app: { id: "com.apple.TextEdit", pid: 77 }, elevated: false }),
    }),
    grantLocalTrust: vi.fn(() => {
      controller.state = "active";
      return true;
    }),
    revokeLocalTrust: vi.fn(() => {
      controller.state = "none";
    }),
  };

  const previews: string[] = [];
  const onPreviewClear = vi.fn();
  let streamedOnce = false;
  fake.edit.mockResolvedValueOnce(false);
  installEditorShortcut({
    controller: controller as unknown as Parameters<typeof installEditorShortcut>[0]["controller"],
    deviceId: "preview-clear-test",
    userDataDirectory: directory,
    owner: async () => "owner",
    identify: vi.fn(),
    read: async () => new Float32Array(),
    readStream: async function* () {
      if (streamedOnce) return;
      streamedOnce = true;
      yield new Float32Array(13_000).fill(0.2);
      await Promise.resolve();
      yield new Float32Array(4_000).fill(0.2);
    },
    onPreview: (preview) => previews.push(preview.text),
    onPreviewClear,
    transcribe: async (_audio, _signal, kind) =>
      kind === "preview" ? "Director type partial" : "Director type final text",
  });

  const activate = fake.keys.get("CommandOrControl+Alt+Shift+F9")!;
  activate();
  await vi.waitFor(() => expect(fake.prompt).toHaveBeenCalledTimes(1));
  activate();
  await vi.waitFor(() => expect(fake.edit).toHaveBeenCalledWith("Director type final text"));
  expect(previews).toContain("Director type partial");
  expect(onPreviewClear).toHaveBeenCalled();
});

it("centers the floating status pill near the top edge and clamps on narrow screens", () => {
  expect(statusPillBounds({ x: 0, y: 0, width: 1440, height: 900 })).toEqual({
    x: 440,
    y: 10,
    width: 560,
    height: 64,
  });
  expect(statusPillBounds({ x: 100, y: 20, width: 400, height: 600 })).toEqual({
    x: 108,
    y: 30,
    width: 384,
    height: 64,
  });
});

it("supports custom shortcuts, extra fallback shortcuts, and clean dispose", () => {
  const controller = {
    snapshot: () => ({ state: "none" as const, blockedUntil: 0 }),
    localHelper: async () => ({
      os: "mac" as const,
      request: async () => ({ app: { id: "com.apple.TextEdit", pid: 42 } }),
    }),
    grantLocalTrust: vi.fn(() => true),
    revokeLocalTrust: vi.fn(),
  };
  const installed = installEditorShortcut({
    controller: controller as unknown as Parameters<typeof installEditorShortcut>[0]["controller"],
    deviceId: "custom-shortcut",
    userDataDirectory: directory,
    owner: async () => "owner",
    identify: vi.fn(),
    read: async () => new Float32Array(),
    transcribe: async () => "",
    shortcut: "Alt+Shift+D",
    extraShortcuts: ["CommandOrControl+Alt+Shift+F9"],
  });
  expect(installed).toBeDefined();
  expect(fake.keys.has("Alt+Shift+D")).toBe(true);
  expect(fake.keys.has("CommandOrControl+Alt+Shift+F9")).toBe(true);
  expect(fake.keys.has("CommandOrControl+Alt+Shift+F10")).toBe(true);

  installed!.dispose();
  expect(fake.keys.has("Alt+Shift+D")).toBe(false);
  expect(fake.keys.has("CommandOrControl+Alt+Shift+F9")).toBe(false);
  expect(fake.keys.has("CommandOrControl+Alt+Shift+F10")).toBe(false);
});

it("opens guided permission setup and shows Needs Permission pill before checking focus", async () => {
  const frontmost = vi.fn(async () => ({ app: { id: "com.apple.finder", pid: 10 } }));
  const controller = {
    snapshot: () => ({ state: "none" as const, blockedUntil: 0 }),
    localHelper: async () => ({ os: "mac" as const, request: frontmost }),
    grantLocalTrust: vi.fn(() => true),
    revokeLocalTrust: vi.fn(),
  };
  const statuses: Array<LocalDirectorPillState | null> = [];
  const openPermissionHelp = vi.fn();
  const installed = installEditorShortcut({
    controller: controller as unknown as Parameters<typeof installEditorShortcut>[0]["controller"],
    deviceId: "perm-first",
    userDataDirectory: directory,
    owner: async () => "owner",
    identify: vi.fn(),
    read: async () => new Float32Array(),
    transcribe: async () => "",
    shortcut: "Alt+Shift+D",
    checkPermissions: async () => ["screen-recording", "microphone"],
    openPermissionHelp,
    onStatus: (status) => statuses.push(status),
  });

  await installed!.activate();
  expect(openPermissionHelp).toHaveBeenCalledWith(["screen-recording", "microphone"]);
  expect(frontmost).not.toHaveBeenCalled();
  expect(fake.begin).not.toHaveBeenCalled();
  expect(statuses.at(-1)).toMatchObject({
    kind: "needs_permission",
    title: "Needs Permission",
    missing: ["screen-recording", "microphone"],
    retryable: true,
  });
});

it("shows actionable floating status pills instead of failing silently on wrong app, post-consent, and session errors", async () => {
  let frontAppId = "com.apple.finder";
  const controller = {
    snapshot: () => ({ state: "none" as const, blockedUntil: 0 }),
    localHelper: async () => ({
      os: "mac" as const,
      request: async () => ({ app: { id: frontAppId, pid: 42 }, elevated: false }),
    }),
    grantLocalTrust: vi.fn(() => true),
    revokeLocalTrust: vi.fn(),
  };
  const statuses: Array<LocalDirectorPillState | null> = [];
  const installed = installEditorShortcut({
    controller: controller as unknown as Parameters<typeof installEditorShortcut>[0]["controller"],
    deviceId: "status-pills",
    userDataDirectory: directory,
    owner: async () => "owner",
    identify: vi.fn(),
    read: async () => new Float32Array(),
    transcribe: async () => "",
    shortcut: "Alt+Shift+D",
    checkPermissions: async () => [],
    onStatus: (status) => statuses.push(status),
  });

  // 1. Wrong frontmost app shows Focus TextEdit pill (never silent).
  await installed!.activate();
  expect(statuses.at(-1)).toMatchObject({
    kind: "waiting",
    title: "Focus TextEdit",
    retryable: true,
  });
  expect(statuses.at(-1)?.detail).toContain("⌥⇧D");

  // 2. Focusing TextEdit and consenting shows Ready/Allowed guidance while preserving two-step consent.
  frontAppId = "com.apple.TextEdit";
  fake.prompt.mockResolvedValueOnce({ response: 1, checkboxChecked: false });
  await installed!.activate();
  expect(fake.begin).not.toHaveBeenCalled();
  expect(statuses.at(-1)).toMatchObject({
    kind: "waiting",
    title: "Allowed for TextEdit",
    retryable: true,
  });

  // 3. Session error surfaces exact actionable message on the floating pill.
  fake.begin.mockImplementationOnce(() => {
    throw Error("Start in a blank document");
  });
  await installed!.activate();
  expect(statuses.at(-1)).toMatchObject({
    kind: "error",
    title: "Blank document needed",
    retryable: true,
  });
});

it("verifies Remember before confirming or replacing an existing approval", async () => {
  fake.prompt.mockResolvedValueOnce({ response: 2, checkboxChecked: false });
  const profile = desktop("mac");
  fake.decrypt.mockImplementationOnce(() => "unreadable");
  await profile.press();
  expect(profile.statuses.at(-1)?.kind).toBe("error");
  expect(NodeFS.readdirSync(directory)).toEqual([]);
  expect(profile.grant).not.toHaveBeenCalled();
});

it("recovers a temporary storage failure without another consent dialog", async () => {
  fake.prompt.mockResolvedValueOnce({ response: 2, checkboxChecked: false });
  const profile = desktop("mac");
  await profile.press();
  fake.decrypt.mockImplementationOnce(() => {
    throw Error("locked");
  });
  await profile.press();
  expect(fake.prompt).toHaveBeenCalledTimes(1);
  expect(profile.grant).toHaveBeenCalledOnce();
});

it("preserves a locked approval, reports it and rechecks on the next shortcut", async () => {
  fake.prompt.mockResolvedValueOnce({ response: 2, checkboxChecked: true });
  const profile = desktop("mac");
  await profile.press();
  fake.available.mockReturnValue(false);
  await profile.press();
  expect(profile.statuses.at(-1)).toMatchObject({
    title: "Saved Approval Unavailable",
    retryable: true,
  });
  expect(profile.grant).not.toHaveBeenCalled();
  fake.available.mockReturnValue(true);
  await profile.press();
  expect(fake.prompt).toHaveBeenCalledTimes(1);
  expect(profile.grant).toHaveBeenCalledOnce();
  expect(fake.begin.mock.calls[0]![0].workflow).toBeDefined();
});

it("does not prompt or start if revoked while reading a saved approval", async () => {
  fake.prompt.mockResolvedValueOnce({ response: 2, checkboxChecked: false });
  const profile = desktop("mac");
  await profile.press();
  const locked = Promise.withResolvers<void>();
  fake.decrypt.mockImplementationOnce(() => {
    locked.resolve();
    throw Error("locked");
  });
  const retry = profile.shortcut.activate();
  await locked.promise;
  profile.shortcut.revoke();
  await retry;
  expect(fake.prompt).toHaveBeenCalledTimes(1);
  expect(profile.grant).not.toHaveBeenCalled();
});

it("keeps approval through a native field refusal and recovers on the next shortcut", async () => {
  fake.prompt.mockResolvedValueOnce({ response: 2, checkboxChecked: false });
  const profile = desktop("mac");
  await profile.press();
  fake.begin.mockImplementationOnce(() => {
    throw Error("No verified editable field.");
  });
  await profile.press();
  expect(profile.statuses.at(-1)).toMatchObject({
    title: "Focus the TextEdit Page",
    retryable: true,
  });
  await profile.press();
  expect(profile.grant).toHaveBeenCalledTimes(2);
  expect(fake.prompt).toHaveBeenCalledOnce();
});

it("shows the precise Mac rejection without requesting permissions again", async () => {
  fake.prompt.mockResolvedValueOnce({ response: 2, checkboxChecked: false });
  const profile = desktop("mac");
  await profile.press();
  const detail = "Close dialogs, then click in the page.";
  fake.begin.mockImplementationOnce(() => {
    throw Object.assign(Error(detail), { code: "editor_unavailable" });
  });
  await profile.press();
  expect(profile.statuses.at(-1)).toMatchObject({
    kind: "error",
    title: "TextEdit Check Failed",
    detail,
  });
  expect(fake.prompt).toHaveBeenCalledOnce();
});

it("stops if the TextEdit process changes during a key store retry", async () => {
  fake.prompt.mockResolvedValueOnce({ response: 2, checkboxChecked: false });
  const profile = desktop("mac");
  await profile.press();
  fake.decrypt.mockImplementationOnce(() => {
    profile.front.pid++;
    throw Error("locked");
  });
  await profile.press();
  expect(profile.statuses.at(-1)?.title).toBe("Focus changed");
  expect(profile.grant).not.toHaveBeenCalled();
  expect(fake.prompt).toHaveBeenCalledOnce();
});
