import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type DirectorItem,
  type ServerProvider,
  type WorkspaceAgent,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import * as DirectorStore from "../director/DirectorStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as VoiceDirectorLlm from "./VoiceDirectorLlm.ts";
import * as VoiceDirectorTools from "./VoiceDirectorTools.ts";
import * as VoiceWorkReports from "./VoiceWorkReports.ts";

const makeSettingsLayer = (baseUrl = "http://127.0.0.1:4017", failover = false) =>
  ServerSettingsService.layerTest({
    ...DEFAULT_SERVER_SETTINGS,
    autoPilotFailover: failover,
    director2: { ...DEFAULT_SERVER_SETTINGS.director2, voiceDirectorCall: true },
    textGenerationModelSelection: {
      instanceId: ProviderInstanceId.make("antigravity"),
      model: "gemini-4-neon",
    },
    providerInstances: {
      [ProviderInstanceId.make("local")]: {
        driver: ProviderDriverKind.make("claudeAgent"),
        displayName: "Local (Qwen4)",
        environment: [{ name: "ANTHROPIC_BASE_URL", value: baseUrl, sensitive: false }],
        enabled: true,
        config: {
          customModels: [{ slug: "qwen4-35b-a3b", name: "Qwen4 35B" }],
        },
      },
      [ProviderInstanceId.make("antigravity")]: {
        driver: ProviderDriverKind.make("antigravity"),
        displayName: "Antigravity",
        enabled: true,
        config: {
          customModels: [{ slug: "gemini-4-neon", name: "Gemini 4 Neon" }],
        },
      },
    },
  });

const makeHarness = (input: {
  readonly llmRespond: VoiceDirectorLlm.VoiceDirectorLlm["Service"]["respond"];
  readonly baseUrl?: string;
  readonly failover?: boolean;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly shellInstance?: string;
  readonly initialAgents?: ReadonlyArray<WorkspaceAgent>;
  readonly launchFails?: boolean;
}) => {
  const savedAgents = new Map<string, WorkspaceAgent>(
    (input.initialAgents ?? []).map((agent) => [agent.profile.id, agent]),
  );
  const launchedCalls: Array<ThreadLaunch.ThreadLaunchInput> = [];
  const sentCalls: Array<ThreadManagement.ThreadManagementSendInput> = [];
  const tracked: Array<VoiceWorkReports.VoiceWorkRequest> = [];

  const agentsLayer = Layer.succeed(AgentWorkspace.AgentWorkspace, {
    list: Effect.sync(() => [...savedAgents.values()]),
    read: (id: string) =>
      Effect.sync(() => savedAgents.get(id)).pipe(
        Effect.flatMap((found) => (found ? Effect.succeed(found) : Effect.die(`missing ${id}`))),
      ),
    save: (req: Parameters<AgentWorkspace.AgentWorkspace["Service"]["save"]>[0]) =>
      Effect.sync(() => {
        const next: WorkspaceAgent = {
          ...req.agent,
          revision: req.expectedRevision + 1,
        };
        savedAgents.set(next.profile.id, next);
        return next;
      }),
    remove: () => Effect.die("unused"),
    appendMemory: () => Effect.die("unused"),
  } as unknown as AgentWorkspace.AgentWorkspace["Service"]);

  const projectLayer = Layer.succeed(ProjectService.ProjectService, {
    listShells: () =>
      Effect.succeed([
        {
          id: ProjectId.make("proj-main"),
          title: "Workbench",
          workspaceRoot: "/tmp/workbench",
        },
      ]),
  } as unknown as ProjectService.ProjectService["Service"]);

  const launchLayer = Layer.succeed(ThreadLaunch.ThreadLaunchService, {
    launch: (req: ThreadLaunch.ThreadLaunchInput) =>
      Effect.sync(() => {
        launchedCalls.push(req);
        if (input.launchFails) throw new Error("no room for another thread");
        return {
          threadId: req.threadId ?? ThreadId.make("voice:launched"),
          projectId: req.projectId,
          created: true,
          initialMessageSent: Boolean(req.initialMessage),
        };
      }),
  } as unknown as ThreadLaunch.ThreadLaunchService["Service"]);

  const threadMgmtLayer = Layer.succeed(ThreadManagement.ThreadManagementService, {
    getThreadShell: (threadId: ThreadId) =>
      Effect.succeed({
        id: threadId,
        activeRunId: null,
        providerInstanceId: input.shellInstance ?? "local",
        modelSelection: { instanceId: input.shellInstance ?? "local", model: "qwen4-35b-a3b" },
        projectId: ProjectId.make("proj-main"),
      }),
    sendToThread: (req: ThreadManagement.ThreadManagementSendInput) =>
      Effect.sync(() => {
        sentCalls.push(req);
        return {
          threadId: req.threadId,
          messageId: req.messageId,
          run: { id: `run-for-${req.messageId}` },
        };
      }),
  } as unknown as ThreadManagement.ThreadManagementService["Service"]);

  const llmLayer = Layer.succeed(VoiceDirectorLlm.VoiceDirectorLlm, {
    respond: input.llmRespond,
  });

  const settingsLayer = makeSettingsLayer(input.baseUrl, input.failover);
  const directorStoreLayer = DirectorStore.layer.pipe(
    Layer.provide(SqlitePersistenceMemory),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(agentsLayer),
    Layer.provide(settingsLayer),
  );

  const toolsLayer = VoiceDirectorTools.layer.pipe(
    Layer.provideMerge(directorStoreLayer),
    Layer.provide(agentsLayer),
    Layer.provide(settingsLayer),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(projectLayer),
    Layer.provide(launchLayer),
    Layer.provide(threadMgmtLayer),
    Layer.provide(llmLayer),
    Layer.provide(
      Layer.mock(VoiceWorkReports.VoiceWorkReports)({
        switchedOn: Effect.succeed(false),
        take: () => Effect.succeed({ results: [], more: 0 }),
        track: (request) => Effect.sync(() => void tracked.push(request)),
      }),
    ),
    Layer.provide(
      input.providers
        ? Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed(input.providers),
          })
        : Layer.empty,
    ),
  );

  return {
    layer: toolsLayer,
    savedAgents,
    launchedCalls,
    sentCalls,
    tracked,
  };
};

