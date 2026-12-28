import { computerFailureMessage } from "@t3tools/client-runtime/state/computers";
import type { ComputerStatus } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  computerCards,
  groupComputerCards,
  isMacCommandKey,
  threadBrowserComputer,
} from "./computers.logic";

const status = (agentId: string, state: ComputerStatus["state"]): ComputerStatus => ({
  agentId,
  computerId: agentId.replace(/[^A-Za-z0-9_.-]/g, "-"),
  state,
  storage: "dataset",
  lastActiveAt: null,
  humanInControl: false,
  viewers: 0,
});

describe("computerCards", () => {
  it("uses the name the server gives, before the id old screens show", () => {
    const cards = computerCards(
      [],
      [
        { ...status("secret-thread-abc", "stopped"), title: "SOCIAL GROWTH" },
        { ...status("shared-browser", "running"), title: "Shared browser" },
        status("secret-thread-gone", "stopped"),
      ],
    );
    expect(cards.map((card) => card.name)).toEqual([
      "Shared browser",
      "SOCIAL GROWTH",
      "secret-thread-gone",
    ]);
  });

  it("names the shared browser when a card opens it before it exists", () => {
    const [card] = computerCards([], [], { opened: "shared-browser" });
    expect(card?.name).toBe("Shared browser");
  });

  it("puts running computers first and keeps every agent", () => {
    const cards = computerCards(
      [
        { id: "a", name: "Alpha" },
        { id: "b", name: "Bravo" },
      ],
      [status("b", "running")],
    );
    expect(cards.map((card) => [card.name, card.status?.state ?? null])).toEqual([
      ["Bravo", "running"],
      ["Alpha", null],
    ]);
  });

  it("still shows a computer whose agent is gone, so it can be stopped", () => {
    const cards = computerCards([], [status("grok-bot:1", "running")]);
    expect(cards).toEqual([
      { agentId: "grok-bot:1", name: "grok-bot-1", status: status("grok-bot:1", "running") },
    ]);
  });
});

describe("computerCards for a computer that is not an agent's", () => {
  const owner = "secret-thread:thread-1";

  it("names a conversation's computer after its thread, with the id as fallback", () => {
    const threadTitles = new Map([["thread-1", "Meta form work"]]);
    expect(computerCards([], [status(owner, "stopped")], { threadTitles })[0]?.name).toBe(
      "Meta form work",
    );
    expect(computerCards([], [status(owner, "stopped")])[0]?.name).toBe("secret-thread-thread-1");
  });

  it("gives the opened computer a card even when the server does not list it", () => {
    const cards = computerCards([{ id: "a", name: "Alpha" }], [status("b", "running")], {
      opened: "shared-browser",
    });
    expect(cards.map((card) => [card.agentId, card.status?.state ?? null])).toEqual([
      ["shared-browser", null],
      ["b", "running"],
      ["a", null],
    ]);
  });

  it("leads with the opened computer when it is stopped, without a second card", () => {
    const cards = computerCards([], [status("b", "running"), status(owner, "stopped")], {
      opened: owner,
    });
    expect(cards.map((card) => card.agentId)).toEqual([owner, "b"]);
  });
});

