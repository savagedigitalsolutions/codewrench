// @effect-diagnostics nodeBuiltinImport:off -- Electron main process, one small local consent record.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { AccountIdentityChange } from "../account/AccountSessionCore.ts";
import { oneLine } from "./dialogText.ts";
import type { ServerBinding } from "./serverBinding.ts";
import type { TrustAsked } from "./trustAsked.ts";

/** Far more connections than one person has; it only keeps the record small. */
const MAX_CONNECTIONS = 32;
const MAX_BYTES = 16_384;
/** Raise it when the format changes: approvals saved before then stop counting and are asked anew. */
const RECORD_VERSION = 3;

/** The parts of Electron's `safeStorage` the record needs. */
export interface TrustEncryption {
  readonly isEncryptionAvailable: () => boolean;
  readonly encryptString: (text: string) => Buffer;
  readonly decryptString: (bytes: Buffer) => string;
}

interface TrustRecord {
  readonly userId: string;
  readonly deviceId: string;
  /** At most one direct and one T3 Connect entry per server, each with its own approval. */
  readonly servers: ReadonlyArray<ServerBinding>;
}

/** Whether `now` is another state of the connection in `saved`, so that it takes its place. */
const sameConnection = (saved: ServerBinding, now: ServerBinding) =>
  saved.environmentId === now.environmentId && saved.kind === now.kind;

/** Nothing about how the app reaches the server changed. */
const sameBinding = (left: ServerBinding, right: ServerBinding) =>
  sameConnection(left, right) && left.address === right.address && left.token === right.token;

/** The same server, whether it moved to another address or was paired again. Both at once is not. */
const sameServer = (saved: ServerBinding, now: ServerBinding) =>
  sameConnection(saved, now) &&
  (saved.address === now.address || (saved.token !== null && saved.token === now.token));

/**
 * `on`: the owner's own requests over this connection start without the dialog. `suspended`: saved,
 * but nobody is signed in. `unavailable`: this computer cannot keep the record safely, or does not
 * know which server this is.
 */
export type ComputerTrustState = "on" | "off" | "suspended" | "unavailable";

export type ComputerTrust = ReturnType<typeof createComputerTrust>;

/**
 * "Trust This Computer": the owner's one-time approval, encrypted by the operating system and
 * bound to the signed-in account, this device and each connection it was given for. Call `grant` only
 * from a click on a native dialog in the main process. Replacement and removal are synchronous,
 * so a late write cannot undo a sign-out.
 */
