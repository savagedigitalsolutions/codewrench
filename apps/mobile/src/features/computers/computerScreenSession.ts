import { COMPUTER_CONTROL_NOT_RETURNED_CLOSE_CODE } from "@t3tools/contracts";

import { uuidv4 } from "../../lib/uuid";

export interface ComputerScreenState {
  /** `starting`: the computer is waking up. `problem`: nothing more happens until a retry. */
  readonly phase: "starting" | "connecting" | "reconnecting" | "live" | "problem";
  readonly problem: string | null;
  /** The person is driving, or has asked to. */
  readonly control: boolean;
  /** Control ended while the connection was down, so the person can only watch now. */
  readonly controlEnded: boolean;
}

export const INITIAL_COMPUTER_SCREEN: ComputerScreenState = {
  phase: "starting",
  problem: null,
  control: false,
  controlEnded: false,
};

const MAX_FAILURES = 3;
/** Covers a page that never starts as well as a connection that never answers. */
const CONNECT_TIMEOUT_MS = 20_000;
/** A connection that drops sooner than this counts toward giving up, so a flapping one ends. */
const STEADY_MS = 10_000;
/** How long a dropped screen tries to return. The server keeps the person's control as long. */
const COME_BACK_WITHIN_MS = 2 * 60_000;
const COME_BACK_PAUSES_MS = [500, 1_000, 2_000, 4_000, 8_000] as const;

/** Names this app to the server, so it gives control back here and not to another window. */
const VIEW_ID = uuidv4();

/** `back` asks for the control this app already had, which the server refuses once it is someone else's. */
function controlAddress(url: string, back: boolean) {
  const address = new URL(url);
  address.searchParams.set("view", VIEW_ID);
  if (back) address.searchParams.set("back", "1");
  return address.toString();
}

/**
 * Keeps one live view open: wakes the computer, dials with a fresh ticket each time, and redials
 * when the connection drops: a few times, or for two minutes on a server that gives control back.
 * Everything on screen follows from the state it reports.
 */
export function createComputerScreenSession(deps: {
  /** Makes sure the computer runs. Returns why it cannot, in words for the person, or null. */
  readonly prepare: () => Promise<string | null>;
  readonly address: (control: boolean) => Promise<string>;
  readonly connect: (input: { readonly url: string; readonly control: boolean }) => void;
  readonly disconnect: () => void;
  /** The server can tell whether control this app had before a drop is still its own. */
  readonly returnsControl: () => boolean;
  readonly onState: (state: ComputerScreenState) => void;
}) {
  let state = INITIAL_COMPUTER_SCREEN;
  let open = false;
  /** Goes up whenever earlier work stops mattering. */
  let turn = 0;
  let failures = 0;
  /** The page has been given an address, so what it says is about this connection. */
  let dialed = false;
  /** This view was live since it was asked for, so a drop is waited out and control asked back. */
  let held = false;
  let droppedAt: number | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const set = (next: Partial<ComputerScreenState>) => {
    state = { ...state, problem: null, ...next };
    deps.onState(state);
  };
  const later = (ms: number, run: () => void) => {
    clearTimeout(timer);
    timer = setTimeout(run, ms);
  };

  const dial = async () => {
    clearTimeout(timer);
    const mine = ++turn;
    dialed = false;
    const comingBack = held && deps.returnsControl();
    set({ phase: comingBack ? "reconnecting" : "connecting" });
    try {
      const { control } = state;
      const url = await deps.address(control);
      if (mine !== turn) return;
      dialed = true;
      deps.connect({
        url: control && deps.returnsControl() ? controlAddress(url, held) : url,
        control,
      });
      later(CONNECT_TIMEOUT_MS, lost);
    } catch {
      if (mine === turn) lost();
    }
  };

  const lost = () => {
    turn++;
    failures++;
    dialed = false;
    if (held && deps.returnsControl()) {
      droppedAt ??= Date.now();
      const left = droppedAt + COME_BACK_WITHIN_MS - Date.now();
      if (left <= 0) {
        giveUp();
        return;
      }
      set({ phase: "reconnecting" });
      const pause = COME_BACK_PAUSES_MS[Math.min(failures, COME_BACK_PAUSES_MS.length) - 1] ?? 0;
      later(Math.min(left, pause), () => void dial());
      return;
    }
    if (failures > MAX_FAILURES && state.control) {
      // Control could not be had. Watching may still work, so try that once.
      failures = MAX_FAILURES;
      clearTimeout(timer);
      deps.disconnect();
      set({ phase: "connecting", control: false });
      void dial();
      return;
    }
    if (failures > MAX_FAILURES) {
      giveUp();
      return;
    }
    set({ phase: "connecting" });
    later((failures - 1) * 1_000, () => void dial());
  };

  const giveUp = () => {
    clearTimeout(timer);
    deps.disconnect();
    set({
      phase: "problem",
      problem: "The live screen disconnected. Reconnect to try again.",
      control: false,
      controlEnded: state.controlEnded || (held && state.control),
    });
  };

  const forgetDrops = () => {
    failures = 0;
    droppedAt = null;
  };

  return {
    /** Starts from the beginning, watching only. Also what "Reconnect" does. */
    async open() {
      open = true;
      clearTimeout(timer);
      forgetDrops();
      dialed = false;
      held = false;
      const mine = ++turn;
      set({ phase: "starting", control: false });
      const problem = await deps.prepare();
      if (mine !== turn) return;
      if (problem === null) void dial();
      else set({ phase: "problem", problem });
    },
    /** Hangs up, which also gives control back. */
    close() {
      open = false;
      dialed = false;
      turn++;
      clearTimeout(timer);
      deps.disconnect();
    },
    setControl(control: boolean) {
      if (!open || state.phase === "problem" || state.phase === "starting") return;
      forgetDrops();
      held = false;
      // Giving back must not wait for the next address.
      if (!control) deps.disconnect();
      set({ control, controlEnded: false });
      void dial();
    },
    /** What the page says about the connection it was last given. */
    status(status: "connected" | "disconnected", code?: number) {
      if (!open || !dialed) return;
      if (code === COMPUTER_CONTROL_NOT_RETURNED_CLOSE_CODE && state.control) {
        // The server answered, and control is no longer this person's. Watching still works.
        forgetDrops();
        set({ control: false, controlEnded: true });
        void dial();
        return;
      }
      if (status === "disconnected") {
        lost();
        return;
      }
      held = true;
      later(STEADY_MS, forgetDrops);
      set({ phase: "live" });
    },
  };
}
