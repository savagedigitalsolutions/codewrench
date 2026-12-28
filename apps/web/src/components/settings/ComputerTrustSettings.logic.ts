import type { DesktopComputerTrustStatus } from "@t3tools/contracts";

/**
 * The controls for this server. Saved trust that does not count here gets a button to remove it, so it
 * never looks like trust that is on. The switch stays beside it only where trust can be given.
 */
export function computerTrustControl(status: DesktopComputerTrustStatus): {
  readonly turnOff: boolean;
  readonly toggle: { readonly checked: boolean; readonly usable: boolean } | null;
} {
  const turnOff = status.saved === true;
  if (status.state === "unavailable") {
    return { turnOff, toggle: turnOff ? null : { checked: false, usable: false } };
  }
  const checked = status.state === "on" || status.state === "suspended";
  return { turnOff, toggle: { checked, usable: checked || status.signedIn } };
}

/** What Trust This Computer means right now, for the server named `label`. */
export function computerTrustDescription(
  status: DesktopComputerTrustStatus,
  label: string,
): string {
  if (status.state === "unavailable" && status.saved) {
    return `Trust is saved for ${label} but not in use. ${computerTrustDescription({ ...status, saved: false }, label)}`;
  }
  if (status.state === "off" && status.saved) {
    return `Trust is saved for another connection to ${label}, not for this one. ${computerTrustDescription({ ...status, saved: false }, label)}`;
  }
  if (status.needs === "macos_14") {
    return "Trust needs macOS 14 or later. This computer keeps asking each time.";
  }
  if (status.needs === "newer_controls") {
    return "Trust needs the newer computer controls, which this computer does not have yet. It keeps asking each time.";
  }
  if (status.helper === "checking") {
    return "Checking what the computer controls can do. Agents ask until that is known.";
  }
  if (status.helper === "no_answer") {
    return "The computer controls did not answer, so trust cannot be used yet. Agents ask each time.";
  }
  if (status.helper === "not_running") {
    return "The computer controls did not start or have stopped, so trust cannot be used yet. Agents ask each time.";
  }
  if (status.state === "unavailable") {
    return "This computer cannot store it safely or tell which server this is, so agents ask every time.";
  }
  if (status.state === "suspended") {
    return "Paused until you sign in again with the same account. Agents ask until then.";
  }
  if (!status.signedIn) return "Sign in to CodeWrench first. Agents ask every time until then.";
  if (status.coolingDown) return "You chose Not Now. You can ask again in a minute.";
  const stillAsks =
    "It still asks before Send, Pay, Delete or Publish. Scheduled tasks, background agents and terminals still ask every time.";
  return status.state === "on"
    ? `Work you start on ${label} can control this computer without asking each time. ${stillAsks} Esc stops it.`
    : `Let work you start on ${label} control this computer without asking each time. ${stillAsks}`;
}
