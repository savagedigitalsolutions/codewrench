import { describe, expect, it } from "vite-plus/test";

import { fileAccess, maskFileContents } from "./fileAccess";

describe("fileAccess", () => {
  it("lets the owner edit a host file outside the thread's folder", () => {
    expect(
      fileAccess({
        relativePath: "/home/developer/notes/todo.md",
        isAttachment: false,
        isOwner: true,
        sensitiveFromServer: undefined,
      }),
    ).toEqual({ readOnly: false, sensitive: false });
  });

  it("keeps a host file read-only for a guest", () => {
    expect(
      fileAccess({
        relativePath: "/home/developer/notes/todo.md",
        isAttachment: false,
        isOwner: false,
        sensitiveFromServer: undefined,
      }).readOnly,
    ).toBe(true);
    expect(
      fileAccess({
        relativePath: "src/index.ts",
        isAttachment: false,
        isOwner: false,
        sensitiveFromServer: undefined,
      }).readOnly,
    ).toBe(false);
  });

  it("never edits an attachment", () => {
    expect(
      fileAccess({
        relativePath: "report.md",
        isAttachment: true,
        isOwner: true,
        sensitiveFromServer: undefined,
      }).readOnly,
    ).toBe(true);
  });

  it("hides a secret-looking file by name before the server answers, or on its word", () => {
    expect(
      fileAccess({
        relativePath: "/home/developer/knowledge-base/.secrets/credentials.env",
        isAttachment: false,
        isOwner: true,
        sensitiveFromServer: undefined,
      }).sensitive,
    ).toBe(true);
    expect(
      fileAccess({
        relativePath: "config/linked.txt",
        isAttachment: false,
        isOwner: true,
        sensitiveFromServer: true,
      }).sensitive,
    ).toBe(true);
  });
});

describe("maskFileContents", () => {
  it("keeps the shape and drops every value", () => {
    const masked = maskFileContents("API_KEY=sk-live-123\n\n  TOKEN = abc");
    expect(masked).toBe("•••••••••••••••••••\n\n  ••••• • •••");
    expect(masked).not.toContain("sk-live");
  });
});
