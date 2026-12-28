// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- Cross-platform Ed25519/X25519/AES-256-GCM signed workflow handoff with local file isolation.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  MAX_BROWSER_OBSERVATIONS,
  parseBrowserObservation,
  type BrowserObservation,
  type BrowserObservationView,
} from "./verifiedOperations.ts";

const SIGNER_FILE = "local-signer.json";
const RECEIVER_FILE = "local-receiver.json";
const RECEIVED_FILE = "received.json";
const FROZEN_FILE = "handoff-frozen.json";
const ENVELOPE_FORMAT = "director-handoff-v1";
const MAX_FILE_BYTES = 65_536;
const HANDOFF_LIFETIME_MS = 15 * 60 * 1000;

const RECIPIENT_PREFIX = "cw1-";
const RECIPIENT_PATTERN = /^cw1-[A-Za-z0-9_-]{32,128}$/;
const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

const WORKFLOW_ACTIONS: Readonly<Record<BrowserObservationView, readonly string[]>> = {
  board: ["open-board", "move-card", "archive-card"],
  notes: ["open-notes", "sort-notes", "pin-note"],
  "client-research": ["load-fixture", "compare-records", "list-gaps"],
};

export interface HandoffTask {
  readonly version: 1;
  readonly id: string;
  readonly workflow: BrowserObservationView;
  readonly steps: readonly string[];
  readonly cursor: number;
  readonly evidence: readonly BrowserObservation[];
}

export interface SignedHandoffEnvelopeBody {
  readonly format: typeof ENVELOPE_FORMAT;
  readonly recipient: string;
  readonly created: number;
  readonly senderKey: string;
  readonly ephemeralKey: string;
  readonly salt: string;
  readonly iv: string;
  readonly tag: string;
  readonly ciphertext: string;
}

export interface SignedHandoffEnvelope {
  readonly body: SignedHandoffEnvelopeBody;
  readonly signature: string;
}

export interface SealedHandoffResult {
  readonly envelope: SignedHandoffEnvelope;
  readonly checkpoint: string;
  readonly senderFingerprint: string;
}

export interface PendingHandoffReview {
  readonly mode: "review";
  readonly approved: false;
  readonly checkpoint: string;
  readonly senderFingerprint: string;
  readonly task: HandoffTask;
}

export interface ApprovedHandoff {
  readonly mode: "ready";
  readonly approved: true;
  readonly checkpoint: string;
  readonly senderFingerprint: string;
  readonly task: HandoffTask;
}

export class WorkflowHandoffError extends Error {
  readonly code: string;
  constructor(code: string, message?: string) {
    super(message ?? code);
    this.name = "WorkflowHandoffError";
    this.code = code;
  }
}

function check(condition: unknown, code: string): asserts condition {
  if (!condition) throw new WorkflowHandoffError(code);
}

function encodeCanonical(value: unknown): string {
  return JSON.stringify(value) + "\n";
}

