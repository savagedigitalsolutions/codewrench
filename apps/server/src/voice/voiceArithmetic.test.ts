import { describe, expect, it } from "vite-plus/test";

import { answerSum } from "./voiceArithmetic.ts";

describe("sums said on a call", () => {
  it.each([
    ["What's 18 percent of 4200?", "That's 756."],
    ["Director, what is 18% of $4,200?", "That's 756 dollars."],
    ["what's twenty percent off 250 dollars", "That's 200 dollars."],
    ["How much is two hundred and fifty plus forty-two?", "That's 292."],
    ["Can you tell me what's 3 thousand minus 1,250", "That's 1,750."],
    ["What is 12 times 12?", "That's 144."],
    ["100 divided by 3", "That's about 33.33."],
    ["What's 5 minus 8?", "That's minus 3."],
    ["What's 5 divided by zero?", "Nothing can be divided by zero."],
    ["What's 0.1 plus 0.2?", "That's 0.3."],
    ["What's one thousand two hundred plus 5?", "That's 1,205."],
    ["What's two million three thousand plus one?", "That's 2,003,001."],
    ["What's 9 - 5?", "That's 4."],
    ["2 x 4 equals", "That's 8."],
    ["9 minus 5", "That's 4."],
  ])("answers %s", (asked, answer) => {
    expect(answerSum(asked)).toBe(answer);
  });

  it.each([
    "What percent of leads converted?",
    "What's 18 percent of last month's bookings?",
    "What's 18 percent of 4200 and what's on my calendar?",
    "What's 10 percent off the album price?",
    "What about 5 plus something?",
    "What's two three plus four?",
    "What's on December 24-25?",
    "Call 555-1234",
    "What's 555-1234?",
    "24/7",
    "555 - 1234",
    "2 x 4",
    "9 - 5",
    "12 / 25",
    "2025 - 2026",
    "What's five thousand three thousand plus one?",
    "What's three thousand two million plus one?",
    "What's 12/25?",
    "How many bookings do we have?",
    "What's 4200?",
    "What's 9,007,199,254,740,993 minus 9,007,199,254,740,992?",
    "Confirm",
  ])("leaves %s alone", (asked) => {
    expect(answerSum(asked)).toBeNull();
  });
});
