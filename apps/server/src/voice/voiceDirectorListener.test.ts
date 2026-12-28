import { describe, expect, it } from "vite-plus/test";

import {
  acceptsOffer,
  asOrder,
  classifyDirectorTurn,
  goesOnFrom,
  isFollowUpQuestion,
  isSaidToDirector,
  joinHalves,
  leansOnReply,
  mayBeForDirector,
  offerIn,
  sayBack,
  soundsUnfinished,
  splitRefusal,
} from "./voiceDirectorListener.ts";

describe("a question without the name", () => {
  it.each([
    "Hey, how are things looking?",
    "What's going on today?",
    "Is the calendar sync finished?",
    "Which layouts are ready for the weekly report?",
    "And why did that one fail?",
    "I was wondering about the gallery export and what it still needs.",
  ])("may be answered without the name: %s", (said) => {
    expect(isFollowUpQuestion(said)).toBe(true);
  });

  it.each([
    "Mom, is dinner ready?",
    "Sam, can you grab the door?",
    "Is dinner ready, Mom?",
    "What did he say, I'm on the phone with the bank?",
    "Yes",
    "Go ahead",
    "Delete the old contacts",
    "I think we should leave at six",
    "I was wondering where to park, Sam",
  ])("is not taken for one: %s", (said) => {
    expect(isFollowUpQuestion(said)).toBe(false);
  });
});

describe("taking back", () => {
  it.each([
    ["No, cancel that.", ""],
    ["No, don't do that.", ""],
    ["Director, no, not that one.", ""],
    ["No, no, stop it.", ""],
    ["Never mind that", null],
    ["No, not that. Is anything blocked?", "Is anything blocked?"],
    ["No. What else is there?", "What else is there?"],
    ["No not that, is anything blocked", "is anything blocked"],
    ["No, cancel that, I'm late for dinner", null],
    ["Not that is anything blocked", null],
    ["No, forget that", null],
    ["No, Sam is coming at six", null],
    ["No, cancel the booking page", null],
    ["Don't approve that one", null],
    ["What did they say, no?", null],
  ])("%s", (said, rest) => {
    expect(splitRefusal(said)?.rest ?? null).toBe(rest);
  });
});

describe("two halves of a sentence", () => {
  it.each([
    [
      "Director, what is the status of",
      "the booking page?",
      "Director, what is the status of the booking page?",
    ],
    ["What did we finish.", "Last week?", "What did we finish Last week?"],
    ["Director, cancel", "the booking page item", "Director, cancel the booking page item"],
    ["Director, don't", "pause everything", "Director, don't pause everything"],
  ])("%s | %s", (first, second, joined) => {
    expect(joinHalves(first, second)).toBe(joined);
  });

  it.each([
    ["Director, yes", "confirm"],
    ["Director, go", "ahead"],
    ["Director", "do it"],
    ["What about the", "yes"],
    ["What about the", "no, cancel that"],
    ["Director, confirm", "the booking page"],
    ["No, cancel that.", "Is anything blocked?"],
    ["Is anything", "Director, pause everything"],
    ["I'll be home at six.", "Is anything blocked?"],
  ])("stay apart: %s | %s", (first, second) => {
    expect(joinHalves(first, second)).toBeNull();
  });
});

describe("whether more belongs to what was said", () => {
  it.each([
    "What is the",
    "Which one of the two",
    "Would a day off",
    "Director, how does.",
    "And…",
  ])("hears that there is more to come: %s", (said) => expect(soundsUnfinished(said)).toBe(true));
  it.each(["We should paint the kitchen.", "Can you pass me the salt?", "Dinner is at six."])(
    "hears finished talk: %s",
    (said) => expect(soundsUnfinished(said)).toBe(false),
  );

  const deadline = "Director, remember that the deadline for the album";
  it.each(["is Friday at noon.", "in dark green with gold letters", "will open at nine"])(
    "takes %j as the rest of a sentence to keep",
    (rest) => expect(goesOnFrom(deadline, rest)).toBe(true),
  );
  it.each([
    "Is anything blocked?",
    "What needs me",
    "I think it looks lovely.",
    "Director, confirm",
    "Sam, can you grab the door?",
    "Pause the board.",
    "and the prints.",
    "The weather tomorrow will be sunny.",
    "Dinner's ready.",
    "Will, grab the door.",
    "Is it raining",
    "Have a look at this.",
    "By the way, the car is back.",
    "Is on Friday free?",
  ])("takes %j as something new", (rest) => expect(goesOnFrom(deadline, rest)).toBe(false));
  it("takes any words that are no question after a half that stops short", () => {
    const half = "Director, remember that the party is for";
    expect(goesOnFrom(half, "Sam and the twins.")).toBe(true);
    expect(goesOnFrom(half, "Mom, is dinner ready?")).toBe(false);
  });

  it("knows a question that means nothing without the reply before it", () => {
    for (const said of ["Why is that?", "Is it done?", "What about it?"])
      expect(leansOnReply(said), said).toBe(true);
    for (const said of ["Is anything blocked today?", "What was wrong with the address book?"])
      expect(leansOnReply(said), said).toBe(false);
  });
});

