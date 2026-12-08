// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts";
import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import * as Option from "effect/Option";

const mocks = vi.hoisted(() => ({
  environments: [] as unknown[],
  account: { isLoaded: true, isSignedIn: true, identity: { userId: "alice" } },
  reconcile: vi.fn(),
  refresh: vi.fn(),
  pending: false,
}));
vi.mock("~/cloud/accountSessionContext", () => ({ useAccountSession: () => mocks.account }));
vi.mock("~/state/environments", () => ({
  useEnvironments: () => ({ environments: mocks.environments }),
}));
vi.mock("~/cloud/primaryCloudLinkState", async () => ({
  ...(await import("../../cloud/cloudLinkTarget")),
}));
vi.mock("~/cloud/useCloudLinkController", () => ({
  useCloudLinkController: () => ({
    reconcileCloudState: mocks.reconcile,
    operationError: null,
    linkState: {
      data: { linked: false, cloudUserId: null, publishAgentActivity: false },
      error: null,
      isPending: mocks.pending,
      refresh: mocks.refresh,
    },
  }),
}));
vi.mock("../ui/button", () => ({
  Button: ({ children, onClick }: { children: React.ReactNode; onClick: () => void }) => (
    <button onClick={onClick}>{children}</button>
  ),
}));
import { DesktopAutomaticLink } from "./DesktopAutomaticLink";

let root: Root;
let container: HTMLDivElement;
const render = () =>
  act(async () => {
    root.render(<DesktopAutomaticLink />);
  });
beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(window, "desktopBridge", { configurable: true, value: {} });
  mocks.environments = [
    {
      environmentId: "env-one",
      label: "Desktop",
      connection: { phase: "connected" },
      entry: {
        enabled: true,
        profile: Option.none(),
        target: new PrimaryConnectionTarget({
          environmentId: EnvironmentId.make("env-one"),
          label: "Desktop",
          httpBaseUrl: "http://localhost:9000",
          wsBaseUrl: "ws://localhost:9000",
        }),
      },
    },
  ];
  mocks.pending = false;
  mocks.reconcile.mockResolvedValue(true);
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
});
it("automatically links an already-restored desktop account without publishing activity", async () => {
  await render();
  expect(mocks.reconcile).toHaveBeenCalledExactlyOnceWith(
    { managedTunnel: true, publish: false },
    true,
  );
  await render();
  expect(mocks.reconcile).toHaveBeenCalledTimes(1);
});
it("waits for link-state readiness", async () => {
  mocks.pending = true;
  await render();
  expect(mocks.reconcile).not.toHaveBeenCalled();
  mocks.pending = false;
  // In the app the controller's own state update re-renders the link. Here React Compiler keeps
  // the cached child for identical inputs, so hand it a fresh environment to see the change.
  mocks.environments = mocks.environments.map((environment) => ({ ...(environment as object) }));
  await render();
  expect(mocks.reconcile).toHaveBeenCalledTimes(1);
});
it("shows errors and allows an explicit retry", async () => {
  mocks.reconcile.mockResolvedValueOnce(false);
  await render();
  expect(container.textContent).toContain("Could not connect");
  await act(async () => {
    container.querySelector("button")!.click();
  });
  expect(mocks.refresh).toHaveBeenCalledOnce();
  expect(mocks.reconcile).toHaveBeenCalledTimes(2);
});
it("does not automatically publish browser environments", async () => {
  Object.defineProperty(window, "desktopBridge", { configurable: true, value: undefined });
  await render();
  expect(mocks.reconcile).not.toHaveBeenCalled();
});