describe("VoiceDirectorLlm execute parsing", () => {
  it("parses valid autonomous execute payloads cleanly", () => {
    const parsed = VoiceDirectorLlm.parseVoiceDirectorLlmOutput(
      JSON.stringify({
        kind: "execute",
        speech: "I'm spinning up a session on local Qwen4 to investigate the mobile reconnect bug.",
        execution: {
          action: "launch_session",
          title: "Debug mobile reconnect",
          message: "Investigate why mobile voice reconnect stalls and propose a fix.",
          projectId: "proj-main",
          modelHint: "local Qwen4",
        },
      }),
    );
    assert.deepStrictEqual(parsed, {
      kind: "execute",
      speech: "I'm spinning up a session on local Qwen4 to investigate the mobile reconnect bug.",
      execution: {
        action: "launch_session",
        title: "Debug mobile reconnect",
        message: "Investigate why mobile voice reconnect stalls and propose a fix.",
        projectId: "proj-main",
        modelHint: "local Qwen4",
      },
    });
  });

  it("rejects malformed execute payloads without salvaging broken actions", () => {
    const bad = VoiceDirectorLlm.parseVoiceDirectorLlmOutput(
      JSON.stringify({
        kind: "execute",
        speech: "Launching now.",
        execution: { action: "launch_session", title: "Missing message" },
      }),
    );
    assert.strictEqual(bad, null);
  });
});

