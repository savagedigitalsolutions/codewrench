// @vitest-environment jsdom
import { EnvironmentId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  sources: vi.fn(),
  sites: vi.fn(),
  cookies: vi.fn(),
  run: vi.fn(),
}));
vi.mock("../preview/previewBridge", () => ({
  previewBridge: {
    listBrowserImportSources: mocks.sources,
    listSignInSites: mocks.sites,
    readSignInCookies: mocks.cookies,
  },
}));
vi.mock("../../state/session", () => ({ useIsEnvironmentOwner: () => true }));
vi.mock("../../state/computers", () => ({ computersEnvironment: { importSignIns: {} } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => mocks.run }));

import { BringSignInsButton } from "./BringSignIns";

let root: Root;
let container: HTMLDivElement;
const button = (name: string) =>
  [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === name)!;
const click = async (name: string) => {
  await act(async () => button(name).click());
};
const listing = {
  sites: [
    { site: "fathom.video", cookieCount: 2 },
    { site: "github.com", cookieCount: 3 },
  ],
  googleAccountCookies: 4,
  unreadable: 0,
};

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.clearAllMocks();
  Object.defineProperty(Element.prototype, "getAnimations", {
    configurable: true,
    value: () => [],
  });
  mocks.sources.mockResolvedValue([
    {
      id: "gstack",
      name: "gstack Browser",
      profiles: [
        { directory: "Default", name: "Person 1" },
        { directory: "Profile 1", name: "Person 2" },
      ],
    },
  ]);
  mocks.sites.mockResolvedValue(listing);
  mocks.cookies.mockResolvedValue({ cookies: [] });
  mocks.run.mockResolvedValue({ _tag: "Success", value: { sites: [] } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root.render(<BringSignInsButton environmentId={EnvironmentId.make("env-1")} />),
  );
  await click("Bring sign-ins from my browser");
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
it("keeps a profile read error visible and retries the same profile", async () => {
  mocks.sites.mockRejectedValueOnce(
    new Error("Importing cookies from gstack failed: keychainUnavailable."),
  );
  await click("gstack Browser: Person 1");
  expect(document.body.textContent).toContain("The system keyring could not be accessed.");
  expect(mocks.sources).toHaveBeenCalledTimes(1);
  await click("Try again");
  expect(mocks.sites).toHaveBeenLastCalledWith({
    sourceId: "gstack",
    sourceProfileDirectory: "Default",
  });
  expect(document.body.textContent).toContain("fathom.video");
  expect(document.body.textContent).not.toContain("The system keyring could not be accessed.");
});
it("selects all site cookies without opting into the Google account, and clears the selection", async () => {
  await click("gstack Browser: Person 1");
  await click("Select all sites");
  expect(button("Bring 2 to the shared browser").disabled).toBe(false);
  await click("Clear selection");
  expect(button("Bring 0 to the shared browser").disabled).toBe(true);
  await click("Select all sites");
  await click("Bring 2 to the shared browser");
  expect(mocks.cookies).toHaveBeenCalledWith({
    sourceId: "gstack",
    sourceProfileDirectory: "Default",
    sites: ["fathom.video", "github.com"],
    includeGoogleAccount: false,
  });
});
