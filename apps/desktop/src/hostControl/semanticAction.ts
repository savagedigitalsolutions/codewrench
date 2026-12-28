import type { HostComputerSemanticAction, HostComputerOs } from "@t3tools/contracts";
import { HostHelperError, type HostHelper } from "./HostHelperProcess.ts";
import type { HelperApp, HelperWindowInfo } from "./helperProtocol.ts";
import { checkWindow, isAppAllowed, type OwnApp, type SessionApps } from "./hostControlPolicy.ts";

interface Inverse {
  appId: string;
  pid: number;
  title: string;
  target: string;
  expected: string;
  text: string;
}
export interface EditSession {
  approvedProcesses: readonly HelperApp[];
  allowed: SessionApps;
  inverse: Inverse | null;
}

// Only these fixed diagnostics can reach the remote response and audit. Never
// forward a helper exception, window title, AX value, or arbitrary attribute name.
const macFieldChecks = new Map<string, string>([
  ["This editor is disabled.", "TextEdit reports a disabled editor."],
  ["Invalid editor status from the Mac.", "TextEdit returned an invalid enabled flag."],
  ["Mac could not verify editor access.", "TextEdit did not report an enabled text area."],
  ["Click in the page and retry.", "The focused control is not a text area."],
  ["Use the document, not a special field.", "The focused control has a specialized role."],
  ["Close dialogs, then click in the page.", "TextEdit window or keyboard focus did not match."],
  [
    "Click in the TextEdit page to set the caret.",
    "TextEdit did not report a valid caret or selection.",
  ],
  ["Mac could not check write access.", "TextEdit write access could not be checked."],
  ["Read-only field. Try new plain text.", "TextEdit reports a read-only value."],
  ["Secure Input is on. Leave the secure field.", "Secure Input is active."],
  ["Protected or read-only text.", "The focused field is protected or read-only."],
  ["Focus tracking failed. Restart the editor.", "The Mac could not track focus changes."],
  ["Unreadable text. Try a new document.", "The field was unreadable or exceeded the size limit."],
]);
for (const name of [
  "AXFocusedApplication",
  "AXFocusedWindow",
  "AXFocusedUIElement",
  "AXWindow",
  "AXRole",
  "AXSubrole",
  "AXMain",
  "AXModal",
  "AXFocused",
  "AXEnabled",
  "AXSelectedTextRange",
  "AXIdentifier",
  "AXTitle",
  "AXDescription",
  "AXPlaceholderValue",
  "AXDOMIdentifier",
  "AXProtectedContent",
  "AXEditable",
  "AXValue",
]) {
  macFieldChecks.set(`Mac could not check ${name}. Retry.`, `The Mac could not read ${name}.`);
  macFieldChecks.set(`Focus the page (${name}).`, `The Mac could not locate ${name}.`);
}

function fieldFailure(os: HostComputerOs, error: unknown) {
  const reason =
    os === "mac" && error instanceof HostHelperError && error.code === "editor_unavailable"
      ? macFieldChecks.get(error.message)
      : undefined;
  return { fieldFailure: reason ?? "The helper could not verify the focused field." };
}

// Only one inverse exists, within one live session. Never expose field contents over IPC.
export async function performSemanticAction(
  helper: HostHelper,
  session: EditSession,
  action: HostComputerSemanticAction,
  os: HostComputerOs,
  own: OwnApp,
  stopped: () => boolean,
  pinnedTarget?: string,
): Promise<"done" | "unverified" | { fieldFailure: string } | "uncertain"> {
  const undo = session.inverse;
  session.inverse = null;
  const appId = action.appId;
  const approved = session.approvedProcesses.filter(
    (a) => a.id.toLowerCase() === appId.toLowerCase(),
  );
  const app = approved[0];
  if (
    !app ||
    approved.length !== 1 ||
    app.id !== appId ||
    !isAppAllowed(app, session.allowed, own) ||
    stopped()
  )
    return "unverified";
  const { pid } = app;
  const running = (await helper.request({ op: "apps" })).apps.filter(
    (a) => a.id.toLowerCase() === appId.toLowerCase(),
  );
  if (stopped() || running.length !== 1 || running[0]?.pid !== pid || running[0].id !== appId)
    return "unverified";
  const valid = (w: HelperWindowInfo) =>
    !stopped() &&
    !w.elevated &&
    w.app?.id === appId &&
    w.app.pid === pid &&
    checkWindow(w, session.allowed, own).ok;
  if (action._tag === "activate_app") {
    return valid(await helper.request({ op: "activateApp", pid, appId })) &&
      valid(await helper.request({ op: "frontmost" }))
      ? "done"
      : "unverified";
  }
  if (appId !== (os === "mac" ? "com.apple.TextEdit" : "notepad.exe")) return "unverified";
  const before = await helper.request({ op: "frontmost" });
  if (!valid(before) || before.title === null) return "unverified";
  const edit = action._tag === "undo_focused_edit" ? undo : action;
  if (
    !edit ||
    ("pid" in edit && (edit.pid !== pid || edit.appId !== appId || edit.title !== before.title))
  )
    return "unverified";
  const field = await helper
    .request({ op: "focusedText", pid, appId })
    .catch((error: unknown) => fieldFailure(os, error));
  if ("fieldFailure" in field) return field;
  if (
    stopped() ||
    (pinnedTarget !== undefined && field.target !== pinnedTarget) ||
    field.text !== edit.expected ||
    ("target" in edit && edit.target !== field.target)
  )
    return "unverified";
  const current = await helper.request({ op: "frontmost" });
  if (!valid(current) || before.title !== current.title) return "unverified";
  // Once dispatched, a failed helper or readback cannot establish that no edit happened.
  try {
    const result = await helper.request({
      op: "replaceText",
      pid,
      appId,
      target: field.target,
      expected: edit.expected,
      text: edit.text,
    });
    if (stopped() || result.target !== field.target || result.text !== edit.text)
      return "uncertain";
    const after = await helper.request({ op: "frontmost" });
    if (!valid(after) || after.title === null) return "uncertain";
    if (action._tag === "replace_focused_text")
      session.inverse = {
        pid,
        appId,
        title: after.title,
        target: field.target,
        expected: action.text,
        text: action.expected,
      };
    return "done";
  } catch {
    return "uncertain";
  }
}