function sha256Hex(value: string | Buffer): string {
  return NodeCrypto.createHash("sha256").update(value).digest("hex");
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (!SHA256_HEX_PATTERN.test(a) || !SHA256_HEX_PATTERN.test(b)) return false;
  return NodeCrypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

function isValidSteps(workflow: BrowserObservationView, steps: readonly string[]): boolean {
  const allowed = WORKFLOW_ACTIONS[workflow];
  if (!Array.isArray(steps) || steps.length === 0 || steps.length > allowed.length) return false;
  if (workflow === "client-research") {
    return steps.every((step, idx) => step === allowed[idx]);
  }
  return (
    new Set(steps).size === steps.length &&
    steps.every((step, idx) => (idx === 0 ? step === allowed[0] : allowed.includes(step)))
  );
}

/**
 * Validates that a handoff payload contains only non-confidential workflow steps,
 * cursor state, and allowlisted untrusted observations — never paths, credentials,
 * tokens, client PII, prior approvals, or auto-execution flags.
 */
export function validateHandoffTask(input: unknown): HandoffTask {
  check(input && typeof input === "object" && !Array.isArray(input), "invalid-task");
  const record = input as Record<string, unknown>;
  const keys = Object.keys(record);
  const expectedKeys = ["version", "id", "workflow", "steps", "cursor", "evidence"];
  check(
    keys.length === expectedKeys.length && expectedKeys.every((k) => keys.includes(k)),
    "invalid-task",
  );
  const { version, id, workflow, steps, cursor, evidence } = record;
  check(version === 1, "invalid-task");
  check(typeof id === "string" && UUID_V4_PATTERN.test(id), "invalid-task");
  check(
    workflow === "board" || workflow === "notes" || workflow === "client-research",
    "invalid-task",
  );
  check(
    Array.isArray(steps) &&
      steps.every((s) => typeof s === "string") &&
      isValidSteps(workflow, steps),
    "invalid-task",
  );
  check(
    typeof cursor === "number" && Number.isInteger(cursor) && cursor >= 0 && cursor <= steps.length,
    "invalid-task",
  );
  check(Array.isArray(evidence) && evidence.length <= MAX_BROWSER_OBSERVATIONS, "invalid-task");

  const normalizedEvidence: BrowserObservation[] = [];
  for (const item of evidence) {
    check(item && typeof item === "object" && !Array.isArray(item), "invalid-evidence");
    const obs = item as Record<string, unknown>;
    const obsKeys = Object.keys(obs);
    check(
      obsKeys.length === 4 &&
        obsKeys.includes("view") &&
        obsKeys.includes("result") &&
        obsKeys.includes("origin") &&
        obsKeys.includes("trust"),
      "invalid-evidence",
    );
    check(obs.trust === "untrusted" && typeof obs.origin === "string", "invalid-evidence");
    const urlPath =
      obs.origin === "https://example.com" || obs.origin === "https://northwind.example"
        ? "/"
        : `/${String(obs.view)}`;
    const parsed = parseBrowserObservation({
      url: `${obs.origin}${urlPath}`,
      view: obs.view,
      result: obs.result,
    });
    check(parsed !== null && parsed.origin === obs.origin, "invalid-evidence");
    normalizedEvidence.push(parsed);
  }

  return Object.freeze({
    version: 1,
    id,
    workflow,
    steps: Object.freeze([...steps]),
    cursor,
    evidence: Object.freeze(normalizedEvidence),
  });
}

export function handoffCheckpoint(task: HandoffTask): string {
  const valid = validateHandoffTask(task);
  return sha256Hex(
    encodeCanonical({
      version: valid.version,
      id: valid.id,
      workflow: valid.workflow,
      steps: valid.steps,
      cursor: valid.cursor,
      evidence: valid.evidence,
    }),
  );
}

/**
 * Requires explicit local owner review and exact SHA-256 checkpoint confirmation
 * before a received handoff may leave review mode.
 */
export function approveHandoff(
  pending: PendingHandoffReview,
  expectedCheckpoint: string,
): ApprovedHandoff | null {
  if (
    !pending ||
    pending.mode !== "review" ||
    pending.approved !== false ||
    typeof expectedCheckpoint !== "string"
  ) {
    return null;
  }
  const recomputed = handoffCheckpoint(pending.task);
  if (
    !constantTimeHexEqual(recomputed, pending.checkpoint) ||
    !constantTimeHexEqual(recomputed, expectedCheckpoint)
  ) {
    return null;
  }
  return Object.freeze({
    mode: "ready",
    approved: true,
    checkpoint: recomputed,
    senderFingerprint: pending.senderFingerprint,
    task: pending.task,
  });
}

const DARWIN_SYSTEM_SYMLINKS = new Set(["/tmp", "/var", "/etc"]);

function isDarwinSystemSymlink(dir: string, info: NodeFS.Stats): boolean {
  if (!DARWIN_SYSTEM_SYMLINKS.has(dir) || !info.isSymbolicLink() || info.uid !== 0) return false;
  try {
    return NodeFS.realpathSync(dir) === `/private${dir}`;
  } catch {
    return false;
  }
}

function validatePrivateRoot(root: string): string {
  check(
    typeof root === "string" && NodePath.isAbsolute(root) && !/^[\\/]{2}/.test(root),
    "absolute-local-root-required",
  );
  check(!root.split(/[\\/]/).includes(".."), "unsafe-root");
  const base = NodePath.resolve(root);
  check(base !== NodePath.parse(base).root, "unsafe-root");
  for (let dir = base; ; dir = NodePath.dirname(dir)) {
    const info = NodeFS.lstatSync(dir, { throwIfNoEntry: false });
    check(
      info !== undefined &&
        (info.isDirectory() || (dir !== base && isDarwinSystemSymlink(dir, info))),
      "unsafe-root",
    );
    const parent = NodePath.dirname(dir);
    if (parent === dir) break;
  }
  const canonical = NodeFS.realpathSync(base);
  check(canonical !== NodePath.parse(canonical).root, "unsafe-root");
  return canonical;
}

function makeSandbox(root: string) {
  const base = validatePrivateRoot(root);
  const pathOf = (name: string) => NodePath.join(base, name);

  const readRaw = (name: string): string | null => {
    const full = pathOf(name);
    const openFlags = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0);
    let fd: number;
    try {
      fd = NodeFS.openSync(full, openFlags);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return null;
      throw new WorkflowHandoffError("unsafe-file");
    }
    try {
      const info = NodeFS.fstatSync(fd);
      check(info.isFile() && info.nlink === 1 && info.size <= MAX_FILE_BYTES, "unsafe-file");
      return NodeFS.readFileSync(fd, "utf8");
    } finally {
      NodeFS.closeSync(fd);
    }
  };

  const writeExclusive = (name: string, content: string): void => {
    check(Buffer.byteLength(content, "utf8") <= MAX_FILE_BYTES, "too-large");
    NodeFS.writeFileSync(pathOf(name), content, { flag: "wx", mode: 0o600, flush: true });
  };

  return { readRaw, writeExclusive };
}

