/**
 * What a browser remembers about its recent sign-ins so the account gate knows when to skip its
 * sign-in screen. A sign-out is kept in localStorage so every tab of this browser honours it; the
 * other two only concern the tab that started the sign-in. Blocked storage reads as "nothing
 * recorded", and a failed write is reported so the gate never redirects without a loop guard.
 */
const SIGNED_OUT_KEY = "codewrench.account.signedOut";
const CALLBACK_FAILED_KEY = "codewrench.account.callbackFailed";
const AUTO_SIGN_IN_AT_KEY = "codewrench.account.autoSignInAt";

interface AccountSignInMarkers {
  readonly signedOut: boolean;
  readonly callbackFailed: boolean;
  readonly lastAutoSignInAtMs: number | null;
}

function read(storage: Storage | null, key: string): string | null {
  try {
    return storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function write(storage: Storage | null, key: string, value: string | null): boolean {
  if (!storage) return false;
  try {
    if (value === null) storage.removeItem(key);
    else storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function readAccountSignInMarkers(storage: {
  readonly local: Storage | null;
  readonly session: Storage | null;
}): AccountSignInMarkers {
  const at = Number(read(storage.session, AUTO_SIGN_IN_AT_KEY));
  return {
    signedOut: read(storage.local, SIGNED_OUT_KEY) !== null,
    callbackFailed: read(storage.session, CALLBACK_FAILED_KEY) !== null,
    lastAutoSignInAtMs: Number.isFinite(at) && at > 0 ? at : null,
  };
}

/** The person chose to sign out; the gate shows its sign-in screen until they sign in again. */
export function markAccountSignedOut(local: Storage | null): void {
  write(local, SIGNED_OUT_KEY, "1");
}

/** The provider sent the browser back without a finished sign-in. */
export function markAccountCallbackFailed(session: Storage | null): void {
  write(session, CALLBACK_FAILED_KEY, "1");
}

/** A new sign-in has started, so earlier outcomes no longer decide what the gate shows. */
export function clearAccountSignInOutcome(storage: {
  readonly local: Storage | null;
  readonly session: Storage | null;
}): void {
  write(storage.local, SIGNED_OUT_KEY, null);
  write(storage.session, CALLBACK_FAILED_KEY, null);
}

/** Records that this tab is sending itself to sign-in. False when it could not be recorded. */
export function recordAutoSignIn(session: Storage | null, nowMs: number): boolean {
  return write(session, AUTO_SIGN_IN_AT_KEY, String(nowMs));
}

function safeStorage(get: () => Storage): Storage | null {
  try {
    return get();
  } catch {
    return null;
  }
}

/** This page's storage, or null for whichever the browser blocks. */
export function browserSignInStorage(): {
  readonly local: Storage | null;
  readonly session: Storage | null;
} {
  return {
    local: safeStorage(() => window.localStorage),
    session: safeStorage(() => window.sessionStorage),
  };
}
