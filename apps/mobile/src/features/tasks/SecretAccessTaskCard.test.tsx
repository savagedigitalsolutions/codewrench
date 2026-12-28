import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { SecretAccessTaskCard } from "./SecretAccessTaskCard";
import { taskItem } from "./taskFixtures.test-support";

const mocks = vi.hoisted(() => ({
  answer: vi.fn(),
  threadShell: null as unknown,
}));
vi.mock("react-native", () => ({
  View: "div",
  Pressable: "button",
  Text: "span",
}));
vi.mock("../../components/AppText", () => ({ AppText: "span" }));
vi.mock("../../state/entities", () => ({
  useThreadShell: () => mocks.threadShell,
}));
vi.mock("../../state/server", () => ({ serverEnvironment: { agentApprovalsAnswer: "answer" } }));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => mocks.answer,
}));

const environmentId = EnvironmentId.make("home");
const threadId = ThreadId.make("thread-secret-1");
const secretRow = {
  environmentId,
  environmentLabel: null,
  item: taskItem({
    key: "secret:key-1",
    section: "needs-you",
    need: "approval",
    title: "Use Deploy Token",
    detail: "Needed to publish the release tag",
    threadId,
    access: {
      kind: "secret",
      requestId: "req-secret-42",
      service: "GitHub Deploy Token",
      url: null,
      amountUsd: null,
      reason: "Push release notes to GitHub",
    },
  }),
};

let renderer: ReactTestRenderer | undefined;

async function renderCard(options?: {
  result?: string | null;
  onHandled?: (result: string) => void;
  onOpen?: (envId: EnvironmentId, tid: ThreadId) => void;
  onNotNow?: () => void;
  onBringBack?: () => void;
}) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await act(() => {
    renderer = create(
      <SecretAccessTaskCard
        row={secretRow}
        first
        now={Date.parse("2026-11-22T09:05:00Z")}
        agentName="Publisher"
        result={options?.result ?? null}
        onHandled={options?.onHandled ?? vi.fn()}
        onOpen={options?.onOpen ?? vi.fn()}
        onNotNow={options?.onNotNow}
        onBringBack={options?.onBringBack}
      />,
    );
  });
}

function findButton(accessibilityLabel: string) {
  return renderer!.root.find(
    (node) => node.type === "button" && node.props.accessibilityLabel === accessibilityLabel,
  );
}

function press(accessibilityLabel: string) {
  return act(async () => {
    await findButton(accessibilityLabel).props.onPress();
  });
}

afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  mocks.threadShell = null;
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  ["Allow Once: Use Deploy Token", "allow_once", "Allowed Once"],
  ["Allow for This Task: Use Deploy Token", "allow_task", "Allowed for This Task"],
  ["Deny: Use Deploy Token", "deny", "Denied"],
])("dispatches secret_use decision via item-scoped %s", async (label, decision, handledText) => {
  mocks.answer.mockResolvedValue({ _tag: "Success" });
  const onHandled = vi.fn();
  await renderCard({ onHandled });

  await press(label);

  expect(mocks.answer).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { _tag: "secret_use", id: "req-secret-42", decision },
  });
  expect(onHandled).toHaveBeenCalledExactlyOnceWith(handledText);
});

it("opens the originating thread when Open is pressed and keeps Open enabled while busy", async () => {
  let resolveAnswer!: (value: { _tag: "Success" }) => void;
  mocks.answer.mockImplementation(
    () =>
      new Promise<{ _tag: "Success" }>((resolve) => {
        resolveAnswer = resolve;
      }),
  );
  const onOpen = vi.fn();
  await renderCard({ onOpen });

  await act(async () => {
    void findButton("Allow Once: Use Deploy Token").props.onPress();
  });

  expect(findButton("Allow Once: Use Deploy Token").props.disabled).toBe(true);
  expect(findButton("Open Use Deploy Token").props.disabled).toBeFalsy();
  await press("Open Use Deploy Token");
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(environmentId, threadId);

  await act(async () => {
    resolveAnswer({ _tag: "Success" });
  });
});

it("renders originating thread title and latest assistant preview from thread shell", async () => {
  mocks.threadShell = {
    title: "Release v2.4.0",
    source: {
      latestVisibleMessage: {
        role: "assistant",
        text: "I built the release artifacts and need the deploy token to push the tag.",
      },
    },
  };
  await renderCard();
  const serialized = JSON.stringify(renderer!.toJSON());
  expect(serialized).toContain("Release v2.4.0");
  expect(serialized).toContain(
    "I built the release artifacts and need the deploy token to push the tag.",
  );
});

it("triggers Not Now and Bring Back callbacks without firing a secret_use answer", async () => {
  const onNotNow = vi.fn();
  await renderCard({ onNotNow });
  await press("Not now: Use Deploy Token");
  expect(onNotNow).toHaveBeenCalledOnce();
  expect(mocks.answer).not.toHaveBeenCalled();

  const onBringBack = vi.fn();
  await renderCard({ onBringBack });
  await press("Bring back: Use Deploy Token");
  expect(onBringBack).toHaveBeenCalledOnce();
});

it("shows an error alert without calling onHandled when the command fails", async () => {
  mocks.answer.mockResolvedValue({ _tag: "Failure" });
  const onHandled = vi.fn();
  await renderCard({ onHandled });

  await press("Allow Once: Use Deploy Token");

  expect(onHandled).not.toHaveBeenCalled();
  expect(JSON.stringify(renderer!.toJSON())).toContain("Could not send that decision");
});
