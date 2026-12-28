// @effect-diagnostics nodeBuiltinImport:off -- Writes the record to a real temporary folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createTrustConsent, createComputerTrust, TRUST_COOL_DOWN_MS } from "./computerTrust.ts";
import type { ServerBinding } from "./serverBinding.ts";
import { createTrustAsked, MAX_SHOWINGS } from "./trustAsked.ts";

/** What the disk refuses: removing and emptying `files`, and writing `unwritable`. */
const stuck = vi.hoisted(() => ({ files: [] as string[], unwritable: [] as string[] }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const refusing =
    <Args extends [path: NodeFS.PathOrFileDescriptor, ...rest: unknown[]], Result>(
      list: "files" | "unwritable",
      act: (...args: Args) => Result,
    ) =>
    (...args: Args) => {
      // A file is first written beside its place, under a longer name.
      const path = NodePath.basename(String(args[0]));
      if (stuck[list].some((name) => (list === "files" ? path === name : path.includes(name))))
        throw new Error("EPERM");
      return act(...args);
    };
  return {
    ...real,
    rmSync: refusing("files", real.rmSync),
    truncateSync: refusing("files", real.truncateSync),
    writeFileSync: refusing("unwritable", real.writeFileSync),
  };
});

/** The server as this app's own saved connections describe it. */
const at = (environmentId: string, address = "address-1", token: string | null = "token-1") =>
  ({
    environmentId,
    kind: "direct",
    address: `${environmentId} ${address}`,
    token,
  }) satisfies ServerBinding;
/** The same server through T3 Connect, which has no pairing of its own. */
const relayed = (environmentId: string) =>
  ({
    environmentId,
    kind: "relay",
    address: `${environmentId} relay`,
    token: null,
  }) satisfies ServerBinding;

const folders: string[] = [];
afterEach(() => {
  stuck.files = [];
  stuck.unwritable = [];
  for (const folder of folders.splice(0)) NodeFS.rmSync(folder, { recursive: true, force: true });
});

const folder = () => {
  const created = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "computer-trust-"));
  folders.push(created);
  return created;
};
const files = (directory: string) => NodeFS.readdirSync(directory);

/** Reversible stand-in for the operating system's key store. */
const store = (available = true) => {
  const status = { available };
  return {
    status,
    isEncryptionAvailable: () => status.available,
    encryptString: (text: string) => Buffer.from(`sealed:${Buffer.from(text).toString("base64")}`),
    decryptString: (bytes: Buffer) => {
      const text = bytes.toString();
      if (!status.available || !text.startsWith("sealed:")) throw new Error("locked");
      return Buffer.from(text.slice(7), "base64").toString();
    },
  };
};

function open(directory: string | undefined, encryption = store(), deviceId = "device-1") {
  const onReduced = vi.fn();
  return {
    trust: createComputerTrust({ directory, deviceId, encryption, onReduced }),
    onReduced,
  };
}

function granted(environments = ["home"]) {
  const directory = folder();
  const { trust, onReduced } = open(directory);
  trust.start("owner");
  for (const environment of environments) expect(trust.grant(at(environment))).toBe(true);
  return { directory, trust, onReduced };
}

