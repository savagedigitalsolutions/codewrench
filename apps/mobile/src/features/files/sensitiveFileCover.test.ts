import { describe, expect, it } from "vite-plus/test";

import { isSensitiveFileCovered } from "./filePath";

describe("isSensitiveFileCovered", () => {
  const secret = "/home/developer/knowledge-base/.secrets/credentials.env";

  it("covers a secret-looking file until it is shown", () => {
    expect(
      isSensitiveFileCovered({
        relativePath: secret,
        sensitiveFromServer: undefined,
        shownPath: null,
      }),
    ).toBe(true);
    expect(
      isSensitiveFileCovered({
        relativePath: secret,
        sensitiveFromServer: true,
        shownPath: secret,
      }),
    ).toBe(false);
  });

  it("covers a file the server marks sensitive whatever its name", () => {
    expect(
      isSensitiveFileCovered({
        relativePath: "notes/link.txt",
        sensitiveFromServer: true,
        shownPath: null,
      }),
    ).toBe(true);
  });

  it("leaves ordinary files alone, and covers the next secret file after another was shown", () => {
    expect(
      isSensitiveFileCovered({
        relativePath: "README.md",
        sensitiveFromServer: undefined,
        shownPath: null,
      }),
    ).toBe(false);
    expect(
      isSensitiveFileCovered({
        relativePath: ".env",
        sensitiveFromServer: undefined,
        shownPath: secret,
      }),
    ).toBe(true);
  });
});
