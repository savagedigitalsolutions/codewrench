import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { setDirectorCallTap } from "./directorCallTap";
import { DirectorPhoneWorker } from "./DirectorPhoneWorker";
import {
  lastRingText,
  leaveRings,
  requestDirectorCall,
  RING_REPORT_MS,
  testRing,
} from "./directorRing";
import type { Ring, RingStatus } from "./directorStream";
import type { MobileDirectorStartCallTarget } from "./mobileDirectorCallContext";

type Command = { environmentId: string; input: Record<string, unknown> };

const phone = vi.hoisted(() => ({
  status: { outcomes: [] } as RingStatus,
  startRequested: false,
  listeners: new Set<() => void>(),
  app: {
    currentState: "active",
    listeners: new Set<(state: string) => void>(),
    addEventListener: (_event: string, listener: (state: string) => void) => {
      phone.app.listeners.add(listener);
      return { remove: () => phone.app.listeners.delete(listener) };
    },
  },
  alert: vi.fn(),
  sent: vi.fn<(command: Command) => unknown>(),
  environments: [] as unknown[],
  active: false,
  setMinimized: vi.fn(),
  startCall: vi.fn<(target: MobileDirectorStartCallTarget) => Promise<void>>(),
  bridge: {
    addListener: (_event: string, listener: () => void) => {
      phone.listeners.add(listener);
      return { remove: () => phone.listeners.delete(listener) };
    },
    ringStatus: async () => phone.status,
    forgetRing: vi.fn(async (id: string) => {
      phone.status = {
        ...phone.status,
        outcomes: phone.status.outcomes.filter((ring) => ring.ringId !== id),
      };
    }),
    takeStartRequest: async () => {
      const asked = phone.startRequested;
      phone.startRequested = false;
      return asked;
    },
    endCall: vi.fn(async () => {}),
  },
}));

vi.mock("react-native", () => ({ AppState: phone.app, Alert: { alert: phone.alert } }));
vi.mock("expo-constants", () => ({
  default: {
    expoConfig: { ios: { bundleIdentifier: "app" }, extra: { appVariant: "production" } },
  },
}));
vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  runAtomCommand: async (_registry: unknown, _command: unknown, command: Command) =>
    phone.sent(command),
}));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: {} }));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: phone.environments }),
}));
vi.mock("../../persistence/imperative", () => ({
  loadOrCreateDirectorPhoneKey: async () => "phone-key",
}));
vi.mock("../agent-awareness/registrationPayload", () => ({
  resolveApsEnvironment: () => "production",
}));
vi.mock("../director/director.logic", () => ({
  hasDirector: ({ serverConfig }: { serverConfig: { director: boolean } }) => serverConfig.director,
}));
vi.mock("./directorStream", () => ({ directorSpeechBridge: () => phone.bridge }));
vi.mock("./mobileDirectorCallContext", () => ({
  useMobileDirectorCall: () => ({
    active: phone.active,
    setMinimized: phone.setMinimized,
    startCall: phone.startCall,
  }),
}));
vi.mock("./voiceCommands", () => ({ voiceCommands: { directorRing: {} } }));

const environment = (environmentId: string, phase = "connected", director = true) => ({
  environmentId,
  label: environmentId,
  connection: { phase },
  serverConfig: phase === "unknown" ? null : { director },
});
const ok = (value: object = { result: "ok" }) => ({ _tag: "Success", value });
const ring: Ring = { ringId: "ring", environmentId: "machine", topicId: "topic" };
const outcomes = () =>
  phone.sent.mock.calls
    .map(([command]) => command)
    .filter((command) => command.input.action === "outcome")
    .map((command) => `${command.environmentId}:${command.input.ringId}:${command.input.outcome}`);

let renderer: ReactTestRenderer | undefined;
const advance = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const render = async () => {
  await act(async () => {
    if (renderer) renderer.update(<DirectorPhoneWorker />);
    else renderer = create(<DirectorPhoneWorker />);
  });
  await advance();
};
const ringsChanged = async () => {
  for (const listener of phone.listeners) listener();
  await advance();
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  phone.status = { outcomes: [] };
  phone.active = false;
  phone.app.currentState = "active";
  phone.environments = [environment("machine")];
  phone.sent.mockReturnValue(ok());
  phone.startCall.mockResolvedValue(undefined);
});
afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  setDirectorCallTap(null);
  vi.useRealTimers();
});