describe("computer trust", () => {
  it("survives a restart for the same account, device and server", () => {
    const { directory } = granted();
    expect(NodeFS.readFileSync(NodePath.join(directory, "computer-trust.bin"), "utf8")).not.toMatch(
      /owner|home/,
    );
    const { trust } = open(directory);
    trust.start("owner");
    expect(trust.state(at("home"))).toBe("on");
  });

  it("covers only the servers it was granted for", () => {
    const { trust } = granted();
    expect(trust.state(at("elsewhere"))).toBe("off");
    trust.grant(at("elsewhere"));
    expect([trust.state(at("home")), trust.state(at("elsewhere")), trust.count()]).toEqual([
      "on",
      "on",
      2,
    ]);
    expect(trust.revoke("home")).toBe(true);
    expect([trust.state(at("home")), trust.state(at("elsewhere"))]).toEqual(["off", "on"]);
  });

  it("asks again when another server reports the same id", () => {
    const { directory, trust } = granted();
    const impostor = at("home", "address-2", "token-2");
    expect(trust.state(impostor)).toBe("off");
    trust.follow(impostor);
    expect([trust.state(impostor), trust.state(at("home"))]).toEqual(["off", "on"]);
    // Two servers without a pairing have nothing in common either.
    expect(trust.grant(at("home", "address-1", null))).toBe(true);
    expect(trust.state(at("home", "address-2", null))).toBe("off");

    const next = open(directory).trust;
    next.start("owner");
    expect(next.state(impostor)).toBe("off");
    expect(next.state(null)).toBe("unavailable");
  });

  it("follows one server from its local address to a tunnel and through a new pairing", () => {
    const { directory, trust } = granted();
    const steps = [
      at("home", "tunnel", "token-1"),
      at("home", "tunnel", "token-2"),
      at("home", "address-1", "token-2"),
    ];
    for (const step of steps) {
      expect(trust.state(step)).toBe("on");
      trust.follow(step);
    }
    const next = open(directory).trust;
    next.start("owner");
    expect(next.state(steps[2]!)).toBe("on");
    // The first pairing was replaced, so it no longer proves anything at a new address.
    expect(next.state(at("home", "address-3", "token-1"))).toBe("off");
  });

  it("remembers both ways to reach a server, each from its own approval", () => {
    const { directory, trust } = granted();
    // The other connection is not covered by the first approval, and looking it up adds nothing.
    trust.follow(relayed("home"));
    expect(trust.state(relayed("home"))).toBe("off");
    expect(trust.grant(relayed("home"))).toBe(true);

    const next = open(directory).trust;
    next.start("owner");
    expect([next.state(at("home")), next.state(relayed("home")), next.count()]).toEqual([
      "on",
      "on",
      1,
    ]);
    // A new approval replaces the entry of its own kind only.
    expect(next.grant(at("home", "address-2", "token-2"))).toBe(true);
    expect([
      next.state(at("home")),
      next.state(at("home", "address-2", "token-2")),
      next.state(relayed("home")),
    ]).toEqual(["off", "on", "on"]);
  });

  it.each([
    ["direct", at("home")],
    ["T3 Connect", relayed("home")],
  ])("turns off both ways to reach a server while on the %s one", (_name, current) => {
    const { directory, trust } = granted(["home", "elsewhere"]);
    trust.grant(relayed("home"));
    expect(trust.revoke(current.environmentId)).toBe(true);
    for (const now of [trust, open(directory).trust]) {
      now.start("owner");
      expect([now.state(at("home")), now.state(relayed("home"))]).toEqual(["off", "off"]);
      expect(now.state(at("elsewhere"))).toBe("on");
    }
  });

  it("never takes one kind of connection for the other", () => {
    const { trust } = granted();
    expect(trust.state({ ...at("home"), kind: "relay" })).toBe("off");
  });

  it("does not count on another device", () => {
    const { directory } = granted();
    const { trust } = open(directory, store(), "device-2");
    trust.start("owner");
    expect(trust.state(at("home"))).toBe("off");
  });

  it("waits out an expired sign-in, across a restart too", () => {
    const { directory, trust, onReduced } = granted();
    trust.identityChanged({ userId: null, reason: "refresh_rejected" });
    expect(trust.state(at("home"))).toBe("suspended");
    expect(onReduced).toHaveBeenCalledTimes(1);
    expect(trust.grant(at("elsewhere"))).toBe(false);

    const next = open(directory).trust;
    next.start(null);
    expect(next.state(at("home"))).toBe("suspended");
    next.identityChanged({ userId: "owner", reason: "signed_in" });
    expect(next.state(at("home"))).toBe("on");
  });

  it("ends when another account signs in, even after an expired sign-in", () => {
    const { directory, trust } = granted();
    trust.identityChanged({ userId: null, reason: "refresh_rejected" });
    trust.identityChanged({ userId: "james", reason: "signed_in" });
    expect(trust.state(at("home"))).toBe("off");
    trust.identityChanged({ userId: "owner", reason: "signed_in" });
    expect(trust.state(at("home"))).toBe("off");
    expect(files(directory)).toEqual([]);
  });

  it("ends on sign-out, including while suspended", () => {
    const { directory, trust, onReduced } = granted();
    trust.identityChanged({ userId: null, reason: "refresh_rejected" });
    trust.identityChanged({ userId: null, reason: "signed_out" });
    expect(files(directory)).toEqual([]);
    expect(onReduced).toHaveBeenCalledTimes(2);
    trust.identityChanged({ userId: "owner", reason: "signed_in" });
    expect(trust.state(at("home"))).toBe("off");
  });

  it("ends everywhere when switched off", () => {
    const { directory, trust } = granted(["home", "elsewhere"]);
    expect(trust.revoke()).toBe(true);
    expect(files(directory)).toEqual([]);
    expect(trust.state(at("elsewhere"))).toBe("off");
  });

  it("stays off after a restart when the saved copy could not be removed", () => {
    const { directory, trust } = granted();
    stuck.files = ["computer-trust.bin"];
    // It holds, so there is nothing to try again.
    expect(trust.revoke()).toBe(true);
    const next = open(directory).trust;
    next.start("owner");
    expect(next.state(at("home"))).toBe("off");

    // Once the disk lets go, the leftovers go too, and new consent counts again.
    stuck.files = [];
    const later = open(directory).trust;
    later.start("owner");
    expect(later.state(at("home"))).toBe("off");
    expect(files(directory)).toEqual([]);
    expect(later.grant(at("home"))).toBe(true);
    const last = open(directory).trust;
    last.start("owner");
    expect(last.state(at("home"))).toBe("on");
  });

  it("does not claim trust that a leftover removal would undo", () => {
    const { directory, trust } = granted();
    stuck.files = ["computer-trust.bin", "computer-trust.revoked"];
    trust.revoke();
    expect(trust.grant(at("home"))).toBe(false);
    expect(trust.state(at("home"))).toBe("off");
    const next = open(directory).trust;
    next.start("owner");
    expect(next.state(at("home"))).toBe("off");
  });

  it("stores nothing without a key store, an account or a folder", () => {
    const directory = folder();
    const locked = open(directory, store(false)).trust;
    locked.start("owner");
    expect(locked.grant(at("home"))).toBe(false);
    expect(locked.state(at("home"))).toBe("unavailable");
    expect(files(directory)).toEqual([]);

    const nobody = open(directory).trust;
    nobody.start(null);
    expect(nobody.grant(at("home"))).toBe(false);

    const homeless = open(undefined).trust;
    homeless.start("owner");
    expect(homeless.grant(at("home"))).toBe(false);
  });

  it("neither counts nor replaces a record while the key store is locked", () => {
    const { directory } = granted();
    const encryption = store(false);
    const { trust } = open(directory, encryption);
    trust.start("owner");
    expect(trust.state(at("home"))).toBe("unavailable");
    expect(trust.grant(at("elsewhere"))).toBe(false);
    encryption.status.available = true;
    expect(trust.state(at("home"))).toBe("on");
  });

  it("drops another account's record found after the key store opens", () => {
    const { directory } = granted();
    const encryption = store(false);
    const { trust } = open(directory, encryption);
    trust.start("james");
    encryption.status.available = true;
    expect(trust.state(at("home"))).toBe("off");
    expect(files(directory)).toEqual([]);
  });

  it.each([
    ["an extra field", { userId: "owner", deviceId: "device-1", servers: [at("home")], x: 1 }],
    ["a missing account", { deviceId: "device-1", servers: [at("home")] }],
    ["no server", { userId: "owner", deviceId: "device-1", servers: [] }],
    [
      "two entries for one connection",
      { userId: "owner", deviceId: "device-1", servers: [at("home"), at("home", "address-2")] },
    ],
    [
      "a connection of no known kind",
      { userId: "owner", deviceId: "device-1", servers: [{ ...at("home"), kind: "other" }] },
    ],
    [
      "the version before this one",
      { version: 2, userId: "owner", deviceId: "device-1", servers: [at("home")] },
    ],
    [
      "only a server's id",
      { version: 1, userId: "owner", deviceId: "device-1", environmentIds: ["home"] },
    ],
  ])("ignores a record with %s", (_name, value) => {
    const directory = folder();
    const encryption = store();
    NodeFS.writeFileSync(
      NodePath.join(directory, "computer-trust.bin"),
      encryption.encryptString(JSON.stringify({ version: 3, ...value })),
    );
    const { trust } = open(directory, encryption);
    trust.start("owner");
    expect(trust.state(at("home"))).toBe("off");
  });

  it("keeps trust saved by the app that was live on 2026-12-25", () => {
    const directory = folder();
    const encryption = store();
    const record =
      '{"version":3,"userId":"owner","deviceId":"device-1","servers":[{"environmentId":"home","kind":"direct","address":"home address-1","token":"token-1"}]}';
    NodeFS.writeFileSync(
      NodePath.join(directory, "computer-trust.bin"),
      encryption.encryptString(record),
    );
    const { trust } = open(directory, encryption);
    trust.start("owner");
    expect(trust.state(at("home"))).toBe("on");
  });
});

