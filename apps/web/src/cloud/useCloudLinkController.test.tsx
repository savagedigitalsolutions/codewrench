// @vitest-environment jsdom
import { act, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  account: {
    isSignedIn: true,
    identity: { userId: "alice" } as { userId: string } | null,
    getToken: vi.fn(),
  },
  state: {
    linked: false,
    cloudUserId: null as string | null,
    managedTunnelActive: false,
    publishAgentActivity: false,
  },
  read: vi.fn(),
  link: vi.fn(),
  unlink: vi.fn(),
  preferences: vi.fn(),
  discover: vi.fn(),
  refresh: vi.fn(),
  toast: vi.fn(),
}));
vi.mock("./accountSessionContext", () => ({ useAccountSession: () => mocks.account }));
vi.mock("./primaryCloudLinkState", () => ({
  usePrimaryCloudLinkState: () => ({
    data: mocks.state,
    refresh: mocks.refresh,
    target: {
      environmentId: "env-one",
      label: "Desktop",
      httpBaseUrl: "http://localhost:9000",
      wsBaseUrl: "ws://localhost:9000",
    },
  }),
}));
vi.mock("./linkEnvironmentAtoms", () => ({
  readCloudLinkState: "read",
  linkPrimaryEnvironment: "link",
  unlinkPrimaryEnvironment: "unlink",
  updatePrimaryEnvironmentPreferences: "preferences",
}));
vi.mock("../state/relay", () => ({ relayEnvironmentDiscovery: { refresh: "discover" } }));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: (key: "read" | "link" | "unlink" | "preferences" | "discover") => mocks[key],
}));
vi.mock("../components/ui/toast", () => ({ toastManager: { add: mocks.toast } }));
import { useCloudLinkController } from "./useCloudLinkController";
import { hasDesktopLinkDecision, rememberDesktopLinkDecision } from "./desktopAutoLink";

let root: Root;
let controller: ReturnType<typeof useCloudLinkController>;
function Harness() {
  const value = useCloudLinkController();
  useLayoutEffect(() => {
    controller = value;
  });
  return null;
}
const render = () => act(() => root.render(<Harness />));
const desired = { managedTunnel: true, publish: false };
beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  Object.defineProperty(window, "desktopBridge", { configurable: true, value: {} });
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  mocks.account.isSignedIn = true;
  mocks.account.identity = { userId: "alice" };
  mocks.account.getToken.mockResolvedValue("alice-token");
  mocks.state = {
    linked: false,
    cloudUserId: null,
    managedTunnelActive: false,
    publishAgentActivity: false,
  };
  mocks.read.mockImplementation(async () => ({ _tag: "Success", value: mocks.state }));
  for (const mock of [mocks.link, mocks.unlink, mocks.preferences, mocks.discover])
    mock.mockResolvedValue({ _tag: "Success", value: undefined });
  root = createRoot(document.createElement("div"));
  render();
});
afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
});
it("links a first restored account, persists completion, and preserves publication off", async () => {
  await act(async () => {
    expect(await controller.reconcileCloudState(desired, true)).toBe(true);
  });
  expect(mocks.link).toHaveBeenCalledWith(
    expect.objectContaining({
      clerkToken: "alice-token",
      expectedCloudUserId: "alice",
      mode: "managed",
    }),
  );
  expect(mocks.preferences).toHaveBeenCalledWith(
    expect.objectContaining({ publishAgentActivity: false }),
  );
  expect(hasDesktopLinkDecision("alice", "env-one")).toBe(true);
});
it("uses fresh ownership instead of stale rendered state", async () => {
  mocks.read.mockResolvedValue({
    _tag: "Success",
    value: { ...mocks.state, linked: true, cloudUserId: "bob" },
  });
  await act(async () => {
    expect(await controller.reconcileCloudState(desired, true)).toBe(false);
  });
  expect(mocks.link).not.toHaveBeenCalled();
  expect(mocks.preferences).not.toHaveBeenCalled();
});
it("does not re-enable an explicitly unlinked environment", async () => {
  rememberDesktopLinkDecision("alice", "env-one");
  await act(async () => {
    expect(await controller.reconcileCloudState(desired, true)).toBe(true);
  });
  expect(mocks.link).not.toHaveBeenCalled();
});
it("can unlink locally while signed out even when token retrieval fails", async () => {
  mocks.account.isSignedIn = false;
  mocks.account.identity = null;
  mocks.state = { ...mocks.state, linked: true, cloudUserId: "alice" };
  mocks.account.getToken.mockRejectedValue(new Error("Signed out"));
  render();
  await act(async () => {
    expect(await controller.reconcileCloudState({ managedTunnel: false, publish: false })).toBe(
      true,
    );
  });
  expect(mocks.unlink).toHaveBeenCalledWith(expect.objectContaining({ clerkToken: null }));
  expect(hasDesktopLinkDecision("alice", "env-one")).toBe(true);
});
it("does not apply a token fetched across an account switch", async () => {
  let resolveToken!: (token: string) => void;
  mocks.account.getToken.mockImplementation(
    () =>
      new Promise<string>((resolve) => {
        resolveToken = resolve;
      }),
  );
  let pending!: Promise<boolean>;
  await act(async () => {
    pending = controller.reconcileCloudState(desired, true);
  });
  mocks.account.identity = { userId: "bob" };
  render();
  await act(async () => {
    resolveToken("bob-token");
    expect(await pending).toBe(false);
  });
  expect(mocks.link).not.toHaveBeenCalled();
});
it("allows retry after token failure without persisting a successful decision", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.account.getToken.mockRejectedValueOnce(new Error("Offline"));
  await act(async () => {
    expect(await controller.reconcileCloudState(desired, true)).toBe(false);
  });
  expect(controller.operationError).toContain("Offline");
  expect(hasDesktopLinkDecision("alice", "env-one")).toBe(false);
  await act(async () => {
    expect(await controller.reconcileCloudState(desired, true)).toBe(true);
  });
  expect(mocks.link).toHaveBeenCalledTimes(1);
});
