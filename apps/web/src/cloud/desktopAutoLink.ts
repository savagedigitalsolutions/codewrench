import type { CloudLinkState } from "./linkEnvironment";

const decisionKey = (userId: string, environmentId: string) =>
  `t3code:desktop-auto-link:v1:${JSON.stringify([userId, environmentId])}`;

// Recording a completed onboarding also respects a later unlink made outside
// this renderer. Signing back in must not silently undo that decision.
export function hasDesktopLinkDecision(userId: string, environmentId: string): boolean {
  return window.localStorage.getItem(decisionKey(userId, environmentId)) !== null;
}

export function rememberDesktopLinkDecision(userId: string, environmentId: string): void {
  window.localStorage.setItem(decisionKey(userId, environmentId), "handled");
}

export function shouldAutoLinkDesktop(input: {
  readonly userId: string | null;
  readonly state: CloudLinkState | null;
  readonly hasDecision: boolean;
}): boolean {
  return (
    input.userId !== null &&
    input.state !== null &&
    !input.state.linked &&
    !input.hasDecision &&
    (input.state.cloudUserId === null || input.state.cloudUserId === input.userId)
  );
}
