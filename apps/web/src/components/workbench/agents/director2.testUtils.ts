import type { DirectorBoard, DirectorCommandResult } from "@t3tools/contracts";
import type { TodayView } from "./TodayView";
import { calmInbox } from "./calmInbox.logic";
import { EnvironmentId } from "@t3tools/contracts";
import { act, type ComponentProps } from "react";
import { vi } from "vite-plus/test";

import type { AgentProfile } from "../workbenchPreferences";
import { makeBoard } from "@t3tools/shared/director2Fixtures";

/** A command runner that records what was sent and answers with `board`. */
export function fakeCommand(board: DirectorBoard = makeBoard(), succeed = true) {
  const run = vi.fn(async (): Promise<DirectorCommandResult | null> =>
    succeed ? { initiativeId: null, itemId: null, board } : null,
  );
  return { run, pending: null as string | null };
}

export function profile(id: string, name: string): AgentProfile {
  return {
    id,
    name,
    description: "",
    instructions: "",
    color: "#b8dbca",
    pinned: false,
    projectKey: "",
    runtimeMode: "full-access",
    modelSelection: null,
  };
}

/** Types into a React-controlled input or textarea the way a person would. */
export function typeInto(element: HTMLInputElement | HTMLTextAreaElement, text: string) {
  const proto =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  act(() => {
    setter.call(element, text);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

export function chooseOption(select: HTMLSelectElement, value: string) {
  act(() => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

export function buttonNamed(container: HTMLElement, name: string | RegExp) {
  const match = (text: string) =>
    typeof name === "string" ? text.trim() === name : name.test(text.trim());
  return [...container.querySelectorAll("button")].find(
    (button) => match(button.getAttribute("aria-label") ?? "") || match(button.textContent ?? ""),
  );
}

export function todayProps(
  board: DirectorBoard | null = makeBoard(),
  inputs: Partial<Parameters<typeof calmInbox>[0]> = {},
): ComponentProps<typeof TodayView> {
  const nowMs = Date.parse("2026-10-30T10:00:00Z");
  const director = profile("agent-director", "Director");
  const desk = profile("agent-desk", "Client Delivery Desk");
  const team = [director, desk];
  return {
    board,
    boardError: null,
    boardLoading: false,
    command: fakeCommand(),
    environmentId: EnvironmentId.make("today-test"),
    nowMs,
    inbox: calmInbox({
      board,
      nowMs,
      approvals: [],
      voice: [],
      tasks: [],
      aside: new Set(),
      notNow: [],
      ...inputs,
    }),
    director,
    team,
    profiles: new Map(team.map((agent) => [agent.id, agent])),
    setupNeeded: false,
    otherWorking: [],
    ownThreadsWaiting: 0,
    onRetryBoard: vi.fn(),
    onShowWork: vi.fn(),
    onVoiceAskDone: vi.fn(),
    onShowOwnThreads: vi.fn(),
    onShowSessions: vi.fn(),
    onOpen: vi.fn(),
    onFinishSetup: vi.fn(),
    callDirector: null,
    onAddOutcome: vi.fn(async () => true),
  };
}