export function createComputerTrust(options: {
  readonly directory: string | undefined;
  readonly deviceId: string;
  readonly encryption: TrustEncryption;
  /** Trust may have shrunk: end any session that depended on it. */
  readonly onReduced: () => void;
}) {
  const file = options.directory && NodePath.join(options.directory, "computer-trust.bin");
  /** There while trust was revoked and its record may still be on disk: that record is void. */
  const marker = options.directory && NodePath.join(options.directory, "computer-trust.revoked");
  let userId: string | null = null;
  /** Undefined until the file could be read; a locked key store is not "no trust". */
  let record: TrustRecord | null | undefined;

  const available = () => {
    try {
      return Boolean(file) && options.encryption.isEncryptionAvailable();
    } catch {
      return false;
    }
  };

  const payload = (value: TrustRecord) =>
    JSON.stringify({
      version: RECORD_VERSION,
      userId: value.userId,
      deviceId: value.deviceId,
      servers: value.servers.map(({ environmentId, kind, address, token }) => ({
        environmentId,
        kind,
        address,
        token,
      })),
    });

  /** Only a record this app would write itself counts; anything else needs fresh consent. */
  const parse = (text: string): TrustRecord | null => {
    try {
      const value = JSON.parse(text) as Partial<TrustRecord> | null;
      if (
        typeof value?.userId !== "string" ||
        value.deviceId !== options.deviceId ||
        !Array.isArray(value.servers) ||
        value.servers.length === 0 ||
        value.servers.length > MAX_CONNECTIONS ||
        !value.servers.every(
          (server: Partial<ServerBinding> | null) =>
            typeof server?.environmentId === "string" &&
            server.environmentId !== "" &&
            (server.kind === "direct" || server.kind === "relay") &&
            typeof server.address === "string" &&
            server.address !== "" &&
            (server.token === null || (typeof server.token === "string" && server.token !== "")),
        )
      )
        return null;
      const parsed = value as TrustRecord;
      if (
        parsed.servers.some((server, index) =>
          parsed.servers.slice(0, index).some((earlier) => sameConnection(earlier, server)),
        )
      )
        return null;
      return payload(parsed) === text ? parsed : null;
    } catch {
      return null;
    }
  };

  const load = (): TrustRecord | null | undefined => {
    if (record !== undefined || !file || !marker) return record;
    try {
      if (NodeFS.lstatSync(marker, { throwIfNoEntry: false })) {
        clear();
        return null;
      }
      const stat = NodeFS.lstatSync(file, { throwIfNoEntry: false });
      if (!stat || !stat.isFile() || !stat.size || stat.size > MAX_BYTES) return (record = null);
      if (!available()) return undefined;
      return (record = parse(options.encryption.decryptString(NodeFS.readFileSync(file))));
    } catch {
      return undefined;
    }
  };

  const save = (next: TrustRecord): boolean => {
    if (!file || !marker || !available()) return false;
    const temporary = `${file}.${NodeCrypto.randomUUID()}`;
    try {
      const bytes = options.encryption.encryptString(payload(next));
      if (!bytes.length || bytes.length > MAX_BYTES) return false;
      NodeFS.writeFileSync(temporary, bytes, { mode: 0o600, flag: "wx" });
      // Read it back through the key store before saying that it was saved.
      if (options.encryption.decryptString(NodeFS.readFileSync(temporary)) !== payload(next))
        throw new Error("Could not verify the saved approval");
      NodeFS.renameSync(temporary, file);
      // An old revocation would void this record at the next start.
      record = null;
      NodeFS.rmSync(marker, { force: true });
      record = next;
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

  /** False when trust could come back after a restart: neither removed nor marked as revoked. */
  const clear = (): boolean => {
    record = null;
    if (!file || !marker) return true;
    const works = (act: () => void) => {
      try {
        act();
        return true;
      } catch {
        return false;
      }
    };
    // First, so that a quit or a failure from here on leaves the record void.
    const marked = works(() => NodeFS.writeFileSync(marker, "", { mode: 0o600 }));
    const removed =
      works(() => NodeFS.rmSync(file, { force: true })) || works(() => NodeFS.truncateSync(file));
    if (removed) works(() => NodeFS.rmSync(marker, { force: true }));
    return marked || removed;
  };

  const signedIn = (next: string | null) => {
    userId = next;
    const saved = next === null ? null : load();
    if (saved && saved.userId !== next) clear();
  };

  const state = (server: ServerBinding | null): ComputerTrustState => {
    if (server === null || !available()) return "unavailable";
    const saved = load();
    if (saved === undefined) return "unavailable";
    if (!saved?.servers.some((known) => sameServer(known, server))) return "off";
    if (userId === null) return "suspended";
    if (saved.userId === userId) return "on";
    // The key store was locked when this account signed in: the other account's trust ends now.
    clear();
    return "off";
  };

  return {
    state,
    /** How many servers have saved trust, over either connection, for "turn off everywhere". */
    count: () => new Set(load()?.servers.map((known) => known.environmentId)).size,
    /** Whether any server with this id has saved trust. Only `state` says that this is that server. */
    has: (environmentId: string) =>
      load()?.servers.some((known) => known.environmentId === environmentId) ?? false,
    /**
     * Call when a trusted server was seen again. One that moved or was paired again stays trusted,
     * so its next move is measured from here. A server that is not trusted changes nothing.
     */
    follow: (server: ServerBinding): void => {
      if (state(server) !== "on") return;
      const saved = load()!;
      const known = saved.servers.find((candidate) => sameServer(candidate, server))!;
      if (known.address === server.address && known.token === server.token) return;
      save({ ...saved, servers: saved.servers.map((entry) => (entry === known ? server : entry)) });
    },
    /** The signed-in account, or null; `grant` needs one. */
    account: () => userId,
    /** Sets the account found at startup, before any change is reported. */
    start: signedIn,
    /** Pass every `onIdentityChange` here. */
    identityChanged: (change: AccountIdentityChange) => {
      if (change.reason === "signed_out") {
        userId = null;
        clear();
      } else signedIn(change.userId);
      options.onReduced();
    },
    grant: (server: ServerBinding): boolean => {
      const saved = load();
      if (userId === null || server.environmentId === "" || saved === undefined) return false;
      const kept = (saved?.userId === userId ? saved.servers : []).filter(
        (known) => !sameConnection(known, server),
      );
      if (kept.length >= MAX_CONNECTIONS) return false;
      return save({ userId, deviceId: options.deviceId, servers: [...kept, server] });
    },
    /** Turns trust off for one server over both its connections, or for all servers. Returns false when that did not stick. */
    revoke: (environmentId?: string): boolean => {
      const saved = load();
      const kept =
        environmentId === undefined || !saved
          ? []
          : saved.servers.filter((known) => known.environmentId !== environmentId);
      // If the shorter record cannot be written, dropping all trust is the safe way to fail.
      const done = saved && kept.length > 0 && save({ ...saved, servers: kept });
      const removed = done || clear();
      options.onReduced();
      return removed;
    },
  };
}

/** How long the question stays away after the owner chose Not Now. */
export const TRUST_COOL_DOWN_MS = 60_000;

/** Ids end up in the consent dialog, so nothing that could pose as its text is accepted. */
const PLAIN_ID = /^[\w.:-]{1,128}$/u;

/** What stands in the way of giving trust from the question about one request. */
export type ConsentBlock = "signed_out" | "suspended" | "unavailable";

/**
 * The only way trust is given. A page may call `request` or `offerOnce`, but all that does is put the
 * question on this computer's screen; the owner's click there decides. One question at a time, none
 * for `TRUST_COOL_DOWN_MS` after "Not Now" (so a page cannot wear the owner down), never while
 * an agent has control (it could be the one clicking), and only for the account that was asked.
 * `offer` is for the question about one request, which the controller asks while nobody has control.
 */
export function createTrustConsent(options: {
  readonly trust: Pick<ComputerTrust, "account" | "grant" | "state">;
  /** What the owner was shown and answered before. */
  readonly asked: TrustAsked;
  /** Looks up again which server an id stands for. */
  readonly identify: (environmentId: string) => Promise<ServerBinding | null>;
  /** An agent has control of this computer, or is asking for it. */
  readonly inUse: () => boolean;
  /** Trust would count here: the running helper can work by name. */
  readonly counts: () => boolean;
  /** Resolves to false when `signal` closes the question. */
  readonly ask: (request: {
    readonly label: string;
    readonly environmentId: string;
    readonly signal?: AbortSignal;
  }) => Promise<boolean>;
  /** Tells the owner that their click on Trust This Computer was not saved. */
  readonly notSaved: () => void;
  readonly now?: () => number;
}) {
  const { trust, asked } = options;
  const now = options.now ?? (() => performance.now());
  let asking = false;
  let quietUntil = Number.NEGATIVE_INFINITY;
  /** What the app brought up by itself since it started; the next time is a later start. */
  const broughtUp = new Set<string>();
  const pair = (account: string, environmentId: string) => JSON.stringify([account, environmentId]);
  const coolingDown = () => now() < quietUntil;
  const named = (label: string | undefined) => oneLine(label ?? "", 80) || "Unnamed";

  /** Whether a question about `server` may go on the screen now. */
  const askable = (server: ServerBinding | null): server is ServerBinding =>
    !asking &&
    !coolingDown() &&
    trust.account() !== null &&
    server !== null &&
    !options.inUse() &&
    options.counts() &&
    PLAIN_ID.test(server.environmentId);

  /**
   * Saves trust after the owner's click, only for the account that was asked and only when `found`,
   * looked up after the click, is still the server that was shown. False when nothing was saved.
   */
  const give = (account: string, shown: ServerBinding, found: ServerBinding | null): boolean => {
    if (
      !options.counts() ||
      trust.account() !== account ||
      found === null ||
      !sameBinding(shown, found) ||
      trust.state(found) !== "off" ||
      !trust.grant(found)
    )
      return false;
    asked.answered(account, found.environmentId);
    return true;
  };

  const question = async (
    account: string,
    label: string | undefined,
    server: ServerBinding,
    signal?: AbortSignal,
  ) => {
    const { environmentId } = server;
    asking = true;
    try {
      const agreed = await options.ask({
        environmentId,
        label: named(label),
        ...(signal ? { signal } : {}),
      });
      if (agreed) {
        const found = await options.identify(environmentId).catch(() => null);
        const saved = !options.inUse() && give(account, server, found);
        // Turned on some other way meanwhile, the owner has what they asked for.
        if (!saved && trust.state(found) !== "on") options.notSaved();
        return;
      }
      quietUntil = now() + TRUST_COOL_DOWN_MS;
      // Closed by its signal, nobody answered it.
      if (!signal?.aborted) asked.answered(account, environmentId);
    } finally {
      asking = false;
    }
  };

  /** Whether the app may bring it up by itself for the signed-in account and this server. */
  const due = (environmentId: string): boolean => {
    const account = trust.account();
    return (
      account !== null &&
      !broughtUp.has(pair(account, environmentId)) &&
      asked.open(account, environmentId)
    );
  };

  return {
    coolingDown,
    asking: () => asking,
    due,
    request: async (input: { readonly label: string; readonly server: ServerBinding | null }) => {
      const { server } = input;
      const account = trust.account();
      if (account === null || !askable(server) || trust.state(server) !== "off") return;
      await question(account, input.label, server);
    },
    /**
     * Asks without the owner having looked for it; true when the question was shown. Not Now is
     * remembered for good. A question that closed unanswered may come back after a later start of
     * the app, until it was shown `MAX_SHOWINGS` times to this account for this server.
     */
    offerOnce: async (input: {
      readonly server: ServerBinding | null;
      /** Read last: whether the owner is at this app with nothing else to answer. */
      readonly ready: () => boolean;
      /** Closes the question unanswered. */
      readonly signal: AbortSignal;
    }): Promise<boolean> => {
      const { server } = input;
      const account = trust.account();
      if (account === null || !askable(server) || !due(server.environmentId)) return false;
      const state = trust.state(server);
      // Whoever turned it on knows it, and turning it off later is no reason to ask.
      if (state === "on") asked.answered(account, server.environmentId);
      if (state !== "off" || !input.ready()) return false;
      // Written down first: a question that could come back at every start is not shown at all.
      if (!asked.shown(account, server.environmentId)) return false;
      broughtUp.add(pair(account, server.environmentId));
      await question(account, server.label, server, input.signal);
      return true;
    },
    /**
     * What Always Allow would cover in the question about one request, or why it cannot be offered;
     * null when there is nothing to say. Call `accept` only after the owner's click on that button,
     * with the server as looked up after it.
     */
    offer: (server: ServerBinding | null) => {
      const account = trust.account();
      if (!options.counts()) return null;
      const state = trust.state(server);
      if (state === "suspended") return "suspended" satisfies ConsentBlock;
      if (account === null) return "signed_out" satisfies ConsentBlock;
      if (server === null || state === "unavailable" || !PLAIN_ID.test(server.environmentId))
        return "unavailable" satisfies ConsentBlock;
      if (state !== "off") return null;
      return {
        label: named(server.label),
        environmentId: server.environmentId,
        accept: (found: ServerBinding | null): boolean => give(account, server, found),
      };
    },
  };
}