describe("answered rings", () => {
  it("waits for the server that rang, joins once, and reports it as answered", async () => {
    phone.status = { answered: ring, outcomes: [] };
    phone.environments = [environment("other"), environment("machine", "connecting")];
    phone.startCall.mockImplementation(async (target) => target.ring?.onConnected());
    await render();
    expect(phone.startCall).not.toHaveBeenCalled();

    phone.environments = [environment("other"), environment("machine")];
    await render();
    await ringsChanged();
    expect(phone.startCall).toHaveBeenCalledExactlyOnceWith({
      environmentId: "machine",
      label: "machine",
      topicId: "topic",
      ring: { id: "ring", onConnected: expect.any(Function) },
    });
    expect(outcomes()).toEqual(["machine:ring:answered"]);
    expect(phone.bridge.endCall).not.toHaveBeenCalled();
  });

  it("ends the ring on the phone when the call does not connect", async () => {
    phone.status = { answered: ring, outcomes: [] };
    await render();
    expect(phone.startCall).toHaveBeenCalledOnce();
    expect(phone.bridge.endCall).toHaveBeenCalledExactlyOnceWith("ring");
  });
});

describe("reports", () => {
  it("keeps how a ring ended until its server has it", async () => {
    phone.status = { outcomes: [{ ...ring, outcome: "declined" }] };
    phone.sent.mockReturnValue({ _tag: "Failure" });
    await render();
    expect(outcomes()).toEqual(["machine:ring:declined"]);
    expect(phone.bridge.forgetRing).not.toHaveBeenCalled();

    phone.sent.mockReturnValue(ok());
    await ringsChanged();
    expect(phone.bridge.forgetRing).toHaveBeenCalledExactlyOnceWith("ring");
    await ringsChanged();
    expect(outcomes()).toHaveLength(2);
  });

  it("registers a new address once, and takes back one that iOS withdrew", async () => {
    const actions = () => phone.sent.mock.calls.map(([command]) => command.input.action);
    phone.environments = [environment("registering")];
    await render();
    expect(actions()).toEqual([]);
    phone.status = { token: "aa", outcomes: [] };
    await ringsChanged();
    await ringsChanged();
    expect(phone.sent).toHaveBeenCalledExactlyOnceWith({
      environmentId: "registering",
      input: {
        action: "register",
        phoneKey: "phone-key",
        token: "aa",
        bundleId: "app",
        apsEnvironment: "production",
      },
    });
    phone.status = { outcomes: [] };
    await ringsChanged();
    expect(actions()).toEqual(["register", "unregister"]);
  });

  it("registers again when the server dropped the address, and then rings", async () => {
    await render();
    phone.status = { token: "bb", outcomes: [] };
    let registered = 0;
    phone.sent.mockImplementation(({ input }) => {
      if (input.action === "register") registered++;
      if (input.action !== "test") return ok();
      return ok({ result: registered < 2 ? "no_phone" : "ringing" });
    });
    expect(await testRing("dropped" as never)).toEqual({ result: "ringing" });
    expect(registered).toBe(2);
  });

  it("takes the address back from a server that is being removed, and gives none meanwhile", async () => {
    const actions = () => phone.sent.mock.calls.map(([command]) => command.input.action);
    phone.environments = [environment("leaving")];
    phone.status = { token: "cc", outcomes: [] };
    await render();
    const removalOver = await leaveRings(["leaving"]);
    expect(phone.sent).toHaveBeenLastCalledWith({
      environmentId: "leaving",
      input: { action: "unregister", phoneKey: "phone-key" },
    });
    await ringsChanged();
    expect(actions()).toEqual(["register", "unregister"]);
    removalOver();
    await ringsChanged();
    expect(actions()).toEqual(["register", "unregister", "register"]);
  });

  it("does not hold up removing a server that is out of reach", async () => {
    await render();
    let answer = (_value: unknown) => {};
    phone.sent.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    let left = false;
    void leaveRings(["gone"]).then(() => (left = true));
    await advance(1_900);
    expect(left).toBe(false);
    await advance(100);
    expect(left).toBe(true);
    answer(ok());
    await advance();
  });

  it("takes silence for an answer only after the phone had time to report", () => {
    const last = { ringId: "ring", requestedAt: new Date(0).toISOString(), outcome: null };
    expect(lastRingText({ ...last, refused: null }, RING_REPORT_MS - 1)).toBe(null);
    expect(lastRingText({ ...last, refused: null }, RING_REPORT_MS)).toContain("reported nothing");
    expect(lastRingText({ ...last, refused: "TopicDisallowed" }, 0)).toContain("TopicDisallowed");
    expect(lastRingText({ ...last, refused: "ServerRestarted" }, 0)).toContain("server restarted");
  });
});