describe("talk on an open call", () => {
  it.each([
    "Yeah, let's do that",
    "Yes",
    "Okay.",
    "I'm good, how are you?",
    "We should fix the website.",
    "Let's start with the first one.",
    "Hey, it's Sam.",
    "Hello, are you there?",
    "I need you to check my email.",
    "Skip it.",
    "Okay, pause it.",
    "Good morning.",
    "It's for the shoot in Orlando, Florida.",
    "Sounds good, thanks.",
  ])("is said to the Director: %s", (said) => {
    expect(isSaidToDirector(said)).toBe(true);
  });

  it.each([
    "",
    "Sam, can you grab the door?",
    "Hey Sam, come here a second.",
    "What did you want for dinner, Sam?",
    "Is Sam there? I'm on the phone with the bank",
  ])("is left to whoever it names: %s", (said) => {
    expect(isSaidToDirector(said)).toBe(false);
  });

  it("knows a yes to an offer from a yes that goes on", () => {
    for (const yes of [
      "Yes",
      "Yes please",
      "Yeah, go ahead.",
      "Sure, tell me",
      "Director, yes",
      "Great, do it",
    ])
      expect(acceptsOffer(yes), yes).toBe(true);
    for (const vague of [
      "Great.",
      "Right",
      "Cool",
      "Perfect!",
      "Correct",
      "Please",
      "Okay?",
      "That's right",
    ])
      expect(acceptsOffer(vague), vague).toBe(false);
    for (const other of ["Yes, but not today", "Thanks", "No", "Okay, pause it", "Is it?"])
      expect(acceptsOffer(other), other).toBe(false);
  });

  it("turns words into an order only when something is left of them", () => {
    expect(asOrder("Yeah, check my email")).toBe("Director, check my email");
    expect(asOrder("Director, check my email")).toBe("Director, check my email");
    for (const empty of ["Yes", "Okay, sure.", "Yeah, go ahead"]) expect(asOrder(empty)).toBeNull();
  });

  it.each([
    ["Can you message Sam about the launch?", "Do you want me to message Sam about the launch?"],
    ["I need you to check my email.", "Do you want me to check your email?"],
    ["We should fix the website.", 'Do you want me to act on "We should fix the website"?'],
    ["Why is the site slow?", 'Do you want me to look into "Why is the site slow"?'],
    ["Check it. Then tell Sam.", 'Do you want me to act on "Check it, Then tell Sam"?'],
  ])("says %j back as one question", (said, ask) => {
    expect(sayBack(asOrder(said)!)).toBe(ask);
  });

  it("does not offer more than can be said back", () => {
    expect(sayBack(`Director, ${"check it and ".repeat(20)}`)).toBeNull();
  });

  it.each([
    "Director. Don't send that.",
    "Director. Just stop.",
    "Director, Never delete that",
    "Director. Drop that. Please cancel",
    "Director. Excellent, can you open it",
    "Director. Gotcha, send it",
  ])("never drops a command that has the name on it: %s", (said) => {
    expect(
      classifyDirectorTurn(said, {
        dictation: null,
        offeredOpen: false,
        triaging: false,
        natural: true,
      }).kind,
    ).not.toBe("ignore");
  });

  it.each([
    "Just stop",
    "Don't send that",
    "Umm, can you check my email",
    "Seriously, can you check it",
    "Quick, pause everything",
    "Anyways, can you check it",
    "Who's on that, Codex?",
    "Which one, Stripe?",
  ])("does not take the first or last word for a name: %s", (said) => {
    expect(isSaidToDirector(said)).toBe(true);
  });

  it("finds the one thing the Director just offered", () => {
    expect(offerIn("Two are running. Want me to check your site?")).toEqual({
      ask: "Want me to check your site?",
      order: "Director, check my site",
    });
    for (const none of [
      "Two are running.",
      "What would you like me to do?",
      "Should I pause it or leave it?",
      "Do you want me to check it? It is quick.",
    ])
      expect(offerIn(none), none).toBeNull();
  });
});

