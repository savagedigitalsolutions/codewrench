import { describe, expect, it } from "vite-plus/test";

import { createPlaceCheck } from "./handsPlaces.ts";
import { ownerFolders, savedOrigins } from "./ownPlaces.ts";

const MOUNTS = [
  "/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)",
  "/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse)",
  "//owner@nas/work on /Users/me/Documents/Work (smbfs, nodev, nosuid, mounted by me)",
].join("\n");
const FOLDER = '(\n    "public.folder",\n    "public.item"\n)';
/** `kinds` is what Spotlight says of each folder, `flags` what the disk says of each place. */
const mac = (kinds: string | null = null, flags: string | null = null) => {
  const asked: string[] = [];
  const check = createPlaceCheck({
    scope: () => ({ platform: "darwin", roots: ["/Users/me/Documents"] }),
    run: async (file, args) => {
      const paths = args.filter((arg) => arg.startsWith("/"));
      if (file === "/sbin/mount") return MOUNTS;
      if (file === "/usr/bin/stat") return flags ?? paths.map(() => "-\n").join("");
      asked.push(...paths);
      return kinds ?? paths.map(() => FOLDER).join("\0");
    },
  });
  return { asked, check };
};
const windows = (answer: unknown) =>
  createPlaceCheck({
    scope: () => ({ platform: "win32", roots: ["C:\\Users\\me\\Documents"] }),
    run: async () => JSON.stringify(answer),
  });

describe("places on a Mac", () => {
  it("allows an ordinary file and refuses one on a network drive", async () => {
    const { check } = mac();
    expect(await check("/Users/me/Documents/a.txt", "move")).toBeNull();
    expect(await check("/Users/me/Documents/Work/a.txt", "move")).toMatch(/network drive/u);
    expect(await check("/Users/me/Documents/Workshop/a.txt", "move")).toBeNull();
  });

  it("leaves the inside of a package alone, not the package itself", async () => {
    const { asked, check } = mac('(\n    "com.apple.package"\n)');
    expect(await check("/Users/me/Documents/Film.fcpbundle/clip.mov", "move")).toMatch(
      /one document/u,
    );
    expect(asked).toEqual(["/Users/me/Documents/Film.fcpbundle"]);
    expect(await check("/Users/me/Documents/Film.fcpbundle", "move")).toBeNull();
  });
});

describe("places a Mac does not tell enough about", () => {
  const file = "/Users/me/Documents/Shoot/Day/a.txt";
  it("leaves them alone when it has not looked at every folder", async () => {
    expect(await mac().check(file, "move")).toBeNull();
    for (const kinds of ["(null)", `${FOLDER}\0(null)`, FOLDER, ""]) {
      expect(await mac(kinds).check(file, "move"), kinds).toMatch(/could not be checked/u);
    }
    expect(await mac(`(null)\0(\n    "com.apple.package"\n)`).check(file, "move")).not.toBeNull();
  });

  it("goes by the hidden flag of the place and of the folders it is in", async () => {
    for (const flags of ["hidden\n-\n-\n", "-\n-\nuchg,hidden\n"]) {
      expect(await mac(null, flags).check(file, "move"), flags).toMatch(/hidden/u);
    }
    expect(await mac(null, "hidden\n").check("/Users/me/Documents/a.txt", "open")).toMatch(
      /hidden/u,
    );
    expect(await mac(null, "-\n").check(file, "move")).toMatch(/could not be checked/u);
  });
});

describe("places on Windows", () => {
  const path = "C:\\Users\\me\\Documents\\a.txt";
  it("goes by the drive and the hidden attribute", async () => {
    expect(await windows({ network: false, hidden: false, inside: [] })(path, "move")).toBeNull();
    expect(await windows({ network: true, hidden: false, inside: [] })(path, "move")).toMatch(
      /network/u,
    );
    expect(await windows({ network: false, hidden: true, inside: [] })(path, "open")).toMatch(
      /hidden/u,
    );
  });

  it("lets a folder's own litter pass and nothing else hidden inside", async () => {
    const inside = (names: string[]) => windows({ network: false, hidden: false, inside: names });
    expect(await inside(["desktop.ini"])(path, "trash")).toBeNull();
    expect(await inside(["ledger.txt"])(path, "trash")).toMatch(/hidden/u);
  });
});

it("refuses a place that could not be checked", async () => {
  for (const platform of ["darwin", "win32"] as const) {
    const check = createPlaceCheck({
      scope: () => ({ platform, roots: ["/Users/me/Documents"] }),
      run: () => Promise.reject(new Error("no such tool")),
    });
    expect(await check("/Users/me/Documents/a.txt", "move")).toMatch(/could not be checked/u);
  }
  expect(await windows({})("C:\\a.txt", "move")).not.toBeNull();
});

describe("what the app tells the rules", () => {
  it("offers the owner's folders, with iCloud Drive on a Mac only", () => {
    const getPath = (name: string) => {
      if (name === "music") throw new Error("Failed to get 'music' path");
      return `/Users/me/${name}`;
    };
    expect(ownerFolders("mac", getPath)).toEqual({
      platform: "darwin",
      roots: [
        "/Users/me/desktop",
        "/Users/me/documents",
        "/Users/me/downloads",
        "/Users/me/pictures",
        "/Users/me/videos",
        "/Users/me/home/Library/Mobile Documents/com~apple~CloudDocs",
      ],
    });
    expect(ownerFolders("windows", getPath).roots).toHaveLength(5);
  });

  it("reads only the addresses of saved servers", () => {
    const catalog = JSON.stringify({
      profiles: [
        { httpBaseUrl: "https://box.example.com:3773/base", wsBaseUrl: "wss://box.example.com" },
        { target: { host: "ssh-only" } },
        { httpBaseUrl: "file:///etc" },
        null,
      ],
      credentials: [{ token: "do-not-read" }],
    });
    expect(savedOrigins(catalog)).toEqual(["https://box.example.com:3773"]);
    expect(savedOrigins("not json")).toEqual([]);
    expect(savedOrigins("[]")).toEqual([]);
  });
});
