// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vite-plus/test";
import {
  EnvironmentId,
  ThreadId,
  AgentSecretName,
  type AgentSecretRequest,
} from "@t3tools/contracts";
import * as Redacted from "effect/Redacted";
import { ThreadSecretRequest } from "./ThreadSecretRequest";
const data = vi.hoisted(() => ({
  provide: vi.fn(),
  decline: vi.fn(),
  appState: null as null | ((state: string) => void),
  requests: [] as AgentSecretRequest[],
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  KeyboardAvoidingView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Modal: ({ children }: { children: ReactNode }) => <div role="dialog">{children}</div>,
  Pressable: ({
    children,
    onPress,
    disabled,
  }: {
    children: ReactNode;
    onPress: () => void;
    disabled?: boolean;
  }) => (
    <button onClick={onPress} disabled={disabled}>
      {children}
    </button>
  ),
  TextInput: ({
    accessibilityLabel,
    value,
    onChangeText,
    secureTextEntry,
    editable,
  }: {
    accessibilityLabel: string;
    value: string;
    onChangeText: (s: string) => void;
    secureTextEntry?: boolean;
    editable: boolean;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value}
      onChange={(e) => onChangeText(e.target.value)}
      type={secureTextEntry ? "password" : "text"}
      disabled={!editable}
    />
  ),
  AppState: {
    addEventListener: (_: string, callback: (state: string) => void) => {
      data.appState = callback;
      return {
        remove: () => {
          data.appState = null;
        },
      };
    },
  },
}));
vi.mock("../../components/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("@react-navigation/native", () => ({ useIsFocused: () => true }));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: { requests: data.requests } }),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    agentSecretRequestsLive: () => ({}),
    agentSecretRequestsProvide: "provide",
    agentSecretRequestsDecline: "decline",
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (name: string) => (name === "provide" ? data.provide : data.decline),
}));
let root: Root;
let host: HTMLDivElement;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  data.provide.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  data.decline.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  data.requests = [
    {
      id: "r1",
      agentId: "thread-secret:one",
      threadId: ThreadId.make("one"),
      name: AgentSecretName.make("API_KEY"),
      label: "API key",
      reason: "Test only",
      kind: "api_key",
      suggestedOrigin: null,
      replaces: false,
      status: "pending",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      resolvedAt: null,
    },
  ];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <ThreadSecretRequest
        environmentId={EnvironmentId.make("env")}
        threadId={ThreadId.make("one")}
      />,
    ),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
async function enter(value: string) {
  const input = host.querySelector<HTMLInputElement>('[aria-label="Credential value"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return input;
}
async function click(text: string) {
  await act(async () =>
    [...host.querySelectorAll("button")].find((b) => b.textContent === text)!.click(),
  );
}
it("clears and masks a revealed value on backgrounding and after dismissing", async () => {
  const input = await enter("private-test-value");
  await click("Show value");
  expect(input.type).toBe("text");
  await act(async () => data.appState?.("background"));
  expect(input.value).toBe("");
  expect(input.type).toBe("password");
  await enter("another-private-value");
  await click("Later");
  await click("Credentials requested (1)");
  expect(host.querySelector<HTMLInputElement>('[aria-label="Credential value"]')?.value).toBe("");
  expect(data.provide).not.toHaveBeenCalled();
});
it("submits a redacted value and removes it from the form", async () => {
  await enter("  exact-private-value  ");
  await click("Save securely");
  expect(data.provide).toHaveBeenCalledOnce();
  const payload = data.provide.mock.calls[0]![0];
  expect(Redacted.value(payload.input.value)).toBe("  exact-private-value  ");
  expect(JSON.stringify(payload)).not.toContain("exact-private-value");
  expect(host.querySelector('[aria-label="Credential value"]')).toBeNull();
});