describe("Siri, the Action button and the app icon", () => {
  it("calls the Director that Home shows first, once", async () => {
    phone.startRequested = true;
    phone.environments = [
      environment("plain", "connected", false),
      environment("machine", "unknown"),
      environment("second"),
    ];
    await render();
    expect(phone.startCall).not.toHaveBeenCalled();
    phone.environments = [
      environment("plain", "connected", false),
      environment("machine"),
      environment("second"),
    ];
    await render();
    expect(phone.startCall).toHaveBeenCalledExactlyOnceWith({
      environmentId: "machine",
      label: "machine",
    });
    await ringsChanged();
    expect(phone.startCall).toHaveBeenCalledOnce();
  });

  it("goes to another connected Director when the first one stays away", async () => {
    phone.environments = [environment("machine", "connecting"), environment("second")];
    await render();
    await act(async () => requestDirectorCall());
    await advance(4_000);
    expect(phone.startCall).not.toHaveBeenCalled();
    await advance(1_000);
    expect(phone.startCall).toHaveBeenCalledExactlyOnceWith({
      environmentId: "second",
      label: "second",
    });
  });

  it("starts anyway in the end, so the call screen can say what is wrong", async () => {
    phone.startRequested = true;
    phone.environments = [environment("machine", "connecting")];
    await render();
    await advance(5_000);
    expect(phone.startCall).not.toHaveBeenCalled();
    await advance(15_000);
    expect(phone.startCall).toHaveBeenCalledOnce();
    expect(phone.alert).not.toHaveBeenCalled();
  });

  it("says so when there is no Director, and stays quiet once the app was left", async () => {
    phone.startRequested = true;
    phone.environments = [];
    await render();
    await advance(5_000);
    await advance(15_000);
    expect(phone.alert).toHaveBeenCalledOnce();

    phone.startRequested = true;
    await ringsChanged();
    phone.app.currentState = "background";
    await advance(5_000);
    await advance(15_000);
    expect(phone.alert).toHaveBeenCalledOnce();
    expect(phone.startCall).not.toHaveBeenCalled();
  });

  it("keeps a request that arrives while the app is still opening", async () => {
    phone.app.currentState = "background";
    phone.startRequested = true;
    await render();
    expect(phone.startCall).not.toHaveBeenCalled();
    phone.app.currentState = "active";
    for (const listener of phone.app.listeners) listener("active");
    await advance();
    expect(phone.startCall).toHaveBeenCalledOnce();
  });

  it("opens the call that is already running", async () => {
    phone.active = true;
    phone.startRequested = true;
    await render();
    expect(phone.setMinimized).toHaveBeenCalledExactlyOnceWith(false);
    expect(phone.startCall).not.toHaveBeenCalled();
  });
});

describe("a tapped Director alert", () => {
  const tap = () =>
    act(async () => setDirectorCallTap({ environmentId: "machine", topicId: "work:1" }));

  it("calls its own server once about its topic, after waiting for it", async () => {
    phone.environments = [environment("other"), environment("machine", "connecting")];
    await render();
    await tap();
    expect(phone.startCall).not.toHaveBeenCalled();
    phone.environments = [environment("other"), environment("machine")];
    await render();
    await render();
    expect(phone.startCall).toHaveBeenCalledExactlyOnceWith({
      environmentId: "machine",
      label: "machine",
      topicId: "work:1",
    });
  });

  it("calls when the app was opened by the tap", async () => {
    await tap();
    await render();
    expect(phone.startCall).toHaveBeenCalledOnce();
  });

  it("brings a running call to the front instead of starting a second one", async () => {
    phone.active = true;
    await render();
    await tap();
    expect(phone.setMinimized).toHaveBeenCalledExactlyOnceWith(false);
    phone.active = false;
    await render();
    expect(phone.startCall).not.toHaveBeenCalled();
  });

  it("keeps while the app is still coming to the front, but not for long", async () => {
    const come = async (state: string) => {
      phone.app.currentState = state;
      await act(async () => {
        for (const listener of phone.app.listeners) listener(state);
      });
      await advance();
    };
    await render();
    await come("background");
    await tap();
    expect(phone.startCall).not.toHaveBeenCalled();
    await come("inactive");
    expect(phone.startCall).not.toHaveBeenCalled();
    await come("active");
    expect(phone.startCall).toHaveBeenCalledOnce();

    await come("background");
    await tap();
    // The clock goes on while the app's timers stand still.
    vi.setSystemTime(Date.now() + 31_000);
    await come("active");
    await render();
    expect(phone.startCall).toHaveBeenCalledOnce();
  });

  it("lapses without a message when its server stays away or has no Director", async () => {
    phone.environments = [environment("machine", "connecting")];
    await render();
    await tap();
    await advance(31_000);
    phone.environments = [environment("machine")];
    await render();
    expect(phone.startCall).not.toHaveBeenCalled();
    phone.environments = [environment("machine", "connected", false)];
    await render();
    await tap();
    expect(phone.startCall).not.toHaveBeenCalled();
    expect(phone.alert).not.toHaveBeenCalled();
  });
});
