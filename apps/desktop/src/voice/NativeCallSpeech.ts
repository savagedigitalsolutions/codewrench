// @effect-diagnostics globalTimers:off -- Child process deadlines are independent of IPC request lifetimes.
// @effect-diagnostics nodeBuiltinImport:off -- Native helper process and session identifiers.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import type * as NodeStream from "node:stream";
import { parseNativeSpeechLine } from "./nativeSpeechProtocol.ts";

interface CallHelper extends NodeJS.EventEmitter {
  readonly stdin: NodeStream.Writable;
  readonly stdout: NodeStream.Readable;
  readonly kill: () => boolean;
}

type Spawn = (path: string, args: string[]) => CallHelper;
const spawnHelper: Spawn = (path, args) =>
  NodeChildProcess.spawn(path, args, { stdio: ["pipe", "pipe", "ignore"] });

type Owner = NodeJS.EventEmitter;
interface Session {
  readonly owner: Owner;
  readonly append: (pcm: Uint8Array) => string | null;
  readonly finish: () => Promise<string | null>;
  readonly cancel: () => void;
}

const MAX_BYTES = 30 * 16_000 * 2;
const OWNER_EVENTS = ["destroyed", "render-process-gone", "did-navigate"];

/** One helper per utterance. Allow the next turn to begin while the previous one drains. */
export function createNativeCallSpeech(spawn: Spawn = spawnHelper) {
  const sessions = new Map<string, Session>();

  const start = (owner: Owner, path: string): Promise<string | null> => {
    if (sessions.size >= 2) return Promise.resolve(null);
    let child: CallHelper;
    try {
      // Older helpers understand --probe and exit safely instead of opening the mic.
      child = spawn(path, ["--probe", "--stdin-pcm16"]);
    } catch {
      return Promise.resolve(null);
    }
    const id = NodeCrypto.randomUUID();
    const ready = Promise.withResolvers<string | null>();
    const final = Promise.withResolvers<string | null>();
    let phase: "starting" | "streaming" | "finishing" = "starting";
    let bytes = 0;
    let partial = "";
    let pending = "";
    const close = (text: string | null) => {
      if (!sessions.delete(id)) return;
      clearTimeout(timer);
      for (const event of OWNER_EVENTS) owner.removeListener(event, cancel);
      ready.resolve(null);
      final.resolve(text);
      child.stdin.destroy();
      child.kill();
    };
    const cancel = () => close(null);
    let timer = setTimeout(cancel, 2500);

    sessions.set(id, {
      owner,
      cancel,
      append(pcm) {
        if (phase !== "streaming") return null;
        bytes += pcm.byteLength;
        if (
          !pcm.byteLength ||
          pcm.byteLength % 2 ||
          pcm.byteLength > 65_536 ||
          bytes > MAX_BYTES ||
          child.stdin.writableLength + pcm.byteLength > 131_072
        ) {
          cancel();
          return null;
        }
        try {
          child.stdin.write(pcm);
          return partial;
        } catch {
          cancel();
          return null;
        }
      },
      finish() {
        if (phase !== "streaming" || !bytes) {
          cancel();
          return Promise.resolve(null);
        }
        phase = "finishing";
        clearTimeout(timer);
        timer = setTimeout(cancel, 3000);
        try {
          child.stdin.end();
        } catch {
          cancel();
        }
        return final.promise;
      },
    });
    for (const event of OWNER_EVENTS) owner.once(event, cancel);
    child.on("error", cancel);
    child.on("close", cancel);
    child.stdin.on("error", cancel);
    child.stdout.on("error", cancel);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (!sessions.has(id)) return;
      pending += chunk;
      if (pending.length > 128 * 1024) return cancel();
      let end: number;
      while ((end = pending.indexOf("\n")) !== -1) {
        const event = parseNativeSpeechLine(pending.slice(0, end));
        pending = pending.slice(end + 1);
        if (event?.type === "ready" && phase === "starting") {
          phase = "streaming";
          clearTimeout(timer);
          timer = setTimeout(cancel, 35_000);
          ready.resolve(id);
        } else if (event?.type === "partial" && phase !== "starting") {
          partial = event.text.trim();
        } else if (event?.type === "final" && phase === "finishing") {
          return close(event.text.trim() || null);
        } else {
          // Never substitute an incomplete hypothesis for a failed turn.
          return cancel();
        }
      }
    });
    return ready.promise;
  };

  function get(owner: Owner, id: string) {
    const session = sessions.get(id);
    return session?.owner === owner ? session : undefined;
  }

  return {
    start,
    append: (owner: Owner, id: string, pcm: Uint8Array) => get(owner, id)?.append(pcm) ?? null,
    finish: (owner: Owner, id: string) => get(owner, id)?.finish() ?? Promise.resolve(null),
    cancel: (owner: Owner, id: string) => get(owner, id)?.cancel(),
    dispose: () => {
      for (const session of sessions.values()) session.cancel();
    },
  };
}
