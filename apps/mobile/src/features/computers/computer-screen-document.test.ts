import { describe, expect, it } from "vite-plus/test";

import {
  computerScreenCall,
  computerScreenDocument,
  computerScreenMessage,
  typingChange,
} from "./computer-screen-document";

describe("computer screen page", () => {
  it("cannot be broken out of by its own script or by an address", () => {
    expect(computerScreenDocument('"</script><b>"').match(/<\/script/g)).toHaveLength(1);
    expect(computerScreenCall("connect", { url: "wss://x/</script>" })).not.toContain("</script");
    expect(computerScreenCall("zoom")).toBe("window.T3ComputerScreen?.zoom(); true;");
  });

  it("accepts only its own messages", () => {
    expect(computerScreenMessage('{"type":"ready"}')).toEqual({ type: "ready" });
    expect(computerScreenMessage('{"type":"zoom","zoomed":true}')).toEqual({
      type: "zoom",
      zoomed: true,
    });
    expect(computerScreenMessage('{"type":"status","status":"connected"}')).toEqual({
      type: "status",
      status: "connected",
    });
    expect(computerScreenMessage('{"type":"status","status":"disconnected","code":4409}')).toEqual({
      type: "status",
      status: "disconnected",
      code: 4409,
    });
    for (const other of ["", "null", "3", '{"type":"zoom"}', '{"type":"status","status":"x"}']) {
      expect(computerScreenMessage(other)).toBeNull();
    }
  });
});

describe("typing", () => {
  it("sends only what changed", () => {
    expect(typingChange("", "hel")).toEqual({ erase: 0, text: "hel" });
    expect(typingChange("hel", "hello")).toEqual({ erase: 0, text: "lo" });
    expect(typingChange("hello", "hell")).toEqual({ erase: 1, text: "" });
    expect(typingChange("teh cat", "the cat")).toEqual({ erase: 6, text: "he cat" });
  });

  it("leaves emoji out and types plain punctuation", () => {
    for (const emoji of ["👋", "👨‍👩‍👧", "❤️", "🇺🇸", "1️⃣"]) {
      const plain = emoji.replace(/[^1❤]/gu, "");
      expect(typingChange("hi ", `hi ${emoji}`)).toEqual({ erase: 0, text: plain });
      expect(typingChange(`hi ${emoji}`, "hi ")).toEqual({ erase: plain.length, text: "" });
    }
    expect(typingChange("", "it’s “on” — now…")).toEqual({ erase: 0, text: `it's "on" -- now...` });
    expect(typingChange("it's", "it’s")).toEqual({ erase: 0, text: "" });
  });
});
