// @effect-diagnostics nodeBuiltinImport:off -- Electron main process, one small local consent record.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { safeStorage } from "electron";

// Keep a single setup per desktop profile. Synchronous replacement and removal
// ensure a late write cannot undo F10, sign-out or a quit during setup.
export function localEditorTrust(directory: string | undefined) {
  const file = directory && NodePath.join(directory, "local-editor-trust.bin");
  let disabled = false;
  const available = () => {
    try {
      return Boolean(file && !disabled && safeStorage.isEncryptionAvailable());
    } catch {
      return false;
    }
  };
  // Compare the entire canonical payload. Unknown versions, extra fields and
  // missing or non-boolean workflow choices must all require fresh consent.
  const payload = (binding: string, workflows: boolean) =>
    JSON.stringify({ version: 1, binding, workflows });

  // An unreadable record is not a new installation. Never offer to replace it
  // just because the OS temporarily cannot open the key store.
  const read = (binding: string): { workflows: boolean } | "unavailable" | "invalid" | null => {
    if (disabled) return "unavailable";
    if (!file) return null;
    try {
      const stat = NodeFS.lstatSync(file, { throwIfNoEntry: false });
      if (!stat) return null;
      if (!stat.isFile() || !stat.size || stat.size > 4096) return "invalid";
      if (!available()) return "unavailable";
      const value = safeStorage.decryptString(NodeFS.readFileSync(file));
      if (value === payload(binding, false)) return { workflows: false };
      if (value === payload(binding, true)) return { workflows: true };
      // A canonical record for another account, device or executable
      // still requires explicit approval of this one.
      return /^\{"version":1,"binding":"[a-f0-9]{64}","workflows":(?:true|false)\}$/u.test(value)
        ? null
        : "invalid";
    } catch {
      return "unavailable";
    }
  };
  const save = (binding: string, workflows: boolean) => {
    if (!file || !available()) return false;
    const temporary = file + "." + NodeCrypto.randomUUID();
    try {
      const bytes = safeStorage.encryptString(payload(binding, workflows));
      if (!bytes.length || bytes.length > 4096) return false;
      NodeFS.writeFileSync(temporary, bytes, { mode: 0o600, flag: "wx" });
      // Verify the staged file through the same OS key store before replacing
      // a previous grant or reporting that Remember succeeded.
      if (
        safeStorage.decryptString(NodeFS.readFileSync(temporary)) !== payload(binding, workflows)
      ) {
        throw new Error("Could not verify saved approval");
      }
      NodeFS.renameSync(temporary, file);
      return true;
    } catch {
      try {
        NodeFS.rmSync(temporary, { force: true });
      } catch {
        // Temporary files are never read as grants.
      }
      return false;
    }
  };
  const clear = () => {
    if (!file) return true;
    try {
      NodeFS.rmSync(file, { force: true });
      disabled = false;
      return true;
    } catch {
      disabled = true;
      return false;
    }
  };
  return { available, read, save, clear };
}
