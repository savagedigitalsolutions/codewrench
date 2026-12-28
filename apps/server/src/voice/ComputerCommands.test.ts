import { describe, expect, it } from "vite-plus/test";

import { readComputerCommand, readStop } from "./ComputerCommands.ts";
import { isSaidToDirector } from "./voiceDirectorListener.ts";

/** One line per command: what it does, and to what. */
const read = (raw: string): string | null => {
  if (readStop(raw) !== null) return "stop";
  const command = readComputerCommand(raw, ["Studio Mac", "Edit-PC"]);
  if (command === null) return null;
  switch (command.action) {
    case "open_app":
    case "switch_app": {
      const what = `${command.action === "open_app" ? "open" : "switch"} ${command.app.label}`;
      return command.on === null ? what : `${what} on ${command.on}`;
    }
    case "type":
      return `type ${command.text}`;
    case "scroll":
      return `scroll ${command.to}`;
    case "close_window":
      return `close ${command.what}`;
    case "undo":
      return "undo";
  }
};

const COMMANDS: ReadonlyArray<readonly [said: string, does: string]> = [
  ["Open Notes.", "open Notes"],
  ["open notes", "open Notes"],
  ["Could you open Notes please?", "open Notes"],
  ["Can you please open Notes?", "open Notes"],
  ["Hey Director, open Notes.", "open Notes"],
  ["Open Notes, Director.", "open Notes"],
  ["Scroll down please, Director.", "scroll down"],
  ["Director, open Notes for me.", "open Notes"],
  ["Okay, open up Notes now.", "open Notes"],
  ["Please launch Spotify.", "open Spotify"],
  ["Start Chrome.", "open Google Chrome"],
  ["Open Google Chrome.", "open Google Chrome"],
  ["Open the Notes app.", "open Notes"],
  ["Open the Calendar app.", "open Calendar"],
  ["Open the Preview app, please.", "open Preview"],
  ["Go ahead and open Photoshop.", "open Adobe Photoshop"],
  ["Um, open Lightroom Classic.", "open Adobe Lightroom Classic"],
  ["Open Word.", "open Microsoft Word"],
  ["Would you open Excel?", "open Microsoft Excel"],
  ["No, not that. Open Safari.", "open Safari"],
  ["Open Chrome on my PC.", "open Google Chrome on windows"],
  ["Open Notes on the Mac.", "open Notes on mac"],
  ["Open Safari on the Studio Mac.", "open Safari on studio mac"],
  ["Open Notepad on Edit-PC.", "open Notepad on edit-pc"],
  ["Open Notes on this computer.", "open Notes"],
  ["Open 1Password.", "open 1Password"],
  ["Switch to Safari.", "switch Safari"],
  ["Go to Safari.", "switch Safari"],
  ["Go back to Safari.", "switch Safari"],
  ["Can you switch over to Finder?", "switch Finder"],
  ["Now switch to the Notes app.", "switch Notes"],
  ["Bring up Chrome.", "switch Google Chrome"],
  ["Jump to Figma, thanks.", "switch Figma"],
  ["Stop.", "stop"],
  ["Stop!", "stop"],
  ["stop", "stop"],
  ["Stop, stop, stop.", "stop"],
  ["Never mind, stop.", "stop"],
  ["Nevermind. Stop.", "stop"],
  ["No, stop.", "stop"],
  ["Wait, stop that.", "stop"],
  ["Hey Director, stop.", "stop"],
  ["Okay, stop now please.", "stop"],
  ["Stop right there.", "stop"],
  ["Stop using my computer.", "stop"],
  ["Cancel that.", "stop"],
  ["Undo that.", "undo"],
  ["Undo.", "undo"],
  ["Could you undo that, please?", "undo"],
  ["Undo the last thing.", "undo"],
  ["Type hello there.", "type hello there"],
  ["type hello there", "type hello there"],
  ["Type, hello there.", "type hello there"],
  ["Please type Hello, World!", "type Hello, World!"],
  ["Can you type good morning everyone?", "type good morning everyone"],
  ["Type how are you?", "type how are you?"],
  ["Hey Director, type see you on Friday.", "type see you on Friday"],
  ["Type hello, please.", "type hello"],
  // These words name a place, but not the place to type.
  ["Type I put it in the note she wrote.", "type I put it in the note she wrote"],
  ["Type my keys are on the screen door.", "type my keys are on the screen door"],
  ["Type meet me at the bar, then call.", "type meet me at the bar, then call"],
  ["Type hi, in the title, add a comma.", "type hi, in the title, add a comma"],
  ["Type we met at the bar with the others.", "type we met at the bar with the others"],
  ["Scroll down.", "scroll down"],
  ["Scroll down a bit more, please.", "scroll down"],
  ["Can you scroll up?", "scroll up"],
  ["Page down.", "scroll down"],
  ["Scroll to the top.", "scroll top"],
  ["Scroll all the way down.", "scroll bottom"],
  ["Scroll down to the bottom of the page.", "scroll bottom"],
  ["Close this window.", "close window"],
  ["Could you close this window?", "close window"],
  ["Close that tab, thanks.", "close tab"],
];

