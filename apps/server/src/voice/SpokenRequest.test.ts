import { describe, expect, it } from "@effect/vitest";

import {
  afterOpening,
  bodyOf,
  readAppName,
  readOpening,
  readUsualCommand,
} from "./SpokenRequest.ts";

const usual = (said: string) => {
  const body = bodyOf(said);
  return body === null ? null : readUsualCommand(body);
};

describe("readUsualCommand", () => {
  it.each([
    ["Quit.", "quit"],
    ["Could you quit this app, please?", "quit"],
    ["close this", "close"],
    ["Close this tab", "close_tab"],
    ["Open a new tab.", "new_tab"],
    ["new window please", "new_window"],
    ["Reopen the tab I just closed", "reopen_tab"],
    ["Print this page", "print"],
    ["find on this page", "find"],
    ["save my changes", "save"],
    ["undo that", "undo"],
    ["Redo.", "redo"],
    ["copy that", "copy"],
    ["paste it here", "paste"],
    ["select all", "select_all"],
    ["reload the page", "reload"],
    ["go back a page", "back"],
    ["go forward", "forward"],
    ["zoom in a bit", "zoom_in"],
    ["zoom out", "zoom_out"],
    ["reset the zoom", "zoom_reset"],
    ["go full screen", "full_screen"],
    ["minimize this window", "minimise"],
  ])("reads %j as %s", (said, command) => {
    expect(usual(said)?.command).toBe(command);
  });

  it.each([
    "save this as a pdf",
    "print two copies",
    "copy the address",
    "find the invoice",
    "go back to version six",
    "zoom in on the map",
    "select all the unpaid ones",
    "undo the last three changes",
    "close the deal",
    "quit it",
    "don't print this",
    "save this and close the window",
  ])("leaves %j to the model", (said) => {
    expect(usual(said)).toBeNull();
  });

  it("says when the words point at something", () => {
    expect(usual("copy that")?.points).toBe(true);
    expect(usual("copy")?.points).toBe(false);
  });
});

describe("readOpening", () => {
  it("reads what to open, and whether it was called an app", () => {
    const opening = readOpening(bodyOf("Please open the Notes app") ?? "");
    expect(opening?.verb).toBe("open");
    expect(readAppName(opening?.what ?? "")).toEqual({
      name: "notes",
      isCalledApp: true,
      article: true,
    });
  });

  it("reads no opening in another request", () => {
    expect(readOpening(bodyOf("press the open button") ?? "")).toBeNull();
  });
});

describe("afterOpening", () => {
  it.each([
    ["Can you get the calculator up", "the calculator up"],
    ["let's jump into final cut", "final cut"],
    ["ok i need the drawing app", "the drawing app"],
    ["take me back to the calendar", "the calendar"],
  ])("reads what comes after the cue in %s", (said, rest) => {
    expect(afterOpening(said)).toBe(rest);
  });

  it.each([["type open calendar"], ["search for open positions"], ["make this bold"], ["open"]])(
    "looks for no program in %s",
    (said) => {
      expect(afterOpening(said)).toBeNull();
    },
  );
});
