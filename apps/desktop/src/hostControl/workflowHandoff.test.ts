// @effect-diagnostics nodeBuiltinImport:off -- Exercises real sandboxed handoff files in temporary directories.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import {
  WorkflowHandoffError,
  approveHandoff,
  createWorkflowHandoffStore,
  handoffCheckpoint,
  type HandoffTask,
} from "./workflowHandoff.ts";

let root: string;
let senderDir: string;
let receiverDir: string;

beforeEach(async () => {
  root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "director-handoff-"));
  senderDir = NodePath.join(root, "sender");
  receiverDir = NodePath.join(root, "receiver");
  await NodeFSP.mkdir(senderDir, { mode: 0o700 });
  await NodeFSP.mkdir(receiverDir, { mode: 0o700 });
  return () => NodeFSP.rm(root, { recursive: true, force: true });
});

function sampleTask(overrides?: Partial<HandoffTask>): HandoffTask {
  return {
    version: 1,
    id: NodeCrypto.randomUUID(),
    workflow: "client-research",
    steps: ["load-fixture", "compare-records", "list-gaps"],
    cursor: 1,
    evidence: [
      {
        view: "client-research",
        result: "visible",
        origin: "https://example.com",
        trust: "untrusted",
      },
    ],
    ...overrides,
  };
}

