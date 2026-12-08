// @vitest-environment jsdom
import {
  EnvironmentId,
  ThreadId,
  type AgentApproval,
  type SignInApproval,
} from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ openView: vi.fn(), answer: vi.fn() }));

vi.mock("./AgentWatch", () => ({ useOpenAgentView: () => mocks.openView }));
vi.mock("../../hooks/useAgentTasksSupport", () => ({ useAgentTasksSupport: () => "supported" }));
vi.mock("../../hooks/useNowMinute", () => ({ useNowMinute: () => "2026-11-01T17:00" }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => mocks.answer }));
vi.mock("../../state/preview", () => ({ previewEnvironment: { refresh: {} } }));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => ({}) }));
vi.mock("../../state/server", () => ({ serverEnvironment: {} }));

import { useThreadPanelSurfaceStore } from "../preview/threadPanelSurfaceStore";
import { useSecretPromptStore } from "./secretPromptStore";
import { AgentApprovalCards } from "./AgentApprovalCards";

const environmentId = EnvironmentId.make("env-1");
const threadId = "thread-1";
const approval = (overrides: Partial<SignInApproval> = {}): SignInApproval =>
  ({
    _tag: "sign_in",
    id: "signin:1",
    agentId: "agent-1",
    agentLabel: "Social Growth",
    threadId,
    url: "https://www.instagram.com",
    host: "www.instagram.com",
    tabId: null,
    computerAgentId: "secret-thread:thread-1",
    wall: "login",
    createdAt: "2026-11-01T16:00:00.000Z",
    ...overrides,
  }) as SignInApproval;

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.openView.mockClear();
  useThreadPanelSurfaceStore.setState({ choices: {}, computerShown: {} });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const render = (value: AgentApproval) =>
  act(() => root.render(<AgentApprovalCards environmentId={environmentId} approvals={[value]} />));
const button = (name: string) =>
  [...container.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === name);

it("opens a spend request in its asking thread unless that chat is already visible", () => {
  const target = ThreadId.make(threadId);
  render({
    ...approval(),
    _tag: "spend",
    threadId: target,
    amount: "10",
    currency: "USD",
    payee: "API",
    purpose: "Renew",
    link: null,
    expiresAt: "2026-11-01T17:30:00.000Z",
  });
  act(() => button("Open Thread")!.click());
  expect(mocks.openView).toHaveBeenCalledWith(environmentId, target, { kind: "thread" });
  act(() =>
    useSecretPromptStore
      .getState()
      .setHost({ environmentId, threadId: target, element: container }),
  );
  expect(button("Open Thread")).toBeUndefined();
  act(() => useSecretPromptStore.getState().clearHost(container));
});

it("opens a computer sign-in in the thread's side panel, on the computer", () => {
  render(approval());
  act(() => button("Open live view")!.click());
  expect(mocks.openView).toHaveBeenCalledExactlyOnceWith(environmentId, threadId, {
    kind: "preview",
    tabId: null,
  });
  const key = scopedThreadKey({ environmentId, threadId: ThreadId.make(threadId) });
  expect(useThreadPanelSurfaceStore.getState().choices[key]?.surface).toBe("computer");
});

it("does not speak of a browser tab on a computer card", () => {
  render(approval({ wall: "other" }));
  expect(container.textContent).toContain("It needs you on its computer.");
  expect(container.textContent).not.toContain("browser tab");
});

it("leaves a sign-in in a tab where it was", () => {
  render(approval({ computerAgentId: null, tabId: "tab-1" }));
  expect(button("Open live view")).toBeUndefined();
  expect(button("Open browser tab")).toBeDefined();
});

it("shows inline thread title and latest assistant preview when present, and hides snippet when empty", () => {
  render(
    approval({
      threadTitle: "Renew Annual Hosting",
      latestAssistantPreview: "I verified the invoice and need you to sign in to finish checkout.",
    }),
  );
  expect(container.querySelector("[data-wb-thread-context]")).not.toBeNull();
  expect(container.textContent).toContain("Renew Annual Hosting");
  expect(container.textContent).toContain(
    "I verified the invoice and need you to sign in to finish checkout.",
  );

  render(approval({ threadTitle: undefined, latestAssistantPreview: undefined }));
  expect(container.querySelector("[data-wb-thread-context]")).toBeNull();
});

it("offers Open Thread on sign-in cards outside calm mode, except when viewing that thread", () => {
  const target = ThreadId.make("thread-sign-in-open");
  render(approval({ threadId: target }));
  act(() => button("Open Thread")!.click());
  expect(mocks.openView).toHaveBeenCalledWith(environmentId, target, { kind: "thread" });

  act(() =>
    useSecretPromptStore
      .getState()
      .setHost({ environmentId, threadId: target, element: container }),
  );
  expect(button("Open Thread")).toBeUndefined();
  act(() => useSecretPromptStore.getState().clearHost(container));
});