function envelopeAad(body: SignedHandoffEnvelopeBody): Buffer {
  return Buffer.from(
    JSON.stringify({
      format: body.format,
      recipient: body.recipient,
      created: body.created,
      senderKey: body.senderKey,
      ephemeralKey: body.ephemeralKey,
      salt: body.salt,
      iv: body.iv,
    }),
    "utf8",
  );
}

function parseEnvelope(input: unknown): SignedHandoffEnvelope {
  check(input && typeof input === "object" && !Array.isArray(input), "invalid-envelope");
  const serializedBytes = Buffer.byteLength(JSON.stringify(input), "utf8");
  check(serializedBytes <= MAX_FILE_BYTES, "invalid-envelope");
  const outer = input as Record<string, unknown>;
  const outerKeys = Object.keys(outer);
  check(
    outerKeys.length === 2 && outerKeys.includes("body") && outerKeys.includes("signature"),
    "invalid-envelope",
  );
  const { body, signature } = outer;
  check(
    body && typeof body === "object" && !Array.isArray(body) && typeof signature === "string",
    "invalid-envelope",
  );
  const b = body as Record<string, unknown>;
  const bodyKeys = [
    "format",
    "recipient",
    "created",
    "senderKey",
    "ephemeralKey",
    "salt",
    "iv",
    "tag",
    "ciphertext",
  ];
  const actualBodyKeys = Object.keys(b);
  check(
    actualBodyKeys.length === bodyKeys.length && bodyKeys.every((k) => actualBodyKeys.includes(k)),
    "invalid-envelope",
  );
  check(
    b.format === ENVELOPE_FORMAT &&
      typeof b.recipient === "string" &&
      RECIPIENT_PATTERN.test(b.recipient) &&
      typeof b.created === "number" &&
      Number.isSafeInteger(b.created) &&
      typeof b.senderKey === "string" &&
      typeof b.ephemeralKey === "string" &&
      typeof b.salt === "string" &&
      typeof b.iv === "string" &&
      typeof b.tag === "string" &&
      typeof b.ciphertext === "string",
    "invalid-envelope",
  );
  return {
    body: {
      format: ENVELOPE_FORMAT,
      recipient: b.recipient,
      created: b.created,
      senderKey: b.senderKey,
      ephemeralKey: b.ephemeralKey,
      salt: b.salt,
      iv: b.iv,
      tag: b.tag,
      ciphertext: b.ciphertext,
    },
    signature,
  };
}

