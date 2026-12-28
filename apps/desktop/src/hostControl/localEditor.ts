// @effect-diagnostics globalDate:off -- Desktop focus timestamps are compared against the controller's wall clock.
// @effect-diagnostics nodeBuiltinImport:off -- Keep only a content fingerprint in the local grant.
import * as NodeCrypto from "node:crypto";
import {
  ThreadId,
  type HostComputerSemanticAction,
  type HostComputerRequest,
} from "@t3tools/contracts";
import type { HostControlController, LocalHostIdentity } from "./HostControlController.ts";
import type { HostHelper } from "./HostHelperProcess.ts";
import { checkWindow } from "./hostControlPolicy.ts";
import { compareSites, workflowIntent, type EditorWorkflow } from "./editorWorkflow.ts";

const followUpMs = 8_000;
const noteDigest = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

const reportedSpeech =
  /\b(?:said|says?|saying|told|tells?|telling|asked|asks?|asking|heard|quoted?|quoting|unquote|reads|suggested|mentioned|repeated|meant|wanted me to)\b|["“”‘’]|(?:^| )'|'(?:[.,!? ]|$)/iu;

const RESERVED_VOCAB_WORDS =
  /\b(?:director|actually|stop|cancel|undo|save|load|open|research|compare|copy|show|move|change|type|delete|send|email|publish|please|to|and|then|or|instead)\b/iu;

// Without the wake word, allow substitutions only from a closed vocabulary.
// The local owner can extend it with personal single-token words or hyphenated/apostrophe names, never instructions.
export function correctionWords(extra = "") {
  const base =
    "black silver gray white maroon red purple fuchsia green lime olive yellow navy blue teal aqua";
  const words =
    extra.length <= 4096
      ? extra
          .split(",")
          .map((w) => w.trim().replace(/\s+/gu, " ").toLowerCase())
          .filter(
            (w) =>
              w.length >= 1 &&
              w.length <= 32 &&
              /^[a-z0-9]+(?:['-][a-z0-9]+)*$/.test(w) &&
              !RESERVED_VOCAB_WORDS.test(w) &&
              !reportedSpeech.test(w),
          )
          .slice(0, 128)
      : [];
  return new Set([...base.split(" "), ...words]);
}
const defaults = correctionWords();

const changeLine = /^change (.+?) to (.+)$/iu;
const contextualChange = /^change that to /iu;
const contextualMove = /^move that to the top\.?$/iu;
const contextualUndo = /^undo(?: that)?\.?$/iu;

function directedCommand(raw: string) {
  const command = /^director(?:[, ]+|\. +)(?:please )?(.+)$/iu.exec(raw.trim())?.[1];
  if (!command || command.length > 512 || reportedSpeech.test(command)) return null;
  return command
    .replace(/^actually(?:[, ]+|\. +)(?:please )?(?=(?:move|change)\b)/iu, "")
    .replace(/^(move|change|type exactly)[,.]? +/iu, "$1 ");
}

// A second decode may veto a save, never choose a different action or destination.
export function spokenSaveName(raw: string) {
  const directed = directedCommand(raw);
  const intent = directed && workflowIntent(directed);
  return intent && intent.kind === "save" && !isInterruption(raw) ? intent.name : undefined;
}

export function verifiedSaveTranscript(first: string, second: string) {
  if (isInterruption(first) || isInterruption(second)) return "Stop";
  const name = spokenSaveName(first);
  return name && name === spokenSaveName(second) ? first : "";
}

// Only “that” can omit both Director and Actually. Never interpolate document
// content into a command. The line still has to match exactly once at dispatch.
function correction(
  raw: string,
  appId: string,
  expected: string,
  words: ReadonlySet<string>,
  previousLine: string | undefined,
) {
  const speech = raw.trim();
  if (!expected || speech.length > 512 || reportedSpeech.test(speech)) return null;
  const marked = /^actually(?:[, ]+|\. +)(.+)$/iu.exec(speech)?.[1];
  const text = (marked ?? speech)
    .replace(/^please +/iu, "")
    .replace(/^(move|change)[,.]? +/iu, "$1 ");
  if (marked && contextualUndo.test(text)) {
    return editCommand(text, appId, expected, previousLine);
  }
  if (!marked && !contextualChange.test(text) && !contextualMove.test(text)) return null;
  const replacement =
    /^change [\p{L}\p{N}' -]+ to ([\p{L}\p{N}]+(?:['-][\p{L}\p{N}]+)*)\.?$/iu.exec(text)?.[1];
  if (replacement) {
    if (!words.has(replacement.replace(/\s+/gu, " ").toLowerCase())) return null;
  } else if (!/^move [\p{L}\p{N}' -]+ to the top\.?$/iu.test(text)) return null;
  return editCommand(text, appId, expected, previousLine);
}

export function isEditorInterruption(raw: string) {
  // An interruption overrides the entire utterance, including compound edits.
  const speech = raw.trim();
  const addressed =
    /^(?:director|actually)(?:[, ]+|\. +)(.+)$/iu.exec(speech)?.[1] ??
    (/^(?:please +)?(?:change[,.]? +that to |move[,.]? +that to the top\b)/iu.test(speech)
      ? speech
      : undefined);
  return Boolean(
    /^(?:please )?(?:stop|cancel)\b/iu.test(speech) ||
    (addressed &&
      (/^(?:please )?(?:stop|cancel)\b/iu.test(addressed) ||
        (!reportedSpeech.test(addressed) && /\b(?:stop|cancel)\b/iu.test(addressed)))),
  );
}
const isInterruption = isEditorInterruption;

// Grammar only. Never interpret screen text or a model response as an instruction.
export function editorIntent(
  raw: string,
  appId: string,
  expected: string,
): HostComputerSemanticAction | "stop" | null {
  if (isInterruption(raw)) return "stop";
  const directed = directedCommand(raw);
  if (!directed) return null;
  return editCommand(directed, appId, expected);
}

function editCommand(
  directed: string,
  appId: string,
  expected: string,
  previousLine?: string,
): HostComputerSemanticAction | null {
  // Keep the existing single sentence boundary from Whisper. Reject ambiguous endings.
  if (/^type exactly /iu.test(directed) && /(?:[!?…]|\.\.)$/u.test(directed)) return null;
  const command = directed.replace(/[.!?]$/u, "");
  if (/^undo(?: that)?$/iu.test(command)) return { _tag: "undo_focused_edit", appId };
  const replace = (value: string): HostComputerSemanticAction | null =>
    value !== expected && value.length <= 16000
      ? { _tag: "replace_focused_text", appId, expected, text: value }
      : null;
  const literal = /^type exactly (.+)$/iu.exec(command);
  if (literal && !expected) return replace(literal[1]!);
  const lines = /^type (.+) on separate lines$/iu.exec(command);
  if (lines && !expected) {
    const items = lines[1]!.split(/,\s*(?:and )?| and /iu);
    if (items.length < 2 || items.some((i) => !i.trim())) return null;
    return replace(items.join("\n"));
  }
  const move = /^move (.+?) to the top$/iu.exec(command);
  const change = changeLine.exec(command);
  if (!move && !change) return null;
  if (
    change &&
    (directed.endsWith("?") ||
      /[,;!?]|\. |\b(?:to|and|then|or|please|instead)\b/iu.test(change[2]!))
  )
    return null;
  const rows = expected.split("\n");
  const target = (move ?? change)![1]!;
  const term = ((change || move) && /^that$/iu.test(target) ? previousLine : target)?.toLowerCase();
  if (!term) return null;
  const matches = rows.filter((r) => r.toLowerCase() === term);
  if (matches.length !== 1) return null;
  const idx = rows.indexOf(matches[0]!);
  if (move) rows.unshift(...rows.splice(idx, 1));
  else rows[idx] = change![2]!;
  return replace(rows.join("\n"));
}

export interface EditorDependencies {
  identity: LocalHostIdentity;
  controller: HostControlController;
  helper: HostHelper;
  pid: number;
  appId: string;
  current: () => boolean;
  id: () => string;
  now: () => number;
  monotonicNow?: () => number;
  followUps?: boolean;
  vocabulary?: ReadonlySet<string>;
  workflow?: EditorWorkflow;
}
// A fresh empty document is the entire scope. Never retarget a later utterance, even to
// another empty document belonging to the same process. An uncertain write ends the task.
export async function beginEditorSession(d: EditorDependencies) {
  const { helper, controller, appId, pid, identity } = d;
  const requester = {
    threadId: ThreadId.make("local-editor-" + d.id()),
    label: "Director Mic · " + (helper.os === "mac" ? "TextEdit" : "Notepad"),
  };
  const focusApp = async () => {
    if (!d.current()) throw Error("Session ended");
    const w = await helper.request({ op: "frontmost" });
    if (
      !d.current() ||
      w.elevated ||
      w.app?.id !== appId ||
      w.app.pid !== pid ||
      (w.title !== null &&
        !checkWindow(w, { approved: new Set([appId.toLowerCase()]), allowTerminals: false }).ok)
    )
      throw Error("Focus changed");
  };
  const focus = async () => {
    if (!d.current()) throw Error("Session ended");
    const w = await helper.request({ op: "frontmost" });
    if (
      !d.current() ||
      w.elevated ||
      w.title === null ||
      w.app?.id !== appId ||
      w.app.pid !== pid ||
      !checkWindow(w, { approved: new Set([appId.toLowerCase()]), allowTerminals: false }).ok
    )
      throw Error("Focus changed");
    return w.title;
  };
  let closed = false;
  let pinned: string | undefined;
  const request = async (action: HostComputerRequest["action"]) => {
    if (closed || !d.current()) throw Error("Session ended");
    return (
      await controller.handleLocal(
        {
          ...identity,
          source: "local-owner",
          focus: { appId, pid, verifiedAt: d.now(), ...(pinned ? { target: pinned } : {}) },
        },
        { requestId: "host-" + d.id(), requester, timeoutMs: 5000, action },
      )
    ).result;
  };
  // Verify the frontmost app identity before starting, without failing on null window titles:
  // on macOS without Screen Recording, CGWindowList omits titles, so `start_session` must run
  // first to inspect OS permissions and open the guided permission setup UI.
  await focusApp();
  const start = await request({
    _tag: "start_session",
    purpose: "Edit a blank document using local speech",
    apps: [appId],
    minutes: 1,
  });
  if (start._tag !== "session" || start.state !== "active" || !start.yours) {
    throw Error(start._tag === "refused" && start.reason ? start.reason : "Session denied");
  }
  const title = await focus();
  const first = await helper.request({ op: "focusedText", appId, pid });
  if (!d.current() || !first.target.trim() || first.text !== "" || (await focus()) !== title)
    throw Error("Start in a blank document");
  pinned = first.target;
  let expected = "",
    inverse: string | null = null,
    busy = false;
  const clock = d.monotonicNow ?? d.now;
  let followUp: { at: number; line: string | undefined } | undefined;
  let saved: string | undefined;
  const current = () => !closed && d.current() && !d.workflow?.signal.aborted;
  const verify = async () => {
    const before = await focus();
    const field = await helper.request({ op: "focusedText", appId, pid });
    if (
      !current() ||
      field.target !== first.target ||
      field.text !== expected ||
      before !== (await focus()) ||
      !current()
    )
      throw Error("Document changed");
  };
  return async (raw: string) => {
    if (closed || !d.current()) return false;
    const previous = followUp;
    followUp = undefined;
    let action = editorIntent(raw, appId, expected);
    if (action === "stop" || busy) {
      closed = true;
      return false;
    }
    const directed = directedCommand(raw);
    const inWindow = () => {
      if (!previous || !d.followUps) return false;
      const elapsed = clock() - previous.at;
      return elapsed >= 0 && elapsed < followUpMs;
    };
    const correcting =
      !directed || contextualChange.test(directed) || contextualMove.test(directed);
    if (correcting && inWindow()) {
      action = correction(
        directed ?? raw,
        appId,
        expected,
        d.vocabulary ?? defaults,
        previous?.line,
      );
    }
    busy = true;
    try {
      const workflow = d.workflow;
      const intent = !action && directed && workflow ? workflowIntent(directed) : null;
      if (!action && workflow && intent) {
        if (!current()) throw Error("Session ended");
        await verify();
        if (!current()) throw Error("Session ended");
        if (intent.kind === "save") {
          if (!expected) return true;
          saved = undefined;
          // A failed save must not leave “the saved note” pointing at an older file.
          delete workflow.notes.last;
          const outcome = await workflow.files.save(intent.name, expected, current, verify);
          if (outcome === "exists" && current()) {
            workflow.onNoteExists?.(intent.name);
            return true;
          }
          if (outcome !== "saved" || !current()) {
            saved = undefined;
            throw Error("Note unavailable");
          }
          workflow.notes.last = { name: intent.name, digest: noteDigest(expected) };
          saved = intent.name;
          return true;
        }
        if (intent.kind === "review") {
          const receipt = workflow.notes.last;
          if (
            !saved ||
            !receipt ||
            receipt.name !== saved ||
            receipt.digest !== noteDigest(expected) ||
            !workflow.files.copyForReview
          )
            return true;
          const sameSource = () => current() && workflow.notes.last === receipt;
          const result = await workflow.files.copyForReview(saved, expected, sameSource, verify);
          if (result === "failed" || !sameSource()) throw Error("Review copy unavailable");
          return true;
        }
        if (intent.kind === "open") {
          closed = true;
          await workflow.openSite(intent.site);
          return false;
        }
        if (intent.kind !== "reveal" && expected) return true;
        let text: string | null;
        if (intent.kind === "compare" || intent.kind === "research") {
          text =
            intent.kind === "compare"
              ? await compareSites(workflow.research, workflow.signal)
              : await workflow.research(intent.site, workflow.signal);
        } else {
          const receipt = workflow.notes.last;
          if (!receipt || (intent.kind === "load" && receipt.name !== intent.name)) return true;
          if (
            intent.kind === "reveal" &&
            (!saved || saved !== receipt.name || receipt.digest !== noteDigest(expected))
          )
            return true;
          const valid = () => current() && workflow.notes.last === receipt;
          text = await workflow.files.load(receipt.name, valid);
          if (!text || !valid() || receipt.digest !== noteDigest(text)) throw Error("Note changed");
          if (intent.kind === "reveal") {
            // File I/O can outlive the original target. Recheck before switching apps.
            await verify();
            if (!valid()) throw Error("Session ended");
            closed = true;
            workflow.reveal(receipt.name);
            return false;
          }
        }
        if (!text || !current() || text.length > 16000) throw Error("Information unavailable");
        action = { _tag: "replace_focused_text", expected, appId, text };
      }
      if (!action) return true;
      const next = action._tag === "replace_focused_text" ? action.text : inverse;
      if (next === null) return true;
      await verify();
      if (correcting && !inWindow()) return true;
      const result = await request(action);
      if (closed || !d.current() || result._tag !== "done") throw Error("Action declined");
      inverse = action._tag === "replace_focused_text" ? expected : null;
      expected = next;
      if (d.followUps && !intent && directed && !correcting && expected) {
        const line = changeLine.exec(directed.replace(/[.!]$/u, ""))?.[2];
        followUp = { at: clock(), line };
      }
      return true;
    } catch {
      closed = true;
      return false;
    } finally {
      busy = false;
    }
  };
}