describe("workflowHandoff", () => {
  it("authenticates, decrypts into review mode, freezes source, and requires checkpoint approval", () => {
    const sender = createWorkflowHandoffStore(senderDir);
    const receiver = createWorkflowHandoffStore(receiverDir);

    const { fingerprint } = sender.senderIdentity();
    const { recipient } = receiver.createInvitation();
    const task = sampleTask();
    const now = 1_700_000_000_000;

    const sealed = sender.seal({ task, recipient, now });
    expect(sealed.senderFingerprint).toBe(fingerprint);
    expect(sealed.checkpoint).toBe(handoffCheckpoint(task));
    expect(sender.isFrozen()).toBe(true);

    // Source cannot seal twice once frozen.
    expect(() => sender.seal({ task, recipient, now: now + 1000 })).toThrowError(
      WorkflowHandoffError,
    );

    const pending = receiver.unseal({
      envelope: sealed.envelope,
      expectedSenderFingerprint: fingerprint,
      now: now + 30_000,
    });
    expect(pending.mode).toBe("review");
    expect(pending.approved).toBe(false);
    expect(pending.checkpoint).toBe(sealed.checkpoint);
    expect(pending.task).toEqual(task);

    // Replay into the same receiver sandbox is rejected.
    expect(() =>
      receiver.unseal({
        envelope: sealed.envelope,
        expectedSenderFingerprint: fingerprint,
        now: now + 31_000,
      }),
    ).toThrow(/replay-rejected/);

    // Approval requires an exact SHA-256 checkpoint match.
    expect(approveHandoff(pending, "0".repeat(64))).toBeNull();
    const approved = approveHandoff(pending, sealed.checkpoint);
    expect(approved).toEqual({
      mode: "ready",
      approved: true,
      checkpoint: sealed.checkpoint,
      senderFingerprint: fingerprint,
      task,
    });
  });

  it("rejects spoofed sender, tampered envelope, expiry, and wrong recipient without burning invitation", () => {
    const sender = createWorkflowHandoffStore(senderDir);
    const receiver = createWorkflowHandoffStore(receiverDir);
    const { fingerprint } = sender.senderIdentity();
    const { recipient } = receiver.createInvitation();
    const task = sampleTask();
    const now = 1_700_000_000_000;
    const sealed = sender.seal({ task, recipient, now });

    // Wrong expected sender fingerprint.
    expect(() =>
      receiver.unseal({
        envelope: sealed.envelope,
        expectedSenderFingerprint: "a".repeat(64),
        now: now + 1_000,
      }),
    ).toThrow(/sender-mismatch/);

    // Tampered ciphertext breaks signature & AEAD.
    const tampered = {
      ...sealed.envelope,
      body: {
        ...sealed.envelope.body,
        ciphertext: Buffer.from("tampered").toString("base64"),
      },
    };
    expect(() =>
      receiver.unseal({
        envelope: tampered,
        expectedSenderFingerprint: fingerprint,
        now: now + 1_000,
      }),
    ).toThrow(/invalid-signature/);

    // Expired (>= 15 minutes) and future-dated envelopes fail closed.
    expect(() =>
      receiver.unseal({
        envelope: sealed.envelope,
        expectedSenderFingerprint: fingerprint,
        now: now + 15 * 60 * 1000,
      }),
    ).toThrow(/expired-envelope/);

    expect(() =>
      receiver.unseal({
        envelope: sealed.envelope,
        expectedSenderFingerprint: fingerprint,
        now: now - 1,
      }),
    ).toThrow(/expired-envelope/);

    // Failed attempts did NOT spend the receiver's invitation: the genuine packet still unseals.
    const accepted = receiver.unseal({
      envelope: sealed.envelope,
      expectedSenderFingerprint: fingerprint,
      now: now + 60_000,
    });
    expect(accepted.checkpoint).toBe(sealed.checkpoint);
  });

  it("rejects confidential extra fields, symlinked roots, and relative paths", async () => {
    const sender = createWorkflowHandoffStore(senderDir);
    const receiver = createWorkflowHandoffStore(receiverDir);
    const { recipient } = receiver.createInvitation();

    const unsafePayload = {
      ...sampleTask(),
      desktopGrant: true,
      devicePath: "/Users/developer/secret.txt",
    } as unknown as HandoffTask;

    expect(() => sender.seal({ task: unsafePayload, recipient, now: 1_700_000_000_000 })).toThrow(
      /invalid-task/,
    );
    expect(sender.isFrozen()).toBe(false);

    expect(() => createWorkflowHandoffStore("relative/path")).toThrow(
      /absolute-local-root-required/,
    );
    expect(() => createWorkflowHandoffStore("//server/share/handoff")).toThrow(
      /absolute-local-root-required/,
    );

    const symlinkDir = NodePath.join(root, "link-dir");
    await NodeFSP.symlink(senderDir, symlinkDir);
    expect(() => createWorkflowHandoffStore(symlinkDir)).toThrow(/unsafe-root/);

    const nestedUnderSymlink = NodePath.join(symlinkDir, "nested");
    await NodeFSP.mkdir(NodePath.join(senderDir, "nested"), { mode: 0o700 });
    expect(() => createWorkflowHandoffStore(nestedUnderSymlink)).toThrow(/unsafe-root/);
  });

  it("rejects symlinked sandbox files and malformed DER keys with typed WorkflowHandoffError", async () => {
    const sender = createWorkflowHandoffStore(senderDir);
    const badRecipient =
      "cw1-" + Buffer.from("not-a-valid-spki-der-key-at-all").toString("base64url");
    expect(() =>
      sender.seal({ task: sampleTask(), recipient: badRecipient, now: 1_700_000_000_000 }),
    ).toThrowError(WorkflowHandoffError);
    expect(() =>
      sender.seal({ task: sampleTask(), recipient: badRecipient, now: 1_700_000_000_000 }),
    ).toThrow(/invalid-recipient/);

    const targetFile = NodePath.join(root, "outside.json");
    await NodeFSP.writeFile(targetFile, '{"pem":"fake"}\n', { mode: 0o600 });
    const symlinkedSandbox = NodePath.join(root, "symlink-file-sandbox");
    await NodeFSP.mkdir(symlinkedSandbox, { mode: 0o700 });
    await NodeFSP.symlink(targetFile, NodePath.join(symlinkedSandbox, "local-signer.json"));
    const poisoned = createWorkflowHandoffStore(symlinkedSandbox);
    expect(() => poisoned.senderIdentity()).toThrowError(WorkflowHandoffError);
    expect(() => poisoned.senderIdentity()).toThrow(/unsafe-file/);
  });
});