export interface WorkflowHandoffStore {
  readonly senderIdentity: () => { readonly fingerprint: string };
  readonly createInvitation: () => { readonly recipient: string };
  readonly isFrozen: () => boolean;
  readonly seal: (options: {
    readonly task: HandoffTask;
    readonly recipient: string;
    readonly now?: number;
  }) => SealedHandoffResult;
  readonly unseal: (options: {
    readonly envelope: unknown;
    readonly expectedSenderFingerprint: string;
    readonly now?: number;
  }) => PendingHandoffReview;
}

/**
 * Cross-platform authenticated offline workflow handoff store using native
 * Ed25519 signatures and ephemeral X25519 + HKDF-SHA256 + AES-256-GCM encryption.
 * Private keys never leave their isolated sandbox folder.
 */
export function createWorkflowHandoffStore(root: string): WorkflowHandoffStore {
  const sandbox = makeSandbox(root);

  const loadOrCreateSigner = () => {
    const raw = sandbox.readRaw(SIGNER_FILE);
    if (raw === null) {
      const { privateKey } = NodeCrypto.generateKeyPairSync("ed25519");
      const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
      try {
        sandbox.writeExclusive(SIGNER_FILE, encodeCanonical({ pem }));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    const parsed = JSON.parse(sandbox.readRaw(SIGNER_FILE)!) as { pem?: unknown };
    check(typeof parsed.pem === "string", "invalid-signer");
    const privateKey = NodeCrypto.createPrivateKey(parsed.pem);
    check(privateKey.asymmetricKeyType === "ed25519", "invalid-signer");
    const publicDer = NodeCrypto.createPublicKey(privateKey).export({
      type: "spki",
      format: "der",
    });
    const publicKeyBase64 = publicDer.toString("base64");
    return {
      privateKey,
      publicKeyBase64,
      fingerprint: sha256Hex(publicKeyBase64),
    };
  };

  const loadOrCreateReceiver = () => {
    const raw = sandbox.readRaw(RECEIVER_FILE);
    if (raw === null) {
      const { privateKey } = NodeCrypto.generateKeyPairSync("x25519");
      const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
      try {
        sandbox.writeExclusive(RECEIVER_FILE, encodeCanonical({ pem }));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    const parsed = JSON.parse(sandbox.readRaw(RECEIVER_FILE)!) as { pem?: unknown };
    check(typeof parsed.pem === "string", "invalid-receiver");
    const privateKey = NodeCrypto.createPrivateKey(parsed.pem);
    check(privateKey.asymmetricKeyType === "x25519", "invalid-receiver");
    const publicDer = NodeCrypto.createPublicKey(privateKey).export({
      type: "spki",
      format: "der",
    });
    const recipient = RECIPIENT_PREFIX + publicDer.toString("base64url");
    check(RECIPIENT_PATTERN.test(recipient), "invalid-receiver");
    return { privateKey, recipient };
  };

  const isFrozen = () => sandbox.readRaw(FROZEN_FILE) !== null;

  return {
    senderIdentity() {
      return { fingerprint: loadOrCreateSigner().fingerprint };
    },
    createInvitation() {
      return { recipient: loadOrCreateReceiver().recipient };
    },
    isFrozen,
    seal(options) {
      check(!isFrozen(), "source-frozen");
      check(
        typeof options.recipient === "string" && RECIPIENT_PATTERN.test(options.recipient),
        "invalid-recipient",
      );
      const validTask = validateHandoffTask(options.task);
      const checkpoint = handoffCheckpoint(validTask);
      const created = options.now ?? Date.now();
      check(Number.isSafeInteger(created) && created > 0, "invalid-timestamp");

      const recipientPublicDer = Buffer.from(
        options.recipient.slice(RECIPIENT_PREFIX.length),
        "base64url",
      );
      let recipientPublicKey: NodeCrypto.KeyObject;
      try {
        recipientPublicKey = NodeCrypto.createPublicKey({
          key: recipientPublicDer,
          type: "spki",
          format: "der",
        });
      } catch {
        throw new WorkflowHandoffError("invalid-recipient");
      }
      check(recipientPublicKey.asymmetricKeyType === "x25519", "invalid-recipient");

      const signer = loadOrCreateSigner();
      const ephemeral = NodeCrypto.generateKeyPairSync("x25519");
      const ephemeralPublicBase64 = ephemeral.publicKey
        .export({ type: "spki", format: "der" })
        .toString("base64");
      const sharedSecret = NodeCrypto.diffieHellman({
        privateKey: ephemeral.privateKey,
        publicKey: recipientPublicKey,
      });
      const salt = NodeCrypto.randomBytes(32);
      const iv = NodeCrypto.randomBytes(12);
      const derivedKey = Buffer.from(
        NodeCrypto.hkdfSync(
          "sha256",
          sharedSecret,
          salt,
          Buffer.from(`${ENVELOPE_FORMAT}:${options.recipient}:${signer.publicKeyBase64}`, "utf8"),
          32,
        ),
      );

      const provisionalBody: SignedHandoffEnvelopeBody = {
        format: ENVELOPE_FORMAT,
        recipient: options.recipient,
        created,
        senderKey: signer.publicKeyBase64,
        ephemeralKey: ephemeralPublicBase64,
        salt: salt.toString("base64"),
        iv: iv.toString("base64"),
        tag: "",
        ciphertext: "",
      };

      const cipher = NodeCrypto.createCipheriv("aes-256-gcm", derivedKey, iv);
      cipher.setAAD(envelopeAad(provisionalBody));
      const encrypted = Buffer.concat([
        cipher.update(encodeCanonical(validTask), "utf8"),
        cipher.final(),
      ]);
      const tag = cipher.getAuthTag();

      const body: SignedHandoffEnvelopeBody = {
        ...provisionalBody,
        tag: tag.toString("base64"),
        ciphertext: encrypted.toString("base64"),
      };
      const signature = NodeCrypto.sign(
        null,
        Buffer.from(JSON.stringify(body), "utf8"),
        signer.privateKey,
      ).toString("base64");

      // Freeze the source before returning the packet so no duplicate seals can diverge.
      try {
        sandbox.writeExclusive(
          FROZEN_FILE,
          encodeCanonical({
            frozenAt: created,
            checkpoint,
            recipient: options.recipient,
          }),
        );
      } catch {
        throw new WorkflowHandoffError("source-frozen");
      }

      return Object.freeze({
        envelope: Object.freeze({ body: Object.freeze(body), signature }),
        checkpoint,
        senderFingerprint: signer.fingerprint,
      });
    },
    unseal(options) {
      check(sandbox.readRaw(RECEIVED_FILE) === null, "replay-rejected");
      check(
        typeof options.expectedSenderFingerprint === "string" &&
          SHA256_HEX_PATTERN.test(options.expectedSenderFingerprint),
        "invalid-sender-fingerprint",
      );
      const envelope = parseEnvelope(options.envelope);
      const { body, signature } = envelope;
      const now = options.now ?? Date.now();
      check(Number.isSafeInteger(now) && now > 0, "invalid-timestamp");
      check(body.created <= now && now - body.created < HANDOFF_LIFETIME_MS, "expired-envelope");

      const actualSenderFingerprint = sha256Hex(body.senderKey);
      check(
        constantTimeHexEqual(actualSenderFingerprint, options.expectedSenderFingerprint),
        "sender-mismatch",
      );

      const senderPublicDer = Buffer.from(body.senderKey, "base64");
      check(senderPublicDer.toString("base64") === body.senderKey, "invalid-signature");
      let senderPublicKey: NodeCrypto.KeyObject;
      try {
        senderPublicKey = NodeCrypto.createPublicKey({
          key: senderPublicDer,
          type: "spki",
          format: "der",
        });
      } catch {
        throw new WorkflowHandoffError("invalid-signature");
      }
      check(senderPublicKey.asymmetricKeyType === "ed25519", "invalid-signature");

      const sigBytes = Buffer.from(signature, "base64");
      check(
        sigBytes.toString("base64") === signature &&
          NodeCrypto.verify(
            null,
            Buffer.from(JSON.stringify(body), "utf8"),
            senderPublicKey,
            sigBytes,
          ),
        "invalid-signature",
      );

      check(sandbox.readRaw(RECEIVER_FILE) !== null, "missing-invitation");
      const receiver = loadOrCreateReceiver();
      check(body.recipient === receiver.recipient, "recipient-mismatch");

      const ephemeralPublicDer = Buffer.from(body.ephemeralKey, "base64");
      check(ephemeralPublicDer.toString("base64") === body.ephemeralKey, "decryption-failed");
      let ephemeralPublicKey: NodeCrypto.KeyObject;
      try {
        ephemeralPublicKey = NodeCrypto.createPublicKey({
          key: ephemeralPublicDer,
          type: "spki",
          format: "der",
        });
      } catch {
        throw new WorkflowHandoffError("decryption-failed");
      }
      check(ephemeralPublicKey.asymmetricKeyType === "x25519", "decryption-failed");

      const salt = Buffer.from(body.salt, "base64");
      const iv = Buffer.from(body.iv, "base64");
      const tag = Buffer.from(body.tag, "base64");
      const ciphertext = Buffer.from(body.ciphertext, "base64");
      check(salt.length === 32 && iv.length === 12 && tag.length === 16, "decryption-failed");

      let sharedSecret: Buffer;
      try {
        sharedSecret = NodeCrypto.diffieHellman({
          privateKey: receiver.privateKey,
          publicKey: ephemeralPublicKey,
        });
      } catch {
        throw new WorkflowHandoffError("decryption-failed");
      }
      const derivedKey = Buffer.from(
        NodeCrypto.hkdfSync(
          "sha256",
          sharedSecret,
          salt,
          Buffer.from(`${ENVELOPE_FORMAT}:${body.recipient}:${body.senderKey}`, "utf8"),
          32,
        ),
      );

      let decryptedJson: unknown;
      try {
        const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", derivedKey, iv);
        decipher.setAAD(envelopeAad(body));
        decipher.setAuthTag(tag);
        const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(
          "utf8",
        );
        decryptedJson = JSON.parse(plaintext);
      } catch {
        throw new WorkflowHandoffError("decryption-failed");
      }

      const task = validateHandoffTask(decryptedJson);
      const checkpoint = handoffCheckpoint(task);

      // Spend the single-use invitation only after full authentication, decryption,
      // and schema validation succeed. Failed or spoofed envelopes leave it intact.
      try {
        sandbox.writeExclusive(
          RECEIVED_FILE,
          encodeCanonical({
            receivedAt: now,
            checkpoint,
            senderFingerprint: actualSenderFingerprint,
          }),
        );
      } catch {
        throw new WorkflowHandoffError("replay-rejected");
      }

      return Object.freeze({
        mode: "review",
        approved: false,
        checkpoint,
        senderFingerprint: actualSenderFingerprint,
        task,
      });
    },
  };
}