describe("VoiceDirector autonomous orchestration", () => {
  it.effect(
    "launches a new coding session with resolved model selection and open_thread chip",
    () => {
      let seenUtterance = "";
      const harness = makeHarness({
        llmRespond: (input) => {
          seenUtterance = input.utterance;
          return Effect.succeed({
            kind: "execute",
            speech: "I opened a new session on local Qwen4 to switch the Codex fallback.",
            execution: {
              action: "launch_session",
              title: "Switch Codex fallback",
              message: "Audit expired Codex lanes and route them to local Qwen4.",
              projectId: "proj-main",
              modelHint: "local Qwen4",
            },
          });
        },
      });

      return Effect.gen(function* () {
        const tools = yield* VoiceDirectorTools.VoiceDirectorTools;
        yield* tools.turn({ callId: "call-auto-1", action: "start" });
        const reply = yield* tools.turn({
          callId: "call-auto-1",
          action: "utterance",
          text: "spin up a session on the local quen4 model to switch our codex fallback",
        });

        // Verifies automatic ASR typo normalization reached the LLM
        assert.strictEqual(
          seenUtterance,
          "spin up a session on the local Qwen4 model to switch our Codex fallback",
        );
        assert.strictEqual(reply.tool, "launch_session");
        assert.strictEqual(
          reply.speech,
          "I opened a new session on local Qwen4 to switch the Codex fallback.",
        );
        assert.strictEqual(harness.launchedCalls.length, 1);
        assert.strictEqual(harness.launchedCalls[0]!.title, "Switch Codex fallback");
        assert.strictEqual(harness.launchedCalls[0]!.projectId, ProjectId.make("proj-main"));
        assert.strictEqual(harness.launchedCalls[0]!.createdBy, "agent");
        assert.strictEqual(harness.launchedCalls[0]!.runtimeMode, "full-access");
        assert.deepStrictEqual(harness.launchedCalls[0]!.modelSelection, {
          instanceId: ProviderInstanceId.make("local"),
          model: "qwen4-35b-a3b",
        });
        assert.strictEqual(reply.actions?.[0]?.kind, "open_thread");
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("creates a new specialist agent and launches its bound primary thread", () => {
    const harness = makeHarness({
      llmRespond: () =>
        Effect.succeed({
          kind: "execute",
          speech: "I created the QA Reviewer agent and started it checking PR 417.",
          execution: {
            action: "create_agent",
            name: "QA Reviewer",
            description: "Reviews pull requests for regressions",
            instructions: "Check tests, edge cases, and mobile voice flows.",
            initialTask: "Review PR 417 and summarize any risks.",
          },
        }),
    });

    return Effect.gen(function* () {
      const tools = yield* VoiceDirectorTools.VoiceDirectorTools;
      yield* tools.turn({ callId: "call-auto-2", action: "start" });
      const reply = yield* tools.turn({
        callId: "call-auto-2",
        action: "utterance",
        text: "create a QA Reviewer agent to check PR 417",
      });

      assert.strictEqual(reply.tool, "create_agent");
      assert.strictEqual(harness.savedAgents.size, 1);
      const [created] = [...harness.savedAgents.values()];
      assert.strictEqual(created!.profile.name, "QA Reviewer");
      assert.deepStrictEqual(created!.profile.modelSelection, {
        instanceId: ProviderInstanceId.make("local"),
        model: "qwen4-35b-a3b",
      });
      assert.strictEqual(harness.launchedCalls.length, 1);
      assert.deepStrictEqual(
        harness.launchedCalls[0]!.modelSelection,
        created!.profile.modelSelection,
      );
      assert.strictEqual(harness.launchedCalls[0]!.createdBy, "agent");
      assert.strictEqual(created!.primaryThreadId, harness.launchedCalls[0]!.threadId);
      assert.strictEqual(reply.actions?.[0]?.kind, "open_thread");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("does not say a new agent is at work when its first task failed to start", () => {
    const harness = makeHarness({
      launchFails: true,
      llmRespond: () =>
        Effect.succeed({
          kind: "execute",
          speech: "I created the QA Reviewer agent and started it checking PR 417.",
          execution: {
            action: "create_agent",
            name: "QA Reviewer",
            description: "Reviews pull requests for regressions",
            instructions: "Check tests, edge cases, and mobile voice flows.",
            initialTask: "Review PR 417 and summarize any risks.",
          },
        }),
    });
    return Effect.gen(function* () {
      const tools = yield* VoiceDirectorTools.VoiceDirectorTools;
      yield* tools.turn({ callId: "call-no-start", action: "start" });
      const reply = yield* tools.turn({
        callId: "call-no-start",
        action: "utterance",
        text: "create a QA Reviewer agent to check PR 417",
      });
      assert.strictEqual(harness.launchedCalls.length, 1);
      assert.strictEqual(harness.savedAgents.size, 1);
      assert.strictEqual(
        reply.speech,
        "I created the QA Reviewer agent, but its first task didn't start. Ask me to give it that task again.",
      );
      assert.isEmpty(reply.actions ?? []);
    }).pipe(Effect.provide(harness.layer));
  });

  const provider = (id: string): ServerProvider => ({
    instanceId: ProviderInstanceId.make(id),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: id,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-08T12:00:00.000Z",
    slashCommands: [],
    skills: [],
    models: [{ slug: "qwen4-35b-a3b", name: "Qwen4", isCustom: true, capabilities: null }],
  });

  it.effect("starts a fresh local thread instead of inheriting the global paid default", () => {
    const harness = makeHarness({
      failover: true,
      providers: [provider("local")],
      llmRespond: () =>
        Effect.succeed({
          kind: "execute",
          speech: "Started.",
          execution: { action: "message_agent", message: "Check tests." },
        }),
    });
    return Effect.gen(function* () {
      const tools = yield* VoiceDirectorTools.VoiceDirectorTools;
      const callId = "call-fresh";
      yield* tools.turn({ callId, action: "start" });
      const reply = yield* tools.turn({
        callId,
        action: "utterance",
        text: "have the director review the failing tests",
      });
      assert.strictEqual(reply.tool, "message_agent");
      assert.strictEqual(harness.launchedCalls.length, 1);
      const [launch] = harness.launchedCalls;
      assert.strictEqual(launch?.createdBy, "agent");
      assert.strictEqual(launch?.reuseExistingThread, false);
      assert.strictEqual(launch?.modelSelection.instanceId, "local");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect.each([
    { reason: "a paid model hint", options: {}, modelHint: "Neon" },
    { reason: "a mixed hint", options: {}, modelHint: "local Qwen4 or Neon" },
    {
      reason: "a spoofed local provider",
      options: { baseUrl: "https://localhost.example.org" },
      modelHint: null,
    },
    { reason: "an unverified failover catalog", options: { failover: true }, modelHint: null },
    {
      reason: "an alternate account serving the same model",
      options: { failover: true, providers: [provider("local"), provider("paid")] },
      modelHint: null,
    },
    { reason: "an offline local model", options: { providers: [] }, modelHint: null },
  ])("refuses launch, creation and fallback dispatch for $reason", ({ options, modelHint }) => {
    let execution: VoiceDirectorLlm.VoiceDirectorAutonomousAction;
    const harness = makeHarness({
      ...options,
      llmRespond: () => Effect.succeed({ kind: "execute", speech: "Started.", execution }),
    });
    return Effect.gen(function* () {
      const tools = yield* VoiceDirectorTools.VoiceDirectorTools;
      const callId = "call-block";
      yield* tools.turn({ callId, action: "start" });
      for (const action of [
        { action: "launch_session", title: "Audit", message: "Check tests.", modelHint },
        {
          action: "create_agent",
          name: "QA",
          description: "Review",
          instructions: "Test",
          initialTask: "Check tests.",
          modelHint,
        },
        { action: "message_agent", message: "Check tests.", modelHint },
      ] as const) {
        execution = action;
        const reply = yield* tools.turn({
          callId,
          action: "utterance",
          text:
            action.action === "launch_session"
              ? "spin up a session to review tests"
              : action.action === "create_agent"
                ? "create a QA agent to check tests"
                : "have the director review the failing tests",
        });
        assert.strictEqual(reply.tool, "needs_screen", reply.speech);
        assert.include(reply.speech, "local-only");
      }
      assert.strictEqual(harness.savedAgents.size, 0);
      assert.strictEqual(harness.launchedCalls.length, 0);
      assert.strictEqual(harness.sentCalls.length, 0);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect.each(["local", "antigravity"])(
    "checks the %s primary thread before sending",
    (shellInstance) => {
      const directorAgent: WorkspaceAgent = {
        profile: {
          id: "director",
          name: "Director",
          description: "Autonomous Chief of Staff",
          instructions: "Coordinate lanes.",
          color: "#3b82f6",
          pinned: true,
          projectKey: "",
          runtimeMode: "inherit",
          modelSelection: null,
          blockedToolGroups: [],
        },
        revision: 1,
        archive: null,
        memories: [],
        primaryThreadId: ThreadId.make("agent:director"),
        recovery: {
          disposition: "ready",
          summary: "",
          blockers: [],
          verifiedAt: null,
          evidence: [],
        },
        updatedAt: "2026-12-08T00:00:00.000Z",
      };

      const harness = makeHarness({
        shellInstance,
        initialAgents: [directorAgent],
        llmRespond: () =>
          Effect.succeed({
            kind: "execute",
            speech: "I told the Director to audit every stalled lane and kick off fixes.",
            execution: {
              action: "message_agent",
              agentId: "director",
              message: "Audit all stalled lanes and spawn sub-sessions to resolve them.",
            },
          }),
      });

      return Effect.gen(function* () {
        const tools = yield* VoiceDirectorTools.VoiceDirectorTools;
        yield* tools.turn({ callId: "call-auto-3", action: "start" });
        const reply = yield* tools.turn({
          callId: "call-auto-3",
          action: "utterance",
          text: "have the director audit every stalled lane and kick off fixes",
        });

        if (shellInstance !== "local") {
          assert.strictEqual(reply.tool, "needs_screen", reply.speech);
          assert.strictEqual(harness.sentCalls.length, 0);
          assert.strictEqual(harness.launchedCalls.length, 0);
          return;
        }
        assert.strictEqual(reply.tool, "message_agent");
        assert.strictEqual(harness.sentCalls.length, 1);
        assert.strictEqual(harness.sentCalls[0]!.createdBy, "agent");
        assert.strictEqual(harness.sentCalls[0]!.mode, "queue");
        assert.strictEqual(harness.sentCalls[0]!.modelSelection?.instanceId, "local");
        assert.strictEqual(harness.sentCalls[0]!.threadId, ThreadId.make("agent:director"));
        assert.strictEqual(
          harness.sentCalls[0]!.text,
          "Audit all stalled lanes and spawn sub-sessions to resolve them.",
        );
        // The run that answers this message, not one already ahead of it in the thread.
        assert.strictEqual(harness.tracked[0]?.runId, `run-for-${harness.sentCalls[0]!.messageId}`);
        assert.strictEqual(reply.actions?.[0]?.kind, "open_thread");
      }).pipe(Effect.provide(harness.layer));
    },
  );
  it.effect(
    "blocks unpinned delegation and hard stops but permits completion acknowledgements",
    () => {
      let mode: "delegate" | "answer_safe" | "answer_hard_stop" | "unsafe_launch" = "delegate";
      let safeItemId = "" as DirectorItem["id"];
      let allowItemId = "" as DirectorItem["id"];

      const harness = makeHarness({
        llmRespond: () => {
          if (mode === "delegate") {
            return Effect.succeed({
              kind: "execute",
              speech: "I handed that routing decision to the Director.",
              execution: {
                action: "delegate_item",
                itemId: safeItemId,
                note: "Pick the fastest local fallback.",
              },
            });
          }
          if (mode === "answer_safe") {
            return Effect.succeed({
              kind: "execute",
              speech: "Done, I told the lane to retry on local Qwen4.",
              execution: {
                action: "answer_item",
                itemId: safeItemId,
                decision: "approve",
                note: "Use local Qwen4.",
              },
            });
          }
          if (mode === "answer_hard_stop") {
            return Effect.succeed({
              kind: "execute",
              speech: "Approved sending the client email.",
              execution: {
                action: "answer_item",
                itemId: allowItemId,
                decision: "approve",
                note: "Go ahead and send it.",
              },
            });
          }
          return Effect.succeed({
            kind: "execute",
            speech: "Launching a session to delete production data.",
            execution: {
              action: "launch_session",
              title: "Clean up database",
              message: "Delete all production customer records.",
            },
          });
        },
      });

      return Effect.gen(function* () {
        const store = yield* DirectorStore.DirectorStore;
        const tools = yield* VoiceDirectorTools.VoiceDirectorTools;

        yield* store.command(
          {
            _tag: "item.create",
            title: "Pick fallback model for nightly triage",
            spec: "Choose between local Qwen4 and Neon.",
            priority: "normal",
          },
          "director",
        );
        yield* store.command(
          {
            _tag: "item.create",
            title: "Send client invoice email",
            spec: "Email the client.",
            priority: "normal",
          },
          "director",
        );

        const seededBoard = yield* store.board;
        safeItemId = seededBoard.items.find((entry) =>
          entry.title.includes("Pick fallback model"),
        )!.id;
        allowItemId = seededBoard.items.find((entry) =>
          entry.title.includes("Send client invoice"),
        )!.id;

        yield* store.escalate({
          itemId: safeItemId,
          question: "Confirm local Qwen4?",
          kind: "confirm_done",
          actor: "director",
        });
        yield* tools.turn({ callId: "call-auto-4", action: "start" });

        // 1. Delegate non-hard-stop item
        mode = "delegate";
        const delegateReply = yield* tools.turn({
          callId: "call-auto-4",
          action: "utterance",
          text: "you decide the fallback model",
        });
        assert.strictEqual(delegateReply.tool, "needs_screen");
        const afterDelegate = yield* store.board;
        assert.strictEqual(
          afterDelegate.items.find((entry) => entry.id === safeItemId)?.state,
          "needs_owner",
        );

        // 2. Answer non-hard-stop item
        mode = "answer_safe";
        const answerReply = yield* tools.turn({
          callId: "call-auto-4",
          action: "utterance",
          text: "go with local Qwen4",
        });
        assert.strictEqual(answerReply.tool, "answer_item");

        assert.strictEqual(
          (yield* store.board).items.find((entry) => entry.id === safeItemId)?.state,
          "done",
        );

        yield* store.escalate({
          itemId: allowItemId,
          question: "May I send the invoice email to the client?",
          kind: "allow",
          actor: "director",
        });

        // 3. Hard-stop allow item MUST be blocked and routed to screen
        mode = "answer_hard_stop";
        const hardStopReply = yield* tools.turn({
          callId: "call-auto-4",
          action: "utterance",
          text: "just handle that pending item",
        });
        assert.strictEqual(hardStopReply.tool, "needs_screen");
        const afterHardStop = yield* store.board;
        assert.strictEqual(
          afterHardStop.items.find((entry) => entry.id === allowItemId)?.state,
          "needs_owner",
        );

        // 4. Unsafe launch_session (delete data) MUST be blocked and never launch
        mode = "unsafe_launch";
        const unsafeReply = yield* tools.turn({
          callId: "call-auto-4",
          action: "utterance",
          text: "run the cleanup job now",
        });
        assert.strictEqual(unsafeReply.tool, "needs_screen");
        assert.strictEqual(harness.launchedCalls.length, 0);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("reads an order back after a restart instead of running it a second time", () => {
    const text = "Director, start a session on the reconnect bug";
    const harness = makeHarness({
      llmRespond: () =>
        Effect.succeed({
          kind: "execute",
          speech: "I started a session on the reconnect bug.",
          execution: {
            action: "launch_session",
            title: "Reconnect bug",
            message: "Find out why the reconnect stalls.",
            projectId: "proj-main",
          },
        }),
    });
    const live: VoiceDirectorTools.LiveReply = {
      say: () => Effect.void,
      said: () => "",
      gone: Effect.never,
      isGone: () => false,
      expectReply: Effect.void,
      acknowledged: () => false,
    };
    const callId = "call-restarted";
    const order = { callId, action: "utterance", text, turnId: "turn-0001" } as const;
    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const tools = yield* VoiceDirectorTools.VoiceDirectorTools;
        yield* tools.turn({ callId, action: "start" });
        yield* tools.turn(order, live);
      }).pipe(Effect.provide(harness.layer));
      assert.strictEqual(harness.launchedCalls.length, 1);

      // The answer never arrived, and the client asks the new server again.
      yield* Effect.gen(function* () {
        const tools = yield* VoiceDirectorTools.VoiceDirectorTools;
        const reply = yield* tools.turn({ ...order, againAfterMs: 20_000 }, live);
        assert.include(
          reply.speech,
          'I may already have done that. Do you want me to act on "start a session',
        );
        assert.strictEqual(harness.launchedCalls.length, 1);

        // A yes to what was just read back runs it, once.
        yield* tools.turn({ callId, action: "utterance", text: "yes" }, live);
        assert.strictEqual(harness.launchedCalls.length, 2);
        yield* tools.turn({ callId, action: "utterance", text: "yes" }, live);
        assert.strictEqual(harness.launchedCalls.length, 2);
      }).pipe(Effect.provide(harness.layer));
    });
  });
});
