import { describe, expect, it } from "vite-plus/test";

import {
  clientQuestionLabel,
  clientQuestionSubject,
  clientQuestionTitle,
  spokenClientQuestion,
} from "./clientQuestions.ts";

describe("clientQuestions", () => {
  it("names the source as the source names itself", () => {
    const title = clientQuestionTitle({ sourceLabel: "Robin", clientName: "Lee Wedding" });
    expect(title).toBe("Robin: Lee Wedding");
    expect(spokenClientQuestion(title)).toBe("Robin’s question about Lee Wedding");
    expect(clientQuestionSubject(title)).toBe("Lee Wedding");
    expect(clientQuestionTitle({ sourceLabel: "Robin", clientName: null })).toBe(
      "Robin client question",
    );
  });

  it("ignores spaces around the client's name", () => {
    expect(clientQuestionTitle({ sourceLabel: "Robin", clientName: " Lee Wedding " })).toBe(
      "Robin: Lee Wedding",
    );
    expect(clientQuestionTitle({ sourceLabel: "Robin", clientName: "  " })).toBe(
      "Robin client question",
    );
  });

  it("has neutral words for a source that gives no name", () => {
    const title = clientQuestionTitle({ clientName: "Lee: Wedding" });
    expect(title).toBe("Client Questions: Lee: Wedding");
    expect(spokenClientQuestion(title)).toBe("Client question about Lee: Wedding");
    expect(clientQuestionSubject(title)).toBe("Lee: Wedding");
    expect(spokenClientQuestion(clientQuestionTitle({ clientName: null }))).toBe("Client question");
  });

  it("does not use a name that could break a title or a sentence", () => {
    for (const label of ["", "  ", "Desk: urgent", "x".repeat(41), "Robin.\u0000", "<b>Robin</b>"])
      expect(clientQuestionLabel(label)).toBe("Client Questions");
    expect(clientQuestionLabel("  Front \n Desk ")).toBe("Front Desk");
  });
});
