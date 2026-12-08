// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, it, expect, vi } from "vite-plus/test";
import * as Redacted from "effect/Redacted";
import {
  EnvironmentId,
  ThreadId,
  AgentSecretName,
  type AgentSecretRequest,
} from "@t3tools/contracts";
import { SecretRequestPrompt } from "./SecretRequestPrompt";
import { useSecretPromptStore } from "./secretPromptStore";
const data = vi.hoisted(() => ({
  openView: vi.fn(),
  provide: vi.fn(),
  decline: vi.fn(),
  requests: [] as AgentSecretRequest[],
}));
vi.mock("./AgentWatch", () => ({ useOpenAgentView: () => data.openView }));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => "env" }));
vi.mock("../../state/environments", () => ({
  useConnectedEnvironmentIds: () => ["env"],
  useEnvironments: () => ({ environments: [{ environmentId: "env", label: "This machine" }] }),
}));
vi.mock("./workbenchPreferences", () => ({
  useWorkbenchPreferences: () => ({ agentEnvironmentId: "env" }),
}));
vi.mock("../../state/primaryEnvironment", () => ({ primaryEnvironmentIdAtom: {} }));
vi.mock("./useAgentSecrets", () => ({
  usePendingSecretRequests: (id: string | null) => ({ requests: id ? data.requests : [] }),
}));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => ({ data: [] }) }));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    agentSecretRequestsProvide: "provide",
    agentSecretRequestsDecline: "decline",
    agentList: () => ({}),
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (name: string) => (name === "provide" ? data.provide : data.decline),
}));
let root: Root;
let container: HTMLDivElement;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  data.provide.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  data.decline.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  data.requests = [
    {
      id: "request-one",
      agentId: "secret-thread:one",
      threadId: ThreadId.make("one"),
      name: AgentSecretName.make("LOGIN_PASSWORD"),
      label: "Site password",
      reason: "Sign in to the requested site",
      kind: "password",
      suggestedOrigin: "https://example.com",
      replaces: false,
      status: "pending",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      resolvedAt: null,
    },
  ];
  container = document.createElement("div");
  document.body.append(container);
  useSecretPromptStore.setState({
    dismissed: new Set(),
    host: {
      environmentId: EnvironmentId.make("env"),
      threadId: ThreadId.make("one"),
      element: container,
    },
  });
  root = createRoot(container);
  await act(async () => root.render(<SecretRequestPrompt />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useSecretPromptStore.setState({ host: null, dismissed: new Set() });
  vi.unstubAllGlobals();
});
it("offers the asking thread only when the request is shown elsewhere", async () => {
  const open = () =>
    [...document.querySelectorAll("button")].find((button) => button.textContent === "Open Thread");
  expect(open()).toBeUndefined();
  await act(async () =>
    useSecretPromptStore.getState().setHost({
      environmentId: EnvironmentId.make("env"),
      threadId: ThreadId.make("other"),
      element: container,
    }),
  );
  act(() => open()!.click());
  expect(data.openView).toHaveBeenCalledWith("env", "one", { kind: "thread" });
});
async function enter(value: string) {
  const input = document.querySelector<HTMLInputElement>('[name="agent-secret-value"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return input;
}
// Owner, 2026-10-24: "It should just have a simple pop up right above the text box."
it("asks above the composer of the conversation on screen and sends only through the redacted credential command", async () => {
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  expect(container.querySelector("[data-wb-secret-card][data-compact]")).not.toBeNull();
  const input = await enter("  private-password  ");
  expect(input.type).toBe("password");
  expect(document.body.textContent).not.toContain("private-password");
  await act(async () =>
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
  );
  expect(data.provide).not.toHaveBeenCalled();
  const save = [...document.querySelectorAll("button")].find(
    (b) => b.textContent === "Save securely",
  )!;
  await act(async () => save.click());
  expect(data.provide).toHaveBeenCalledOnce();
  const payload = data.provide.mock.calls[0]![0];
  expect(Redacted.isRedacted(payload.input.value)).toBe(true);
  expect(Redacted.value(payload.input.value)).toBe("  private-password  ");
  expect(JSON.stringify(payload)).not.toContain("private-password");
  expect(input.value).toBe("");
});
it("clears the value before declining", async () => {
  const input = await enter("never-send-this-password");
  await act(async () =>
    [...document.querySelectorAll("button")].find((b) => b.textContent === "Decline")!.click(),
  );
  expect(data.decline).toHaveBeenCalledExactlyOnceWith({
    environmentId: "env",
    input: { requestId: "request-one" },
  });
  expect(input.value).toBe("");
  expect(data.provide).not.toHaveBeenCalled();
});
