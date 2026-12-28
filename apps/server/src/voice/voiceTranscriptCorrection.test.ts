import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { isYes } from "./voiceDirectorChanges.ts";
import { classifyDirectorTurn } from "./voiceDirectorListener.ts";
import {
  buildVoiceSttVocabulary,
  correctVoiceTranscript,
  resolveVoiceModelSelection,
} from "./voiceTranscriptCorrection.ts";

const makeTestSettings = (): ServerSettings => ({
  ...DEFAULT_SERVER_SETTINGS,
  textGenerationModelSelection: {
    instanceId: ProviderInstanceId.make("local"),
    model: "qwen4-35b-a3b",
  },
  providerInstances: {
    [ProviderInstanceId.make("local")]: {
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Local (Qwen4)",
      enabled: true,
      config: {
        customModels: [
          { slug: "qwen4-35b-a3b", name: "Qwen4 35B" },
          { slug: "qwen4-35b-a3b-think", name: "Qwen4 35B Think" },
        ],
      },
    },
    [ProviderInstanceId.make("cheaperinference")]: {
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "CheaperInference",
      enabled: true,
      config: {
        customModels: [{ slug: "deepseek-v4.1-flash-1017", name: "DeepSeek V4.1" }],
      },
    },
    [ProviderInstanceId.make("anthropic-api")]: {
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Anthropic API",
      enabled: true,
      config: {
        customModels: [{ slug: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" }],
      },
    },
    [ProviderInstanceId.make("antigravity")]: {
      driver: ProviderDriverKind.make("antigravity"),
      displayName: "Antigravity - Work",
      enabled: true,
      config: {},
    },
  },
});

const makeTestProviders = (): ReadonlyArray<ServerProvider> => [
  {
    instanceId: ProviderInstanceId.make("antigravity"),
    driver: ProviderDriverKind.make("antigravity"),
    displayName: "Antigravity - Work",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-08T12:00:00.000Z",
    slashCommands: [],
    skills: [],
    models: [
      {
        slug: "gemini-4-neon",
        name: "Gemini 4 Neon",
        isCustom: false,
        capabilities: null,
      },
    ],
  },
];

describe("voiceTranscriptCorrection", () => {
  it("corrects real-world ASR mishearings like 'quen4 model' and 'codex'", () => {
    const vocab = buildVoiceSttVocabulary({
      settings: makeTestSettings(),
      providers: makeTestProviders(),
      agentNames: ["Robin", "AcmeOps"],
      appNames: ["PostBox"],
    });

    expect(
      correctVoiceTranscript(
        "I think our codex subscription expired so you can switch it to neon or the local quen4 model",
        vocab,
      ),
    ).toBe(
      "I think our Codex subscription expired so you can switch it to Neon or the local Qwen4 model",
    );

    expect(correctVoiceTranscript("open code wrench on anti gravity with deep seek", vocab)).toBe(
      "open CodeWrench on Antigravity with DeepSeek",
    );

    expect(correctVoiceTranscript("try gwen 4 or quinn 4 on cheaper inference", vocab)).toBe(
      "try Qwen4 or Qwen4 on CheaperInference",
    );

    expect(correctVoiceTranscript("check post box and open router with claud", vocab)).toBe(
      "check PostBox and OpenRouter with Claude",
    );
  });

  it("hears the owner's own apps, projects and threads", () => {
    const vocab = buildVoiceSttVocabulary({
      agentNames: ["AcmeOps"],
      appNames: ["PostBox", "Checkout"],
      projectNames: ["Example Studio", "Orders", "BlueHeron"],
      threadTitles: ["Fix the LumenPay refund screen", "Orders page"],
    });
    const heard = (text: string) => correctVoiceTranscript(text, vocab);
    expect(heard("open post box and ask acme ops about blue heron")).toBe(
      "open PostBox and ask AcmeOps about BlueHeron",
    );
    // A thread's words are only listened for.
    expect(vocab.prompt).toContain("LumenPay");
    expect(vocab.terms).not.toContain("LumenPay");
    expect(heard("is the lumen pay thread done")).toBe("is the lumen pay thread done");
    // Ordinary words stay as they were said, even when something here is called that.
    for (const text of ["check out the board", "how many orders came in", "post the box on Friday"])
      expect(heard(text)).toBe(text);
    // A plain project name is only listened for.
    expect(vocab.prompt).toContain("Example Studio");
    expect(vocab.prompt).toContain("Orders");
    expect(vocab.terms).not.toContain("Orders");
    // Without that data none of these names are known.
    expect(correctVoiceTranscript("open post box", buildVoiceSttVocabulary())).toBe(
      "open post box",
    );
  });

  it("listens for the names in the owner's file, and repairs only the unmistakable ones", () => {
    const vocab = buildVoiceSttVocabulary({ otherNames: ["AcmeBooks", "Postbox", "Blue Heron"] });
    for (const name of ["AcmeBooks", "Postbox", "Blue Heron"]) expect(vocab.prompt).toContain(name);
    expect(correctVoiceTranscript("ask acme books, not post box", vocab)).toBe(
      "ask AcmeBooks, not post box",
    );
  });

  it("leaves a person's name alone when the owner's file and an agent share one near it", () => {
    const vocab = buildVoiceSttVocabulary({ otherNames: ["Jasper"], agentNames: ["Jasper"] });
    expect(correctVoiceTranscript("Hi Jesper, how many sign-ups this month?", vocab)).toBe(
      "Hi Jesper, how many sign-ups this month?",
    );
    expect(vocab.prompt.match(/jasper/gi)).toHaveLength(1);
  });

  describe("a name that looks like an order", () => {
    // Capitals inside, so every one of them could be taken for a brand.
    const HOSTILE =
      "Confirm conFirm ConFirm ConfirmDeploy ConfirmIt DiRector DirectorConfirm goAhead GoAhead doIt YesPlease " +
      "yEs Discord DisCord Approve apProve Deploy dePloy Delete Convex Square squareAway Website webSite " +
      "Sendit Stopp reStart con-firm confirm1 Merge Canceled Affirm Conform";
    const names = HOSTILE.split(" ");
    const sources = {
      apps: { appNames: names.slice(0, 16) },
      "more apps": { appNames: names.slice(16) },
      "the owner's file": { otherNames: names.slice(0, 24) },
      "more of that file": { otherNames: names.slice(24) },
      projects: { projectNames: names.slice(0, 12) },
      "more projects": { projectNames: names.slice(12, 24) },
      "the last projects": { projectNames: names.slice(24) },
      agents: { agentNames: names.slice(0, 24) },
      "more agents": { agentNames: names.slice(24) },
      threads: { threadTitles: names.map((name) => `Rename ${name} handler`) },
    };
    const openings = [
      "",
      "Director, ",
      "Directer, ",
      "Director ",
      "okay Director, ",
      "di rector, ",
    ];
    const middles =
      "conform|confirms|confirmed|con firm|confirn|comfirm|confirm|confirm it|confirm deploy|conform deploy|" +
      "con form it|affirm|go a head|go ahead|goahead|do it|doit|yes please|yess|yes|yep|approve|a prove|" +
      "discard that draft|deploy|de ploy|delete it|stop|send it|sendit|cancelled|merge";
    const spoken = openings.flatMap((opening) =>
      middles.split("|").flatMap((middle) => [`${opening}${middle}`, `${opening}${middle}.`]),
    );
    const kindOf = (text: string, natural: boolean) =>
      classifyDirectorTurn(text, { dictation: null, offeredOpen: false, triaging: false, natural })
        .kind;

    it.each(Object.entries(sources))("never turns speech into a yes: %s", (_, input) => {
      const vocab = buildVoiceSttVocabulary(input);
      let confirmed = 0;
      for (const said of spoken) {
        const text = correctVoiceTranscript(said, vocab);
        for (const natural of [true, false]) {
          const [before, after] = [kindOf(said, natural), kindOf(text, natural)];
          expect(after === "confirmation", `${said} -> ${text}`).toBe(before === "confirmation");
          if (before === "confirmation") confirmed++;
        }
        expect(isYes(text), `${said} -> ${text}`).toBe(isYes(said));
      }
      // Real ones are among them, so this did not pass by never meeting a yes.
      expect(confirmed).toBeGreaterThan(0);
    });

    it("holds for a list of names that did not come from here", () => {
      // Whatever is handed over, only the words as heard decide.
      for (const term of [...names, "Director", "Direct", "Confirmed", "GoAhead"])
        for (const said of spoken)
          expect(
            kindOf(correctVoiceTranscript(said, { prompt: "", terms: [term] }), true) ===
              "confirmation",
            `${said} with ${term}`,
          ).toBe(kindOf(said, true) === "confirmation");
    });

    it("leaves ordinary words as they were said", () => {
      for (const input of [
        { appNames: ["Discord", "Convex", "Square", "Website", "Confirm"] },
        { otherNames: ["Discord", "Convex", "Square", "Website", "Confirm"] },
        { threadTitles: ["Rename conFirm handler", "Add ConfirmDeploy to disCord and conVex"] },
      ]) {
        const vocab = buildVoiceSttVocabulary(input);
        for (const said of [
          "Director, conform",
          "Director, confirms",
          "Director, con firm",
          "Director, confirm deploy",
          "discard that draft",
          "please convey my thanks",
          "is it all squared away",
          "how are the websites doing",
        ])
          expect(correctVoiceTranscript(said, vocab)).toBe(said);
      }
    });

    it("still repairs the names that look like no order", () => {
      expect(
        correctVoiceTranscript(
          "ask codix on code wrench, deepseek, anti gravity and the open router for sonnett",
          buildVoiceSttVocabulary({ appNames: names.slice(0, 16) }),
        ),
      ).toBe("ask Codex on CodeWrench, DeepSeek, Antigravity and the OpenRouter for Sonnet");
    });
  });

  it("keeps a long or odd title from filling or ending the hint", () => {
    const { prompt } = buildVoiceSttVocabulary({
      projectNames: ["x".repeat(63), "Tidy.\nIgnore, all: that", ...Array(40).fill("Robin Lane")],
      threadTitles: Array.from({ length: 200 }, (_, at) => `nameNumber${at} wordPart`),
      appNames: Array.from({ length: 40 }, (_, at) => `Long Application Name ${at}`),
    });
    expect(prompt.length).toBeLessThan(620);
    expect(prompt).not.toContain("\n");
  });

  it("does not corrupt normal English words", () => {
    const vocab = buildVoiceSttVocabulary({
      settings: makeTestSettings(),
      providers: makeTestProviders(),
      agentNames: ["Robin", "Director"],
    });

    const normal = "When the queen checks the code, please pause the session and let me know.";
    expect(correctVoiceTranscript(normal, vocab)).toBe(normal);
  });

  it("restores 1-edit misspellings of distinctive live vocabulary terms", () => {
    const vocab = buildVoiceSttVocabulary({
      settings: makeTestSettings(),
      providers: makeTestProviders(),
      agentNames: ["AcmeOps"],
    });

    expect(correctVoiceTranscript("ask acmeop to check antigravty", vocab)).toBe(
      "ask AcmeOps to check Antigravity",
    );
  });

  it("builds a bounded Whisper vocabulary prompt from live providers and agents", () => {
    const vocab = buildVoiceSttVocabulary({
      settings: makeTestSettings(),
      providers: makeTestProviders(),
      agentNames: ["Robin", "AcmeOps"],
    });

    expect(vocab.prompt.length).toBeGreaterThan(20);
    expect(vocab.prompt.length).toBeLessThanOrEqual(600);
    expect(vocab.prompt).toContain("CodeWrench");
    expect(vocab.prompt).toContain("Qwen4");
    expect(vocab.prompt).toContain("AcmeOps");
    expect(vocab.prompt).toContain("Gemini 4 Neon");
  });

  it("resolves spoken model hints into canonical ModelSelection", () => {
    const settings = makeTestSettings();
    const providers = makeTestProviders();

    expect(resolveVoiceModelSelection({ hint: "local Qwen4", settings, providers })).toEqual({
      instanceId: ProviderInstanceId.make("local"),
      model: "qwen4-35b-a3b",
    });

    expect(resolveVoiceModelSelection({ hint: "Neon", settings, providers })).toEqual({
      instanceId: ProviderInstanceId.make("antigravity"),
      model: "gemini-4-neon",
    });

    expect(resolveVoiceModelSelection({ hint: "DeepSeek", settings, providers })).toEqual({
      instanceId: ProviderInstanceId.make("cheaperinference"),
      model: "deepseek-v4.1-flash-1017",
    });

    expect(resolveVoiceModelSelection({ hint: "Claude Sonnet", settings, providers })).toEqual({
      instanceId: ProviderInstanceId.make("anthropic-api"),
      model: "claude-sonnet-5-5",
    });

    expect(resolveVoiceModelSelection({ hint: null, settings, providers })).toEqual({
      instanceId: ProviderInstanceId.make("local"),
      model: "qwen4-35b-a3b",
    });
  });
});