const NOT_COMMANDS: ReadonlyArray<string> = [
  // Partly a command.
  "Open Notes and write three ideas.",
  "Open Notes. Then write three ideas.",
  "Open Safari and go to the news.",
  "Open Notes, then close this window.",
  "Switch to Safari and scroll down.",
  "Scroll down until you see the price.",
  "Scroll down to the reviews.",
  "Close this window and open Notes.",
  "Undo that and type hello.",
  "Type hello and press enter.",
  "Type hello. Then open Safari.",
  "Type hello into the search box.",
  "Type hello in Notes.",
  "Type Lübeck in the search up there, with the dots on the u.",
  "Type hello in the search box over there.",
  "Type hello into the subject line at the top.",
  "Type hello in the note, not in the title.",
  "Type hello in here.",
  "Stop by the store on the way home.",
  "Stop the agent that is working on the invoices.",
  "Stop the music.",
  "Open Notes if it is not open yet.",
  // Questions and reports.
  "Should I open Notes?",
  "Open Notes?",
  "Did you open Notes?",
  "Why did you open Notes?",
  "How do I open Notes?",
  "What happens if I close this window?",
  "Is Safari open?",
  "I opened Notes yesterday.",
  "I was going to open Notes.",
  "She told me to open Notes.",
  "Notes is open.",
  "Opening Notes.",
  "The page would not scroll down.",
  "I had to undo that.",
  "He said stop.",
  "It would not stop.",
  // The opposite.
  "Don't open Notes.",
  "Do not close this window.",
  "Don't stop.",
  "Never open Safari again.",
  // To somebody else in the room.
  "Sam, open Notes.",
  "Sam, can you open Notes?",
  "Open Notes, Sam.",
  "Mom, stop.",
  "Stop it, Sam.",
  "Can you close the window? It's cold.",
  "Close the window.",
  "Open the window.",
  "Open the door, please.",
  // The Director's own work, and CodeWrench's own words.
  "Open the pull request.",
  "Open the thread about invoices.",
  "Open settings.",
  "Open the preview.",
  "Open preview.",
  "Open my calendar.",
  "Go to the board.",
  "Switch to Claude.",
  "Switch to dark mode.",
  "Start the review.",
  "Start with the invoices.",
  "Open the notes from yesterday.",
  "Open my notes.",
  "Bring up the numbers.",
  "Pull up pages.",
  "Cancel the meeting.",
  "Open Notes on the wedding.",
  "Open Safari on Sam's laptop.",
  // Words about typing.
  "Type.",
  "Type this.",
  "Type up the meeting notes.",
  "Type a reply to Sam.",
  "Type my password.",
  "Type something funny.",
  "Type 2 diabetes runs in the family.",
  "What type of music is this?",
  "Start typing.",
  "",
  "Notes.",
  "Yes.",
  "Yes, open it.",
];

describe("computer commands", () => {
  it.each(COMMANDS)("%s", (said, does) => {
    expect(read(said)).toBe(does);
  });

  // Text to type may hold any name, so that rule does not judge it.
  it.each(COMMANDS.filter(([, does]) => !does.startsWith("type ")))(
    "counts as said to the Director on an open call: %s",
    (said) => {
      expect(isSaidToDirector(said)).toBe(true);
    },
  );

  it.each(NOT_COMMANDS)("leaves this to the Director: %s", (said) => {
    expect(read(said)).toBeNull();
  });

  it("never types a line break, which would press Enter", () => {
    expect(readComputerCommand("Type hello\nthere")).toEqual({
      action: "type",
      text: "hello there",
    });
  });
});

describe("readStop", () => {
  it.each([
    "Stop.",
    "Stop typing",
    "Stop, Director",
    "Stop right now",
    "Stop it, Director",
    "Stop, okay?",
    "Cancel",
    "Hold on",
    "Hold on, hold on.",
    "Halt!",
    "Abort.",
    "Can you stop?",
    "Could you please stop typing",
    "Please stop",
    "I said stop!",
    "Director, I said stop it",
    "No no, stop scrolling now",
    "Okay, cancel that please",
    "Hey Director, stop what you're doing",
    "Wait.",
    "Wait, wait!",
    "Wait a second",
    "Enough!",
    "Okay, that's enough",
    "That’s enough now, please",
    "Quit it",
    "Never mind",
    "Nevermind, Director",
  ])("ends everything and says so while a command runs: %s", (said) => {
    expect(readStop(said, "busy")).toBe("only");
  });

  it.each([
    "Stop by the store tomorrow",
    "Stop the deploy",
    "Cancel the meeting with Mike",
    "Hold on, what is blocked?",
    "Please stop the portal release",
    "Can you stop texting him",
    "Oh no, make it stop",
    "I want you to stop",
    "What time does it stop?",
    "The deploy should stop",
    "That is wrong, stop",
    "Don't do that, stop!",
    "Don't stop. No, stop",
    "Never mind that, stop typing there",
  ])("stops the computer and leaves the rest to the Director while a command runs: %s", (said) => {
    expect(readStop(said, "busy")).toBe("more");
    expect(readStop(said)).toBeNull();
  });

  it.each([
    "Stopped.",
    "Stopping by later",
    "Don't stop",
    "Don’t you stop now",
    "Please do not stop",
    "Never stop",
    "I don't want you to stop",
    "Wait, what is blocked?",
    "I have had enough coffee",
    "Never mind the portal",
    "Okay",
    "Please",
    "Cancellation policy",
    "Holding on",
    "Open Notes",
    "",
  ])("is not a stop even while a command runs: %s", (said) => {
    expect(readStop(said, "busy")).toBeNull();
  });

  it.each([
    "Cancel",
    "Hold on",
    "Stop typing",
    "Can you stop?",
    "Stop, Director",
    "Wait",
    "Never mind",
  ])("keeps its older, narrower meaning when nothing runs: %s", (said) => {
    expect(readStop(said)).toBeNull();
  });
});
