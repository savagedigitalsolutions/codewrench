import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  containsCardNumber,
  paymentDataMessage,
  secretNameProblem,
  secretValueDataProblem,
  signInCardPlace,
  signInDoneMessage,
  SignInNeededMcpResult,
  signInSeenMessage,
} from "./agentAccounts.ts";
import { PreviewAutomationSecretUnavailableError } from "./previewAutomation.ts";

describe("what the agent is told about a sign-in", () => {
  it("never reports a sign-in as finished, only that Done was pressed", () => {
    for (const onComputer of [true, false]) {
      const message = signInDoneMessage("www.instagram.com", onComputer ? "computer" : "tab");
      expect(message).toContain("pressed Done");
      expect(message).toContain("check the page");
      expect(message).toContain("sign_in_needed");
      expect(message).not.toContain("finished signing in");
    }
    expect(signInDoneMessage("x.example", "computer")).toContain("your computer's browser");
    expect(signInDoneMessage("x.example", "tab")).toContain("your preview tab");
    expect(signInDoneMessage("x.example", "shared")).toContain("the shared browser");
  });

  it("does not place a computer's sign-in in a browser tab", () => {
    const paused = new PreviewAutomationSecretUnavailableError({ reason: "sign_in_in_progress" });
    expect(paused.message).not.toContain("browser tab");
    expect(paused.message).toContain("press Done");
    expect(signInCardPlace("computer")).toContain("your computer's browser in the side panel");
    expect(signInCardPlace("shared")).toContain("the shared browser in the side panel");
    expect(signInCardPlace("tab")).toContain("Open browser tab");
    // Saying only "press Done" sends the owner to a browser the agent cannot see.
    for (const browser of ["computer", "shared", "tab"] as const) {
      expect(signInCardPlace(browser)).toContain("name that browser");
    }
  });
});

const decodeSignInResult = Schema.decodeUnknownOption(SignInNeededMcpResult);

describe("which tools see a sign-in", () => {
  // The shared browser and a conversation's own computer keep separate sign-ins. An agent that
  // had the owner sign in to one and looked at the other reported it as failed (2026-11-11).
  const messages = (browser: "shared" | "computer" | "tab") => [
    signInCardPlace(browser),
    signInDoneMessage("x.example", browser),
    signInSeenMessage("x.example", browser),
  ];

  it("sends a shared-browser sign-in to the preview tools, never the computer tool", () => {
    for (const message of messages("shared")) {
      expect(message).toContain("Look with the preview_* tools");
      expect(message).toContain("the computer tool and vault_fill drive your own computer");
      expect(message).toContain("does not have this sign-in");
    }
  });

  it("sends a sign-in on the agent's own computer back to that computer", () => {
    for (const message of messages("computer")) {
      expect(message).toContain("Look on your own computer");
      expect(message).toContain("the shared browser is a separate browser");
    }
    for (const message of messages("tab")) {
      expect(message).toContain("Look with the preview_* tools on that tab");
    }
  });

  it("fits the card's answer in what sign_in_needed may return", () => {
    for (const browser of ["shared", "computer", "tab"] as const) {
      const result = decodeSignInResult({
        requestId: "signin:1",
        status: "waiting",
        host: "x.example",
        ownerSees: signInCardPlace(browser),
      });
      expect(result._tag, browser).toBe("Some");
    }
  });
});

describe("card and ID data checks", () => {
  it("finds card numbers that pass the Luhn check, bare or grouped", () => {
    for (const card of [
      "4111111111111111",
      "4111 1111 1111 1111",
      "4111-1111-1111-1111",
      "5500 0000 0000 0004",
      "3782 822463 10005",
      "6011111111111117",
      "Pay with 4111 1111 1111 1111 exp 12/29",
    ]) {
      expect(containsCardNumber(card), card).toBe(true);
    }
  });

  it("does not flag numbers that fail Luhn, are too short, or sit inside a longer token", () => {
    for (const text of [
      "4111111111111112",
      "411111111111",
      "order 12345678",
      "acct_4111111111111111",
      "4111111111111111abc",
      "1234567890123456",
    ]) {
      expect(containsCardNumber(text), text).toBe(false);
    }
  });

  it("reads a value as card data only when it has no letters", () => {
    expect(secretValueDataProblem("4111 1111 1111 1111")).toBe("card_number");
    expect(secretValueDataProblem("123")).toBe("cvv");
    expect(secretValueDataProblem(" 4321 ")).toBe("cvv");
    expect(secretValueDataProblem("078-05-1120")).toBe("government_id");
    // Tokens keep working even when they hold a long run of digits.
    expect(secretValueDataProblem("xoxb-123456789012-4111111111111111-AbCdEf")).toBeNull();
    expect(secretValueDataProblem("sk_live_51H4111111111111111")).toBeNull();
    expect(secretValueDataProblem("12345678")).toBeNull();
  });

  it("refuses names that say they hold card or ID data", () => {
    expect(secretNameProblem("CARD_CVV")).toBe("cvv");
    expect(secretNameProblem("CVC")).toBe("cvv");
    expect(secretNameProblem("CREDIT_CARD_NUMBER")).toBe("card_number");
    expect(secretNameProblem("CARD_NUMBER")).toBe("card_number");
    expect(secretNameProblem("MY_SSN")).toBe("government_id");
    expect(secretNameProblem("PASSPORT_NO")).toBe("government_id");
    expect(secretNameProblem("CARD_4111111111111111")).toBe("card_number");
    for (const name of [
      "STRIPE_API_KEY",
      "OPENROUTER_API_KEY",
      "CARD_TEMPLATE_ID",
      "DISCOVERY_TOKEN",
    ]) {
      expect(secretNameProblem(name), name).toBeNull();
    }
  });

  it("says the same plain sentence for every card refusal", () => {
    expect(paymentDataMessage("card_number")).toBe("CodeWrench doesn't store card numbers.");
    expect(paymentDataMessage("cvv")).toBe("CodeWrench doesn't store card numbers.");
    expect(paymentDataMessage("government_id")).toBe(
      "CodeWrench doesn't store government ID numbers.",
    );
  });
});
