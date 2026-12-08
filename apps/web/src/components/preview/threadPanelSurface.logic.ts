import {
  SHARED_BROWSER_AGENT_ID,
  type ComputerListResult,
  type ComputerState,
  type PreviewSessionSnapshot,
  type SignInApproval,
} from "@t3tools/contracts";
import { isPrivateNetworkHost } from "@t3tools/shared/hostClassification";

/** What the browser panel shows: the agent's computer, or the browser on the owner's device. */
export type PanelSurface = "computer" | "device";

export interface PanelSurfaceChoice {
  readonly surface: PanelSurface;
  /** The computer sign-in cards the owner already knew about when they chose. */
  readonly knownCardIds: ReadonlyArray<string>;
}

type PanelSignInCard = Pick<SignInApproval, "id" | "computerAgentId">;

/** The address a tab is on, or null before it has one. */
export function previewTabUrl(snapshot: PreviewSessionSnapshot | null | undefined): string | null {
  if (!snapshot || snapshot.navStatus._tag === "Idle") return null;
  return snapshot.navStatus.url;
}

/** A page served from the owner's machine or network, which no computer on the server can reach. */
export function isDevServerUrl(url: string | null): boolean {
  if (url === null) return false;
  try {
    const { hostname, protocol } = new URL(url);
    return (protocol === "http:" || protocol === "https:") && isPrivateNetworkHost(hostname);
  } catch {
    return false;
  }
}

/**
 * Which of the two the panel shows. The agent's computer leads whenever the thread has one, so a
 * working-looking local browser is never where the agent's work should be. A newly raised sign-in
 * on the computer always takes the panel there; a sign-in in a tab on this device, or a dev server
 * the computer could not reach anyway, keeps the local browser.
 */
export function panelSurface(input: {
  readonly hasComputer: boolean;
  readonly deviceBrowserAvailable: boolean;
  readonly signInCards: ReadonlyArray<PanelSignInCard>;
  readonly choice: PanelSurfaceChoice | null;
  readonly activeTabUrl: string | null;
}): PanelSurface {
  if (!input.hasComputer) return "device";
  if (!input.deviceBrowserAvailable) return "computer";
  const unseenComputerCard = input.signInCards.some(
    (card) => card.computerAgentId && !input.choice?.knownCardIds.includes(card.id),
  );
  if (unseenComputerCard) return "computer";
  if (input.choice !== null) return input.choice.surface;
  if (input.signInCards.some((card) => !card.computerAgentId)) return "device";
  return isDevServerUrl(input.activeTabUrl) ? "device" : "computer";
}

/** What the panel says over the shared browser, so the owner knows a sign-in there is for all. */
export const SHARED_BROWSER_PANEL_LABEL = "Shared browser: sign-ins here work for every thread";

/** The shared-browser line, when the panel is showing that computer. */
export function sharedBrowserPanelLabel(input: {
  readonly surface: PanelSurface;
  readonly agentId: string | null;
}): string | null {
  return input.surface === "computer" && input.agentId === SHARED_BROWSER_AGENT_ID
    ? SHARED_BROWSER_PANEL_LABEL
    : null;
}

/** True when the agent is working in the tab on this device, so sign-ins made there do reach it. */
export function agentUsesDeviceBrowser(signInCards: ReadonlyArray<PanelSignInCard>): boolean {
  return signInCards.some((card) => !card.computerAgentId);
}

export type PanelComputerState =
  | { readonly kind: "loading" }
  | { readonly kind: "off" }
  | { readonly kind: "setup"; readonly message: string }
  | { readonly kind: "failed"; readonly message: string }
  | { readonly [State in ComputerState]: { readonly kind: State } }[ComputerState];

/** The one state the panel draws for a computer, from the last list and how reading it went. */
export function panelComputerState(input: {
  readonly list: ComputerListResult | null;
  readonly listError: string | null;
  readonly agentId: string | null;
  readonly starting: boolean;
}): PanelComputerState {
  if (input.starting) return { kind: "starting" };
  const { list, listError } = input;
  if (list === null) {
    return listError === null ? { kind: "loading" } : { kind: "failed", message: listError };
  }
  if (!list.enabled) return { kind: "off" };
  const state =
    list.computers.find((computer) => computer.agentId === input.agentId)?.state ?? "absent";
  // A computer that runs can still be watched; its live view reports a lost connection itself.
  if (state === "running" || state === "starting") return { kind: state };
  if (list.setupNeeded !== null) return { kind: "setup", message: list.setupNeeded };
  if (listError !== null) return { kind: "failed", message: listError };
  return { kind: state };
}

export interface ComputerPanelNotice {
  readonly title: string;
  readonly detail: string;
  readonly busy: boolean;
  /** The step the panel offers: start it, read it again, or go where it can be managed. */
  readonly action: "start" | "retry" | "manage" | null;
}

/** What the panel says instead of a screen, so it is never blank. */
export function computerPanelNotice(
  state: Exclude<PanelComputerState, { readonly kind: "running" }>,
): ComputerPanelNotice {
  switch (state.kind) {
    case "loading":
      return {
        title: "Checking the agent's computer",
        detail: "This takes a moment.",
        busy: true,
        action: null,
      };
    case "starting":
      return {
        title: "Starting the computer",
        detail: "The screen appears here when it is ready.",
        busy: true,
        action: null,
      };
    case "absent":
      return {
        title: "No computer yet",
        detail: "The agent starts one when it first needs a browser, or you can start it now.",
        busy: false,
        action: "start",
      };
    case "stopped":
      return {
        title: "The computer is stopped",
        detail: "Its files and sign-ins are kept. Start it to see its screen.",
        busy: false,
        action: "start",
      };
    case "unhealthy":
      return {
        title: "The computer is not responding",
        detail: "It is running but its screen does not answer.",
        busy: false,
        action: "start",
      };
    case "off":
      return {
        title: "Agent computers are off",
        detail: "Turn them on in Agents > Manage > Director switches.",
        busy: false,
        action: "manage",
      };
    case "setup":
      return {
        title: "Setup needed on the server",
        detail: state.message,
        busy: false,
        action: "manage",
      };
    case "failed":
      return {
        title: "Could not reach the computer",
        detail: state.message,
        busy: false,
        action: "retry",
      };
  }
}

const REFRESH_HIDDEN_MS = 60_000;
const REFRESH_VISIBLE_MS = 15_000;
const REFRESH_STARTING_MS = 5_000;

/** Each read asks podman and every running computer, so it is only quick while it matters. */
export function panelRefreshMs(visible: boolean, state: PanelComputerState["kind"]): number {
  if (!visible) return REFRESH_HIDDEN_MS;
  return state === "starting" || state === "unhealthy" ? REFRESH_STARTING_MS : REFRESH_VISIBLE_MS;
}