describe("threadBrowserComputer", () => {
  const input = { threadId: "thread-1", ownerAgentId: null, signInCards: [], computers: [] };

  it("follows the card, which may name a computer other threads use too", () => {
    expect(
      threadBrowserComputer({
        ...input,
        signInCards: [{ computerAgentId: "shared-browser" }],
        computers: [status("secret-thread:thread-1", "running")],
      }),
    ).toBe("shared-browser");
  });

  it("falls back to this conversation's own computer and never another's", () => {
    const computers = [status("secret-thread:thread-2", "running"), status("agent-1", "running")];
    expect(threadBrowserComputer({ ...input, computers })).toBeNull();
    expect(
      threadBrowserComputer({
        ...input,
        threadId: "thread-2",
        signInCards: [{ computerAgentId: null }],
        computers,
      }),
    ).toBe("secret-thread:thread-2");
  });

  it("finds a saved agent's computer through the thread's owner", () => {
    const computers = [status("agent-1", "running")];
    expect(threadBrowserComputer({ ...input, ownerAgentId: "agent-1", computers })).toBe("agent-1");
  });

  it("ignores a computer with nothing behind it", () => {
    const computers = [status("agent-1", "absent")];
    expect(threadBrowserComputer({ ...input, ownerAgentId: "agent-1", computers })).toBeNull();
  });

  describe("with the shared browser switched on", () => {
    const shared = { ...input, sharedBrowser: true };
    const own = [status("secret-thread:thread-1", "running")];

    it("shows the shared browser for a web page, over the thread's own computer", () => {
      expect(
        threadBrowserComputer({
          ...shared,
          computers: own,
          activeTabUrl: "https://www.instagram.com/",
        }),
      ).toBe("shared-browser");
    });

    it("shows the shared browser before any tab is open, where the agent's first page lands", () => {
      expect(threadBrowserComputer({ ...shared, activeTabUrl: null })).toBe("shared-browser");
      expect(threadBrowserComputer(shared)).toBe("shared-browser");
    });

    it("leaves a dev server where it was, since the shared browser cannot reach it", () => {
      const devServer = { ...shared, activeTabUrl: "http://localhost:5173/" };
      expect(threadBrowserComputer({ ...devServer, computers: own })).toBe(
        "secret-thread:thread-1",
      );
      expect(threadBrowserComputer(devServer)).toBeNull();
    });

    it("still follows a waiting sign-in card that names another computer", () => {
      expect(
        threadBrowserComputer({
          ...shared,
          activeTabUrl: "https://www.instagram.com/",
          signInCards: [{ computerAgentId: "secret-thread:thread-1" }],
        }),
      ).toBe("secret-thread:thread-1");
    });
  });

  it("never picks the shared browser with the switch off", () => {
    expect(
      threadBrowserComputer({
        ...input,
        sharedBrowser: false,
        activeTabUrl: "https://www.instagram.com/",
      }),
    ).toBeNull();
  });
});

describe("computerFailureMessage", () => {
  it("shows the server's reason for a computer error", () => {
    expect(
      computerFailureMessage({
        _tag: "ComputerError",
        reason: "at_capacity",
        message: "6 computers are already running.",
      }),
    ).toBe("6 computers are already running.");
  });

  it("explains a scope refusal plainly", () => {
    expect(computerFailureMessage({ _tag: "EnvironmentAuthorizationError" })).toBe(
      "This device is not allowed to manage agent computers.",
    );
  });
});

describe("isMacCommandKey", () => {
  it("sends Command as Control only on a Mac", () => {
    expect(isMacCommandKey({ key: "Meta" }, "MacIntel")).toBe(true);
    expect(isMacCommandKey({ key: "Meta" }, "Win32")).toBe(false);
    expect(isMacCommandKey({ key: "v" }, "MacIntel")).toBe(false);
  });
});

describe("groupComputerCards", () => {
  const cards = computerCards(
    [{ id: "agent-1", name: "Marketing" }],
    [
      status("shared-browser", "running"),
      status("thread-secret:abc", "running"),
      status("agent-gone", "stopped"),
    ],
  );

  it("puts agents, threads and the shared browser in that order", () => {
    expect(
      groupComputerCards(cards).map((group) => [
        group.label,
        group.cards.map((card) => card.agentId),
      ]),
    ).toEqual([
      ["Agents", ["agent-1", "agent-gone"]],
      ["Threads", ["thread-secret:abc"]],
      ["Shared Browser", ["shared-browser"]],
    ]);
  });

  it("keeps the order the cards came in, running first", () => {
    const groups = groupComputerCards(
      computerCards(
        [
          { id: "agent-1", name: "Marketing" },
          { id: "agent-2", name: "Sales" },
        ],
        [status("agent-2", "running")],
      ),
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]?.cards.map((card) => card.agentId)).toEqual(["agent-2", "agent-1"]);
  });

  it("leaves out a section with nothing in it", () => {
    expect(groupComputerCards([])).toEqual([]);
    expect(
      groupComputerCards(computerCards([], [status("thread-secret:abc", "stopped")])).map(
        (group) => group.key,
      ),
    ).toEqual(["threads"]);
  });
});