describe("whether to ask who a line was for", () => {
  it.each([
    "Can you give that to someone else?",
    "Who was I on the phone with yesterday?",
    "Draft an email to the bride, Jessica.",
    "Pause everything, I'm giving it to someone else",
    "Can someone else take over that task?",
    "Is the agent still talking to the florist?",
  ])("asks about: %s", (said) => {
    expect(mayBeForDirector(said)).toBe(true);
  });

  it.each([
    "Is mum still on the phone with grandma?",
    "Can someone else pick up the kids?",
    "Send it to someone else",
    "Was Dave talking to you about the car?",
    "Has your brother been speaking to the landlord?",
    "Are the kids in the other room?",
    "Could someone else walk the dog tonight?",
    "Did someone else eat my lunch?",
    "Isn't he on another call right now?",
    "Show it to someone else first",
  ])("leaves alone: %s", (said) => {
    expect(mayBeForDirector(said)).toBe(false);
  });

  it("takes a connected app's name for an app, and any other name for a person", () => {
    const apps = ["Postbox", "Acme Books"];
    const order = "Show me the last invoice, Postbox.";
    for (const said of ["Postbox, can you hear me?", order]) {
      expect(isSaidToDirector(said)).toBe(false);
      expect(isSaidToDirector(said, apps)).toBe(true);
    }
    const kind = (known: ReadonlyArray<string>) =>
      classifyDirectorTurn(order, {
        dictation: null,
        offeredOpen: false,
        triaging: false,
        natural: true,
        apps: known,
      }).kind;
    expect(kind(apps)).toBe("request");
    expect(kind([])).toBe("ignore");
    expect(isSaidToDirector("Robin, can you hear me?", apps)).toBe(false);
    // A name that ends the question is known the same way.
    expect(isSaidToDirector("What's new, Postbox?")).toBe(false);
    expect(isSaidToDirector("What's new, Postbox?", apps)).toBe(true);
    expect(isSaidToDirector("Hi Acme Books, can you hear me?", apps)).toBe(true);
    expect(isSaidToDirector("Hi Acme, can you hear me?", apps)).toBe(false);
    expect(isSaidToDirector("Hi Ann, how many sign-ups this month?", ["Ann"])).toBe(true);
    expect(isSaidToDirector("Hi Ann I need my numbers", ["Ann"])).toBe(true);
    for (const name of [
      "Ann-Marie",
      "Ann-Marie's",
      "Anna",
      "Ann Marie",
      "Ann Smith",
      "Ann O'Connor",
      "Ann van Buren",
      "Ann B. Smith",
      "Ann d'Angelo",
      "Ann and Bob",
      "Ann‑Marie",
    ])
      expect(isSaidToDirector(`Hi ${name}, how many sign-ups this month?`, ["Ann"])).toBe(false);
  });

  it("knows the owner by the name they gave, and nobody by a name of its own", () => {
    const kind = (said: string, owner?: string) =>
      classifyDirectorTurn(said, {
        dictation: null,
        offeredOpen: false,
        triaging: false,
        natural: true,
        ...(owner ? { owner } : {}),
      }).kind;
    expect(kind("What needs Sam?", "Sam")).toBe(kind("What needs me?"));
    expect(kind("What needs Sam?")).not.toBe(kind("What needs me?"));
    expect(kind("What needs Sam?", "Robin")).toBe(kind("What needs Sam?"));
    // It is only ever a question about the list.
    expect(kind("Sam, confirm", "Sam")).not.toBe("confirmation");
  });
});
