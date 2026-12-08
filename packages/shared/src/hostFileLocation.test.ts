import { describe, expect, it } from "vite-plus/test";

import { foreignHostForPath } from "./hostFileLocation.ts";

describe("foreignHostForPath", () => {
  it("places /Users and /Volumes paths on a Mac when the host is not one", () => {
    expect(foreignHostForPath("/Users/owner/notes.md", "linux")).toBe("mac");
    expect(foreignHostForPath("/Volumes/Drive/clip.mov", "win32")).toBe("mac");
    expect(foreignHostForPath("/Users/owner/notes.md", "darwin")).toBeNull();
  });

  it("places drive-letter paths on a Windows PC when the host is not one", () => {
    expect(foreignHostForPath("C:\\Users\\owner\\notes.md", "linux")).toBe("windows");
    expect(foreignHostForPath("C:\\Users\\owner\\notes.md", "win32")).toBeNull();
  });

  it("leaves host-shaped paths alone", () => {
    expect(foreignHostForPath("/home/developer/notes.md", "linux")).toBeNull();
    expect(foreignHostForPath("/tmp/report.md", "darwin")).toBeNull();
    expect(foreignHostForPath("notes.md", "linux")).toBeNull();
  });
});
