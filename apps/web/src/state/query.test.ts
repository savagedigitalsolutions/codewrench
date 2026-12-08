import * as Cause from "effect/Cause";
import { describe, expect, it } from "vite-plus/test";

import { formatEnvironmentQueryError } from "./query";

describe("formatEnvironmentQueryError", () => {
  it("tells you to update an older server that does not know the request", () => {
    expect(formatEnvironmentQueryError(Cause.die("Unknown request tag: agentTasks.live"))).toBe(
      "This needs a newer server. Update the CodeWrench server to use this.",
    );
  });

  it("keeps an error's own message, and a generic line for anything else", () => {
    expect(formatEnvironmentQueryError(Cause.fail(new Error("No such thread")))).toBe(
      "No such thread",
    );
    expect(formatEnvironmentQueryError(Cause.die(42))).toBe("The environment request failed.");
  });
});