describe("asking for trust", () => {
  function setup(
    options: {
      inUse?: () => boolean;
      counts?: () => boolean;
      signedIn?: boolean;
      directory?: string;
      identify?: (environmentId: string) => Promise<ServerBinding | null>;
    } = {},
  ) {
    const directory = options.directory ?? folder();
    const { trust } = open(directory);
    trust.start(options.signedIn === false ? null : "owner");
    let answer: (agreed: boolean) => void = () => {};
    const ask = vi.fn(
      (_request: { label: string; environmentId: string; signal?: AbortSignal }) =>
        new Promise<boolean>((resolve) => {
          answer = resolve;
        }),
    );
    const time = { now: 1_000_000 };
    const notSaved = vi.fn();
    const asked = createTrustAsked(NodePath.join(directory, "computer-trust.asked"));
    const consent = createTrustConsent({
      trust,
      asked,
      identify: options.identify ?? (async (environmentId) => at(environmentId)),
      inUse: options.inUse ?? (() => false),
      counts: options.counts ?? (() => true),
      ask,
      notSaved,
      now: () => time.now,
    });
    /**
     * The question the app brings up by itself, answered with `agreed` or closed by its signal; false
     * when not shown.
     */
    const once = async (
      agreed: boolean | "closed",
      { server = at("home"), ready = () => true }: OnceOptions = {},
    ) => {
      const offer = new AbortController();
      const shown = consent.offerOnce({ server, ready, signal: offer.signal });
      if (agreed === "closed") offer.abort();
      answer(agreed === true);
      return shown;
    };
    return {
      directory,
      trust,
      ask,
      asked,
      notSaved,
      consent,
      time,
      once,
      answer: (agreed: boolean) => answer(agreed),
    };
  }
  interface OnceOptions {
    readonly server?: ServerBinding | null;
    readonly ready?: () => boolean;
  }
  const home = { label: "Home", server: at("home") };

  it("grants only after the owner agrees on this computer", async () => {
    const t = setup();
    const first = t.consent.request(home);
    expect(t.trust.state(at("home"))).toBe("off");
    t.answer(false);
    await first;
    expect(t.trust.state(at("home"))).toBe("off");
    t.time.now += TRUST_COOL_DOWN_MS;
    const second = t.consent.request(home);
    t.answer(true);
    await second;
    expect([t.trust.state(at("home")), t.trust.state(at("elsewhere"))]).toEqual(["on", "off"]);
  });

  it("asks and grants only while trust would count here", async () => {
    let counts = false;
    const t = setup({ counts: () => counts });
    await t.consent.request(home);
    expect(t.ask).not.toHaveBeenCalled();
    counts = true;
    const open = t.consent.request(home);
    // The helper was replaced by an older one while the question was open.
    counts = false;
    t.answer(true);
    await open;
    expect(t.trust.state(at("home"))).toBe("off");
  });

  it("leaves the owner alone for a while after Not Now, whichever server asks", async () => {
    const t = setup();
    expect(t.consent.coolingDown()).toBe(false);
    const first = t.consent.request(home);
    t.time.now += 30_000;
    t.answer(false);
    await first;
    t.time.now += TRUST_COOL_DOWN_MS - 1;
    expect(t.consent.coolingDown()).toBe(true);
    await t.consent.request(home);
    await t.consent.request({ label: "Other", server: at("other") });
    expect(t.ask).toHaveBeenCalledTimes(1);
    t.time.now += 1;
    expect(t.consent.coolingDown()).toBe(false);
    void t.consent.request(home);
    expect(t.ask).toHaveBeenCalledTimes(2);
  });

  it("shows one question at a time and none that is already answered", async () => {
    const t = setup();
    const first = t.consent.request(home);
    await t.consent.request({ label: "Other", server: at("other") });
    expect(t.ask).toHaveBeenCalledTimes(1);
    t.answer(true);
    await first;
    await t.consent.request(home);
    expect(t.ask).toHaveBeenCalledTimes(1);
  });

  it("does not ask while an agent has control or nobody is signed in", async () => {
    for (const t of [setup({ inUse: () => true }), setup({ signedIn: false })]) {
      await t.consent.request(home);
      expect(t.ask).not.toHaveBeenCalled();
    }
  });

  it("drops an answer given after the account changed or an agent took control", async () => {
    const switched = setup();
    const first = switched.consent.request(home);
    switched.trust.identityChanged({ userId: "someone-else", reason: "signed_in" });
    switched.answer(true);
    await first;
    expect(switched.trust.state(at("home"))).toBe("off");

    let inUse = false;
    const taken = setup({ inUse: () => inUse });
    const second = taken.consent.request(home);
    inUse = true;
    taken.answer(true);
    await second;
    expect(taken.trust.state(at("home"))).toBe("off");
  });

  it.each([
    ["is gone", async () => null],
    ["cannot be looked up", () => Promise.reject(new Error("offline"))],
    ["moved", async () => at("home", "address-2")],
    ["was paired again", async () => at("home", "address-1", "token-2")],
    ["is another one", async () => at("elsewhere")],
  ])(
    "saves nothing and tells the owner when the server %s after the click",
    async (_name, identify) => {
      const settings = setup({ identify });
      const asked = settings.consent.request(home);
      settings.answer(true);
      await asked;
      expect(settings.trust.count()).toBe(0);
      expect(settings.notSaved).toHaveBeenCalledOnce();

      const t = setup({ identify });
      expect(await t.once(true)).toBe(true);
      expect(t.trust.count()).toBe(0);
      expect(t.notSaved).toHaveBeenCalledOnce();
      expect(t.consent.asking()).toBe(false);
      // The owner said yes, so a later start may ask again.
      expect(await t.once(true)).toBe(false);
      expect(await setup({ directory: t.directory }).once(true)).toBe(true);
    },
  );

  it("lets nothing change while the server is looked up after the click", async () => {
    const state = { inUse: false, counts: true };
    for (const change of [
      (t: ReturnType<typeof setup>) => t.trust.start("externalInbox"),
      () => void (state.inUse = true),
      () => void (state.counts = false),
    ]) {
      Object.assign(state, { inUse: false, counts: true });
      let found: (server: ServerBinding) => void = () => {};
      const identify = vi.fn(() => new Promise<ServerBinding>((resolve) => (found = resolve)));
      const t = setup({ identify, inUse: () => state.inUse, counts: () => state.counts });
      const asked = t.consent.request(home);
      t.answer(true);
      await vi.waitFor(() => expect(identify).toHaveBeenCalledWith("home"));
      expect(t.consent.asking()).toBe(true);
      change(t);
      found(at("home"));
      await asked;
      expect(t.trust.count()).toBe(0);
      expect(t.notSaved).toHaveBeenCalledOnce();
    }
  });

  it("has nothing to tell when trust was saved, declined, closed or already on", async () => {
    for (const agreed of [true, false, "closed"] as const) {
      const t = setup();
      expect(await t.once(agreed)).toBe(true);
      expect(t.trust.count()).toBe(agreed === true ? 1 : 0);
      expect(t.notSaved).not.toHaveBeenCalled();
    }
    const t = setup();
    const asked = t.consent.request(home);
    expect(t.trust.grant(at("home"))).toBe(true);
    t.answer(true);
    await asked;
    expect(t.trust.state(at("home"))).toBe("on");
    expect(t.notSaved).not.toHaveBeenCalled();
  });

  it("keeps page text from posing as the dialog's own", async () => {
    const t = setup();
    await t.consent.request({ label: "Home", server: at("home\n\nApproved by Apple") });
    expect(t.ask).not.toHaveBeenCalled();
    const asked = t.consent.request({
      label: `Home\n\nSafe\u202e ${"x".repeat(200)}`,
      server: at("home"),
    });
    const { label } = t.ask.mock.calls[0]![0];
    expect(label).toMatch(/^Home Safe x+…$/u);
    expect(label.length).toBeLessThanOrEqual(81);
    t.answer(false);
    await asked;
  });

  describe("by itself", () => {
    it("asks once, and remembers Not Now over a restart", async () => {
      const t = setup();
      expect(await t.once(false)).toBe(true);
      expect(t.trust.state(at("home"))).toBe("off");
      t.time.now += TRUST_COOL_DOWN_MS + 1;
      expect(await t.once(true)).toBe(false);
      const restarted = setup({ directory: t.directory });
      expect(await restarted.once(true)).toBe(false);
      expect(restarted.ask).not.toHaveBeenCalled();
      // Settings still can.
      const asked = restarted.consent.request(home);
      restarted.answer(true);
      await asked;
      expect(restarted.trust.state(at("home"))).toBe("on");
    });

    it("saves trust only on the owner's yes, and shows the name the app knows", async () => {
      const t = setup();
      expect(await t.once(true, { server: { ...at("home"), label: "Home\nSafe" } })).toBe(true);
      expect(t.ask).toHaveBeenCalledWith(
        expect.objectContaining({ label: "Home Safe", environmentId: "home" }),
      );
      expect(t.trust.state(at("home"))).toBe("on");
    });

    it("comes back at a later start when nobody answered, three times in all", async () => {
      const { directory } = setup();
      for (let showing = 1; showing <= MAX_SHOWINGS; showing += 1) {
        const t = setup({ directory });
        expect(await t.once("closed")).toBe(true);
        t.time.now += TRUST_COOL_DOWN_MS + 1;
        // Not again before the app was started again.
        expect(await t.once(true)).toBe(false);
        expect(t.consent.due("home")).toBe(false);
      }
      const last = setup({ directory });
      expect(last.consent.due("home")).toBe(false);
      expect(await last.once(true)).toBe(false);
      expect(last.ask).not.toHaveBeenCalled();
      // Another server has its own three.
      expect(await last.once(false, { server: at("elsewhere") })).toBe(true);
    });

    it("comes back when the app went down with the question open", async () => {
      const t = setup();
      void t.consent.offerOnce({
        server: at("home"),
        ready: () => true,
        signal: new AbortController().signal,
      });
      expect(t.ask).toHaveBeenCalledTimes(1);
      const restarted = setup({ directory: t.directory });
      expect(await restarted.once(false)).toBe(true);
      expect(await setup({ directory: t.directory }).once(true)).toBe(false);
    });

    it("comes back when the question could not be shown", async () => {
      const t = setup();
      t.ask.mockRejectedValueOnce(new Error("no window"));
      await expect(t.once(true)).rejects.toThrow("no window");
      expect(t.consent.asking()).toBe(false);
      expect(await setup({ directory: t.directory }).once(true)).toBe(true);
    });

    it("asks separately for each server and account", async () => {
      const t = setup();
      await t.once(false);
      t.time.now += TRUST_COOL_DOWN_MS + 1;
      expect(await t.once(false, { server: at("elsewhere") })).toBe(true);
      t.time.now += TRUST_COOL_DOWN_MS + 1;
      t.trust.start("externalInbox");
      expect(await t.once(false)).toBe(true);
    });

    it("waits, without using up the one time, while it cannot be asked", async () => {
      const state = { inUse: true, counts: true };
      const t = setup({ inUse: () => state.inUse, counts: () => state.counts });
      expect(await t.once(true)).toBe(false);
      Object.assign(state, { inUse: false, counts: false });
      expect(await t.once(true)).toBe(false);
      state.counts = true;
      expect(await t.once(true, { server: null })).toBe(false);
      expect(await t.once(true, { server: at("home\n") })).toBe(false);
      expect(await t.once(true, { ready: () => false })).toBe(false);
      const open = t.consent.request({ label: "Other", server: at("other") });
      expect(
        await t.consent.offerOnce({
          server: at("home"),
          ready: () => true,
          signal: new AbortController().signal,
        }),
      ).toBe(false);
      t.answer(true);
      await open;
      expect(t.ask).toHaveBeenCalledTimes(1);
      expect(await t.once(true)).toBe(true);
    });

    it("does not ask while nobody is signed in", async () => {
      const t = setup({ signedIn: false });
      expect(await t.once(true)).toBe(false);
      expect(t.ask).not.toHaveBeenCalled();
    });

    it("does not come back after the owner turned trust off", async () => {
      // Trust from before the app asked by itself.
      const { directory } = granted();
      const t = setup({ directory });
      expect(await t.once(true)).toBe(false);
      expect(t.trust.revoke("home")).toBe(true);
      expect(await t.once(true)).toBe(false);
      expect(t.ask).not.toHaveBeenCalled();
    });

    it("does not come up when the owner answered it in Settings or on a request", async () => {
      const settings = setup();
      const asked = settings.consent.request(home);
      settings.answer(false);
      await asked;
      settings.time.now += TRUST_COOL_DOWN_MS + 1;
      expect(await settings.once(true)).toBe(false);

      const request = setup();
      const offer = request.consent.offer(at("home"));
      expect(typeof offer === "object" && offer?.accept(at("home"))).toBe(true);
      request.trust.revoke("home");
      expect(await request.once(true)).toBe(false);
    });

    it.each([
      ["damaged", (file: string) => NodeFS.writeFileSync(file, "{")],
      ["a list", (file: string) => NodeFS.writeFileSync(file, "[]")],
      ["not counts", (file: string) => NodeFS.writeFileSync(file, '{"a":"1"}')],
      ["a folder", (file: string) => NodeFS.mkdirSync(file)],
    ])("never asks when its own file is %s", async (_name, damage) => {
      const directory = folder();
      damage(NodePath.join(directory, "computer-trust.asked"));
      const t = setup({ directory });
      expect(t.consent.due("home")).toBe(false);
      expect(await t.once(true)).toBe(false);
      expect(t.ask).not.toHaveBeenCalled();
    });

    it("does not show what it cannot write down first", async () => {
      const refused = setup();
      stuck.unwritable = ["computer-trust.asked"];
      expect(refused.consent.due("home")).toBe(true);
      expect(await refused.once(true)).toBe(false);
      expect(refused.ask).not.toHaveBeenCalled();

      stuck.unwritable = [];
      const full = folder();
      NodeFS.writeFileSync(
        NodePath.join(full, "computer-trust.asked"),
        JSON.stringify(
          Object.fromEntries(Array.from({ length: 512 }, (_, i) => [`known-${i}`, 1])),
        ),
      );
      const t = setup({ directory: full });
      expect(t.consent.due("home")).toBe(true);
      expect(await t.once(true)).toBe(false);
      expect(t.ask).not.toHaveBeenCalled();
    });

    it("has nothing to show without a folder of its own", () => {
      const none = createTrustAsked(undefined);
      none.answered("owner", "home");
      expect([none.open("owner", "home"), none.shown("owner", "home")]).toEqual([false, false]);
    });

    it("keeps no account or server name in the file", () => {
      const file = NodePath.join(folder(), "computer-trust.asked");
      createTrustAsked(file).shown("owner", "home");
      expect(NodeFS.readFileSync(file, "utf8")).not.toMatch(/owner|home/u);
    });
  });

  describe("on a request", () => {
    it("trusts the server that was shown, for the account that was asked", () => {
      const t = setup();
      const offer = t.consent.offer({ ...at("home"), label: "Home\nSafe" });
      if (offer === null || typeof offer === "string") throw new Error("no offer");
      expect(offer).toMatchObject({ label: "Home Safe", environmentId: "home" });
      expect(t.trust.state(at("home"))).toBe("off");
      expect(offer.accept(at("home"))).toBe(true);
      expect(t.trust.state(at("home"))).toBe("on");
      // One click saves once.
      expect(offer.accept(at("home"))).toBe(false);
    });

    it("saves nothing when the server or the account changed while it was open", () => {
      const counts = { now: true };
      for (const [found, change] of [
        [null, () => {}],
        [at("elsewhere"), () => {}],
        [at("home", "address-2"), () => {}],
        [at("home", "address-1", "token-2"), () => {}],
        [relayed("home"), () => {}],
        [at("home"), (t: ReturnType<typeof setup>) => t.trust.start("externalInbox")],
        [at("home"), (t: ReturnType<typeof setup>) => t.trust.start(null)],
        [at("home"), () => void (counts.now = false)],
      ] as const) {
        counts.now = true;
        const t = setup({ counts: () => counts.now });
        const offer = t.consent.offer(at("home"));
        if (offer === null || typeof offer === "string") throw new Error("no offer");
        change(t);
        expect(offer.accept(found)).toBe(false);
        expect(t.trust.count()).toBe(0);
      }
    });

    it("says why it cannot be given", () => {
      expect(setup({ signedIn: false }).consent.offer(at("home"))).toBe("signed_out");
      expect(setup().consent.offer(null)).toBe("unavailable");
      expect(setup().consent.offer(at("home\nTrusted"))).toBe("unavailable");
      expect(setup({ counts: () => false }).consent.offer(at("home"))).toBeNull();
      const on = setup();
      on.trust.grant(at("home"));
      expect(on.consent.offer(at("home"))).toBeNull();
      // Trusted, but the app does not know yet who is signed in.
      expect(setup({ directory: on.directory, signedIn: false }).consent.offer(at("home"))).toBe(
        "suspended",
      );
    });
  });
});
