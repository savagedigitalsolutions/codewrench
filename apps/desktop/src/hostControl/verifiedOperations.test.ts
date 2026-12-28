import { describe, expect, it } from "vite-plus/test";
import {
  MAX_BROWSER_OBSERVATIONS,
  classifyWorkflowRisk,
  createObservationStore,
  createVerifiedOperationGate,
  isConsequentialSpeech,
  parseBrowserObservation,
} from "./verifiedOperations.ts";

describe("verifiedOperations", () => {
  it("classifies read-only, local-reversible, and consequential workflow actions", () => {
    expect(classifyWorkflowRisk("research")).toBe("read_only");
    expect(classifyWorkflowRisk("compare")).toBe("read_only");
    expect(classifyWorkflowRisk("load")).toBe("read_only");
    expect(classifyWorkflowRisk("loadLast")).toBe("read_only");
    expect(classifyWorkflowRisk("reveal")).toBe("read_only");
    expect(classifyWorkflowRisk("save")).toBe("local_reversible");
    expect(classifyWorkflowRisk("review")).toBe("local_reversible");
    expect(classifyWorkflowRisk("open")).toBe("consequential");
  });

  it("flags consequential business and confidential requests while keeping safe local phrases", () => {
    for (const phrase of [
      "send the saved note to Sarah",
      "email client invoice",
      "delete note draft",
      "publish post to website",
      "export password list",
      "share secret token",
      "pay vendor invoice",
    ]) {
      expect(isConsequentialSpeech(phrase)).toBe(true);
    }
    for (const safe of [
      "save note summer",
      "load the saved note",
      "copy the saved note for review",
      "research Acme Studio",
      "compare both websites",
      "open Northwind Labs website",
    ]) {
      expect(isConsequentialSpeech(safe)).toBe(false);
    }
  });

  it("strips browser observations to allowlisted untrusted tokens and rejects unsafe inputs", () => {
    expect(
      parseBrowserObservation({
        url: "http://127.0.0.1:4123/board",
        view: "board",
        result: "visible",
      }),
    ).toEqual({
      view: "board",
      result: "visible",
      origin: "http://127.0.0.1:4123",
      trust: "untrusted",
    });

    expect(
      parseBrowserObservation({
        url: "https://example.com/",
        view: "client-research",
        result: "visible",
      }),
    ).toEqual({
      view: "client-research",
      result: "visible",
      origin: "https://example.com",
      trust: "untrusted",
    });

    for (const bad of [
      { url: "https://evil.example/board", view: "board", result: "visible" },
      { url: "http://127.0.0.1:4123/board?cmd=delete", view: "board", result: "visible" },
      { url: "http://127.0.0.1:4123/board#frag", view: "board", result: "visible" },
      { url: "http://user:pass@127.0.0.1:4123/board", view: "board", result: "visible" },
      { url: "http://127.0.0.1:4123/notes", view: "board", result: "visible" },
      {
        url: "http://127.0.0.1:4123/board",
        view: "board",
        result: "visible",
        selector: "#submit",
      },
      { url: "https://example.com/admin", view: "client-research", result: "visible" },
    ]) {
      expect(parseBrowserObservation(bad)).toBeNull();
    }
  });

  it("caps stored untrusted observations at MAX_BROWSER_OBSERVATIONS", () => {
    const store = createObservationStore();
    for (let i = 0; i < MAX_BROWSER_OBSERVATIONS; i++) {
      expect(
        store.record({
          url: "http://localhost:3000/notes",
          view: "notes",
          result: "visible",
        }),
      ).not.toBeNull();
    }
    expect(store.list()).toHaveLength(MAX_BROWSER_OBSERVATIONS);
    expect(
      store.record({
        url: "http://localhost:3000/notes",
        view: "notes",
        result: "visible",
      }),
    ).toBeNull();
  });

  it("blocks consequential actions without explicit approval and enforces retry vs uncertain-write rules", async () => {
    let active = true;
    const gate = createVerifiedOperationGate({ current: () => active });

    let called = 0;
    const blocked = await gate.run({
      operation: "open-site",
      risk: "consequential",
      verify: async () => true,
      execute: async () => {
        called++;
        return { status: "ok", value: "opened" };
      },
    });
    expect(blocked).toEqual({ ok: false, reason: "approval_required", attempts: 0 });
    expect(called).toBe(0);

    // Pre-write transient failure retries at most once when focus stays valid.
    let transientRuns = 0;
    const retried = await gate.run({
      operation: "research-studios",
      risk: "read_only",
      verify: async () => true,
      execute: async () => {
        transientRuns++;
        return transientRuns === 1
          ? { status: "pre_write_transient" }
          : { status: "ok", value: "title" };
      },
    });
    expect(retried).toEqual({ ok: true, value: "title", attempts: 2 });
    expect(transientRuns).toBe(2);

    // Consequential action runs only with explicitApproval === true.
    const approved = await gate.run({
      operation: "open-site",
      risk: "consequential",
      explicitApproval: true,
      verify: async () => true,
      execute: async () => ({ status: "ok", value: "opened" }),
    });
    expect(approved).toEqual({ ok: true, value: "opened", attempts: 1 });

    // Uncertain write immediately consumes the grant with zero automatic retries.
    let uncertainRuns = 0;
    const uncertain = await gate.run({
      operation: "save-note",
      risk: "local_reversible",
      verify: async () => true,
      execute: async () => {
        uncertainRuns++;
        return { status: "uncertain_write" };
      },
    });
    expect(uncertain).toEqual({ ok: false, reason: "uncertain_write", attempts: 1 });
    expect(uncertainRuns).toBe(1);
    expect(gate.isActive()).toBe(false);

    // Subsequent action fails closed after uncertain write consumed the ticket.
    const afterUncertain = await gate.run({
      operation: "save-note",
      risk: "local_reversible",
      verify: async () => true,
      execute: async () => ({ status: "ok", value: "should-not-run" }),
    });
    expect(afterUncertain).toEqual({ ok: false, reason: "revoked", attempts: 0 });

    active = false;
    expect(gate.audit().map((entry) => entry.outcome)).toEqual([
      "approval_required",
      "ok",
      "ok",
      "uncertain_write",
      "revoked",
    ]);
  });

  it("stops immediately when revoked mid-operation or when post-check detects stale target", async () => {
    const gate = createVerifiedOperationGate({ current: () => true });
    const midRevoke = await gate.run({
      operation: "save-note",
      risk: "local_reversible",
      verify: async () => true,
      execute: async () => {
        gate.revoke();
        return { status: "ok", value: "done" };
      },
    });
    expect(midRevoke).toEqual({ ok: false, reason: "revoked", attempts: 1 });

    const gate2 = createVerifiedOperationGate({ current: () => true });
    let checks = 0;
    const staleAfter = await gate2.run({
      operation: "save-note",
      risk: "local_reversible",
      verify: async () => ++checks === 1,
      execute: async () => ({ status: "ok", value: "done" }),
    });
    expect(staleAfter).toEqual({ ok: false, reason: "stale_target", attempts: 1 });
    expect(gate2.isActive()).toBe(false);

    const gate3 = createVerifiedOperationGate({ current: () => true });
    let verifyCalls = 0;
    const revokedDuringPostVerify = await gate3.run({
      operation: "save-note",
      risk: "local_reversible",
      verify: async () => {
        verifyCalls++;
        if (verifyCalls === 2) gate3.revoke();
        return true;
      },
      execute: async () => ({ status: "ok", value: "done" }),
    });
    expect(revokedDuringPostVerify).toEqual({ ok: false, reason: "revoked", attempts: 1 });

    const gate4 = createVerifiedOperationGate({ current: () => true });
    const revokedDuringTransient = await gate4.run({
      operation: "research-studios",
      risk: "read_only",
      verify: async () => true,
      execute: async () => {
        gate4.revoke();
        return { status: "pre_write_transient" };
      },
    });
    expect(revokedDuringTransient).toEqual({ ok: false, reason: "revoked", attempts: 1 });
  });
});
