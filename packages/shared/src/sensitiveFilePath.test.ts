import { describe, expect, it } from "vite-plus/test";

import { isSensitiveFilePath } from "./sensitiveFilePath.ts";

describe("isSensitiveFilePath", () => {
  it.each([
    "/home/developer/knowledge-base/.secrets/credentials.env",
    "/Users/owner/knowledge-base/.secrets/notes.txt",
    ".env",
    "apps/web/.env.local",
    "deploy/production.env",
    "C:\\Users\\owner\\.aws\\credentials",
    "google-credentials.json",
    "/home/developer/.ssh/id_ed25519",
    "/home/developer/.ssh/id_ed25519.pub",
    "certs/server.pem",
    "certs/server.KEY",
    "/home/developer/.netrc",
  ])("hides %s", (filePath) => {
    expect(isSensitiveFilePath(filePath)).toBe(true);
  });

  it.each([
    "README.md",
    "src/environment.ts",
    "docs/envelope.txt",
    "src/identity.ts",
    "/home/developer/notes/keyboard.md",
    "",
  ])("shows %s", (filePath) => {
    expect(isSensitiveFilePath(filePath)).toBe(false);
  });
});
