import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { presentThreadShell } from "./models.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";

describe("imported Claude title presentation", () => {
  it.each([
    ["<command-message>go</command-message>", "/go"],
    [
      "<command-message>go</command-message> <command-name>/go</command-name> <command-args>Fix inst",
      "Fix inst",
    ],
    ["<local-command-caveat>Local CLI output", "Imported Claude session"],
    ["My named session", "My named session"],
    ["Review <command-message> parsing", "Review <command-message> parsing"],
  ])("presents %s without changing the saved title", (title, expected) => {
    const thread = {
      ...v2ThreadShell,
      id: ThreadId.make("import:claudeAgent:session"),
      historyOrigin: "v1_import" as const,
      title,
    };
    expect(presentThreadShell(EnvironmentId.make("local"), thread).title).toBe(expected);
    expect(thread.title).toBe(title);
  });

  it("leaves native sessions and renamed imported sessions untouched", () => {
    const title = "<command-message>go</command-message>";
    expect(presentThreadShell(EnvironmentId.make("local"), { ...v2ThreadShell, title }).title).toBe(
      title,
    );
    expect(
      presentThreadShell(EnvironmentId.make("local"), {
        ...v2ThreadShell,
        id: ThreadId.make("import:claudeAgent:session"),
        historyOrigin: "v1_import",
        title: "Release checklist",
      }).title,
    ).toBe("Release checklist");
  });
});
