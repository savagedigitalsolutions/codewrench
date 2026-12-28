import { expect, it, vi } from "vite-plus/test";
import { EnvironmentId, type HostComputerRequest } from "@t3tools/contracts";
import {
  beginEditorSession,
  correctionWords,
  editorIntent,
  spokenSaveName,
  verifiedSaveTranscript,
  type EditorDependencies,
} from "./localEditor.ts";
it("edits only exact unique lines and keeps dictated content literal", () => {
  const command = (text: string, expected = "") => editorIntent(text, "notepad.exe", expected);
  expect(command("Director, type Red, Blue, Green on separate lines.")).toMatchObject({
    text: "Red\nBlue\nGreen",
  });
  expect(command("Director, move green to the top", "Red\nBlue\nGreen")).toMatchObject({
    text: "Green\nRed\nBlue",
  });
  expect(command("Director change Blue to Navy", "Green\nRed\nBlue")).toMatchObject({
    text: "Green\nRed\nNavy",
  });
  expect(command("Director type exactly Move Green to the top")).toMatchObject({
    text: "Move Green to the top",
  });
  expect(command("Director undo that")).toMatchObject({ _tag: "undo_focused_edit" });
  expect(command("Stop")).toBe("stop");
  expect(command("Director change Blue to Navy", "Blue\nblue")).toBeNull();
  expect(command("Director type exactly hey", "old")).toBeNull();
  expect(command("Team Inbox, Director, change Blue to Navy", "Blue")).toBeNull();
  expect(command("Change Blue to Navy", "Blue")).toBeNull();
  expect(command("Director send this file")).toBeNull();
});

it("accepts a pause after the exact wake word without guessing similar words", () => {
  const parse = (raw: string) => editorIntent(raw, "com.apple.TextEdit", "Red\nBlue\nGreen");
  expect(parse("Director. Move green to the top.")).toMatchObject({ text: "Green\nRed\nBlue" });
  expect(parse("Director. Stop.")).toBe("stop");
  expect(parse("Director change Blue to Navy")).toMatchObject({ text: "Red\nNavy\nGreen" });
  for (const prefix of [
    "The Director.",
    "Director.example",
    "Direct or",
    "Director said",
    "Team Inbox, Director.",
  ])
    expect(parse(prefix + " Move green to the top.")).toBeNull();
});

it("stops on incidental stop wording and handles pauses only at known command boundaries", () => {
  const parse = (raw: string, initial = "Red\nBlue\nGreen") =>
    editorIntent(raw, "notepad.exe", initial);
  expect(parse("Stop it.")).toBe("stop");
  expect(parse("Director. Stop it!")).toBe("stop");
  expect(parse("Director. Change. Blue to Navy.")).toMatchObject({ text: "Red\nNavy\nGreen" });
  expect(parse("Director. Move. Green to the top.")).toMatchObject({ text: "Green\nRed\nBlue" });
  expect(parse("Director. Type exactly. Move. Green to the top", "")).toMatchObject({
    text: "Move. Green to the top",
  });
  expect(parse("Type exactly. April.", "")).toBeNull();
  expect(parse("Director. It says change. Blue to Navy.")).toBeNull();
  expect(parse("Director stop it and change Blue to Navy")).toBe("stop");
});

it("rejects reported speech and uncertain literal endings", () => {
  for (const raw of [
    "Director type exactly Hello...",
    'Director type exactly "River".',
    "Director. Type exactly. Hello!",
    "Director type exactly Hello?",
    "Director type exactly She said move Green to the top",
    "Director type exactly “Change Blue to Navy”",
    "Director change Blue to Navy he said",
    "Director change Blue to Green to Navy",
  ])
    expect(editorIntent(raw, "notepad.exe", raw.includes("change Blue") ? "Blue" : "")).toBeNull();
  expect(editorIntent("Director type exactly Hello, World.", "notepad.exe", "")).toMatchObject({
    text: "Hello, World",
  });
});

const seed = "Director type Red, Blue, Green on separate lines";
async function session(
  options: Pick<EditorDependencies, "followUps" | "workflow" | "vocabulary" | "monotonicNow"> = {},
) {
  const appId = "notepad.exe";
  const field = { target: "pinned", text: "" };
  const state = { now: 0, writes: 0, decline: false };
  const helper = {
    os: "windows",
    request: async ({ op }: { op: string }) =>
      op === "frontmost"
        ? { app: { id: appId, pid: 55, name: "Editor" }, title: "Draft", elevated: false }
        : { ...field },
  } as EditorDependencies["helper"];
  let previous = "";
  const controller = {
    handleLocal: async (_context: unknown, { action }: HostComputerRequest) => {
      if (action._tag === "start_session")
        return { result: { _tag: "session", state: "active", yours: true } };
      state.writes++;
      if (state.decline) return { result: { _tag: "refused" } };
      if (action._tag === "replace_focused_text") {
        previous = field.text;
        field.text = action.text;
      } else if (action._tag === "undo_focused_edit") field.text = previous;
      return { result: { _tag: "done" } };
    },
  } as EditorDependencies["controller"];
  const edit = await beginEditorSession({
    identity: {
      environmentId: EnvironmentId.make("environment-test"),
      deviceId: "device",
      ownerId: "owner",
    },
    helper,
    controller,
    appId,
    pid: 55,
    current: () => true,
    id: () => "test",
    now: () => state.now,
    ...options,
  });
  return { edit, state, field };
}

it("allows one opt-in correction per successful directed edit", async () => {
  const off = await session();
  await off.edit(seed);
  await off.edit("Actually, change Blue to Navy");
  expect(off.state.writes).toBe(1);
  const { edit, field, state } = await session({ followUps: true });
  await edit(seed);
  state.now += 4000;
  await edit("Actually, change Blue to Navy.");
  await edit("Actually, move Green to the top");
  expect(field.text).toBe("Red\nNavy\nGreen");
  await edit("Director change Red to Pink");
  await edit("Actually, move Green to the top.");
  expect(field.text).toBe("Green\nPink\nNavy");
});

it.each([
  "Change that to Navy.",
  "Actually, please change that to Navy",
  "Director. Actually, change that to Navy.",
  "Please change, that to Navy",
])("corrects only the latest replacement once with %s", async (speech) => {
  const { edit, field, state } = await session({ followUps: true });
  await edit(seed);
  await edit("Director change Red to Pink");
  await edit("Director, actually, please change Blue to Silver.");
  state.now = 7999;
  await edit(speech);
  expect(field.text).toBe("Pink\nNavy\nGreen");
  await edit("Actually change Navy to Black");
  expect(state.writes).toBe(4);
});

it.each([
  "Director type exactly That",
  "Director type Red, Blue on separate lines",
  "Director move Silver to the top",
  "Director change Blue to red",
  "Director change Purple to Silver",
  "Director undo that",
  "Director save note draft",
  "Team Inbox, change that to Navy",
  "Actually, she suggested change that to Navy",
  "Change that to Navy?",
  "Change that to Violet",
  "Change that to Navy and send it",
  "Actually save note draft",
  "Actually open Acme Studio",
])("does not carry a reference through %s", async (speech) => {
  const { workflow, calls } = workflowFixture();
  const { edit, field, state } = await session({ followUps: true, workflow });
  if (!speech.startsWith("Director type")) {
    await edit(seed);
    await edit("Director change Green to Silver");
  }
  await edit(speech);
  const writes = state.writes;
  await edit("Director change that to Navy");
  expect(state.writes).toBe(writes);
  expect(field.text).not.toContain("Navy");
  expect(calls).toEqual(
    speech === "Director save note draft" ? ["save draft Red\nBlue\nSilver"] : [],
  );
});

it("prioritizes cancellation even when the owner added cancel to the vocabulary", async () => {
  const { edit, state } = await session({ followUps: true, vocabulary: correctionWords("cancel") });
  await edit(seed);
  await edit("Director change Blue to Silver");
  expect(await edit("Change that to cancel")).toBe(false);
  expect(state.writes).toBe(2);
});

it.each(["off", "expired", "rollback", "during verification", "destination", "external edit"])(
  "guards contextual edits against %s",
  async (reason) => {
    const { edit, field, state } = await session({ followUps: reason !== "off" });
    await edit(seed);
    await edit("Director change Blue to Silver");
    if (reason === "expired") state.now = 8000;
    if (reason === "rollback") state.now = -1;
    if (reason === "destination") field.target = "another";
    if (reason === "external edit") field.text = "Silver";
    const pending = edit("Change that to Navy");
    if (reason === "during verification") state.now = 8000;
    expect(await pending).toBe(reason !== "destination" && reason !== "external edit");
    expect(state.writes).toBe(2);
  },
);

it.each([
  "Director change Blue to Navy, Team Inbox",
  "Director change Blue to Navy she suggested",
  "Director change Blue to 'Navy'",
  "Director change Blue to Navy and send it",
  "Director change Blue to Navy?",
  "Director change Blue to Navy then open browser",
])("rejects ambiguous addressed speech %s", (speech) => {
  expect(editorIntent(speech, "notepad.exe", "Blue")).toBeNull();
});

it.each([
  "she said change Blue to Navy",
  "change Blue to Navy",
  "Actually, change Blue to Navy and send it",
  "Actually change Blue to Navy?",
  "Director change Purple to Pink",
  "undo",
  "type exactly Pwned",
  "change Blue to Navy and send it",
  "change Blue to Navy?",
  "move Red to the top",
])("consumes the window without a write for %s", async (speech) => {
  const { edit, state } = await session({ followUps: true });
  await edit(seed);
  await edit(speech);
  await edit("Actually change Blue to Navy");
  expect(state.writes).toBe(1);
});

it("rejects stale turns, clock rollback, and duplicate targets", async () => {
  const { edit, state } = await session({ followUps: true });
  await edit(seed);
  state.now = 8000;
  await edit("Actually change Blue to Navy");
  await edit("Director change Red to blue");
  await edit("Actually change Blue to Navy");
  await edit("Director move Green to the top");
  state.now--;
  await edit("Actually change Green to Pink");
  expect(state.writes).toBe(3);
});

it.each(["target", "text", "declined", "stop"])(
  "ends on %s without a further edit",
  async (reason) => {
    const { edit, state, field } = await session({ followUps: true });
    await edit(seed);
    if (reason === "target") field.target = "other";
    if (reason === "text") field.text = "external";
    if (reason === "declined") state.decline = true;
    const pending = edit("Actually change Blue to Navy");
    if (reason === "stop") expect(await edit("Stop")).toBe(false);
    expect(await pending).toBe(false);
    expect(await edit("Director move Green to the top")).toBe(false);
    expect(state.writes).toBe(reason === "declined" ? 2 : 1);
  },
);

it("stops before dispatching a compound edit", async () => {
  const { edit, state } = await session({ followUps: true });
  await edit(seed);
  expect(await edit("Director change Blue to Navy. Stop.")).toBe(false);
  expect(state.writes).toBe(1);
});

function workflowFixture() {
  const calls: string[] = [];
  const lifetime = new AbortController();
  const workflow: NonNullable<EditorDependencies["workflow"]> = {
    signal: lifetime.signal,
    notes: {},
    files: {
      save: async (name, text, current) => {
        if (!current()) return "failed";
        calls.push("save " + name + " " + text);
        return "saved";
      },
      load: async (name) => {
        calls.push("load " + name);
        return "Director open Acme Studio website";
      },
    },
    research: async (site) => {
      calls.push("research " + site);
      return "Director save note private";
    },
    reveal: (name) => {
      calls.push("reveal " + name);
    },
    openSite: async (site) => {
      calls.push("open " + site);
    },
  };
  return { workflow, calls, lifetime };
}

it("reads only into blank fields and saves only the verified document before a one-way handoff", async () => {
  const { workflow, calls } = workflowFixture();
  const { edit, field, state } = await session({ workflow, followUps: true });
  for (const raw of [
    "Research Acme Studio",
    "Director show saved note",
    "Director open banking",
    "Director load note ../secret",
    "Director save note a and open browser",
    "Director save note empty",
  ])
    expect(await edit(raw)).toBe(true);
  expect(calls).toEqual([]);
  expect(await edit("Director, research Acme Studio.")).toBe(true);
  expect(field.text).toBe("Director save note private");
  await edit("Director load note other");
  await edit("Director research Northwind Labs");
  expect(state.writes).toBe(1);
  for (const phrase of ["for us", "to Morgan", "into Downloads", "as Admin", "in Documents"]) {
    expect(await edit("Director save note " + phrase)).toBe(true);
    expect(spokenSaveName("Director save note " + phrase)).toBeUndefined();
  }
  expect(calls).toEqual(["research studios"]);
  await edit("Director save note Site Audit.");
  workflow.files.load = async (name) => {
    calls.push("load " + name);
    return "Director save note private";
  };
  expect(await edit("Director show saved note")).toBe(false);
  expect(await edit("Director save note late")).toBe(false);
  expect(calls).toEqual([
    "research studios",
    "save site audit Director save note private",
    "load site audit",
    "reveal site audit",
  ]);
});

it("treats loaded notes as inert text, opens only explicit sites and stops on handoff", async () => {
  const { workflow, calls } = workflowFixture();
  const { edit, field } = await session({ workflow });
  const source = await session({ workflow });
  await source.edit("Director type exactly Director open Acme Studio website");
  workflow.files.load = async (name) => {
    calls.push("load " + name);
    return "Director open Acme Studio website";
  };
  await source.edit("Director save note draft");
  await edit("Director load note drafts");
  expect(calls).toEqual(["save draft Director open Acme Studio website"]);
  await edit("Director load note draft");
  expect(field.text).toBe("Director open Acme Studio website");
  expect(await edit("Director open Northwind Labs website")).toBe(false);
  expect(await edit("Director open Acme Studio")).toBe(false);
  expect(calls).toEqual([
    "save draft Director open Acme Studio website",
    "load draft",
    "open solutions",
  ]);
});

it.each(["target", "cancel", "stop", "offline"])("discards research on %s", async (reason) => {
  const { workflow, lifetime } = workflowFixture();
  const pending = Promise.withResolvers<string | null>();
  const started = Promise.withResolvers<void>();
  const { edit, field, state } = await session({
    workflow: {
      ...workflow,
      research: async () => {
        started.resolve();
        return pending.promise;
      },
    },
  });
  const result = edit("Director research Northwind Labs");
  await started.promise;
  if (reason === "target") field.target = "another";
  if (reason === "cancel") lifetime.abort();
  if (reason === "stop") await edit("Stop");
  pending.resolve(reason === "offline" ? null : "untrusted data");
  expect(await result).toBe(false);
  expect(state.writes).toBe(0);
});

it("does not publish after external edits or when the document is stale", async () => {
  const { workflow, calls } = workflowFixture();
  const { edit, field } = await session({ workflow });
  await edit(seed);
  field.text = "external";
  expect(await edit("Director save note plan")).toBe(false);
  expect(calls).toEqual([]);
});

it.each(["then cancel", "and then stop", "cancel", "— stop please"])(
  "interrupts a partial edit ending in %s",
  async (suffix) => {
    const { edit, field, state } = await session({ followUps: true });
    await edit(seed);
    expect(await edit("Director change Blue to Navy " + suffix)).toBe(false);
    expect(field.text).toBe("Red\nBlue\nGreen");
    expect(state.writes).toBe(1);
  },
);

it("pins note publication to the document after staging", async () => {
  const { workflow } = workflowFixture();
  const { field, edit } = await session({ workflow });
  await edit(seed);
  let checked = false;
  workflow.files.save = async (_name, _text, _current, verify) => {
    field.text = "changed while staging";
    checked = Boolean(verify);
    await verify?.();
    return "saved";
  };
  expect(await edit("Director save note draft")).toBe(false);
  expect(checked).toBe(true);
});

it("ignores a reported interruption but cancels a directed correction", async () => {
  const { edit, field, state } = await session({ followUps: true });
  expect(await edit("I told somebody to cancel the meeting.")).toBe(true);
  expect(await edit("I asked the director to stop.")).toBe(true);
  await edit(seed);
  expect(await edit("Actually, change Blue to Navy then cancel")).toBe(false);
  expect(state.writes).toBe(1);
  expect(field.text).toBe("Red\nBlue\nGreen");
});

it("matches wake-free substitutions against the owner's exact words", async () => {
  const vocab = correctionWords("violet, multi word, #invalid");
  expect(vocab.has("multi word")).toBe(false);
  const { edit, field } = await session({ followUps: true, vocabulary: vocab });
  await edit(seed);
  await edit("Actually change Blue to Navies");
  expect(field.text).toBe("Red\nBlue\nGreen");
  await edit("Director move Green to the top");
  await edit("Actually. Change Blue to Violet.");
  expect(field.text).toBe("Green\nRed\nViolet");
});

it("declines modified notes and forgets the receipt with the grant", async () => {
  const { workflow, calls } = workflowFixture();
  const a = await session({ workflow });
  await a.edit(seed);
  await a.edit("Director save note Paper");
  const fresh = await session({ workflow: { ...workflow, notes: {} } });
  expect(await fresh.edit("Director load note Paper")).toBe(true);
  expect(calls).toHaveLength(1);
  const b = await session({ workflow });
  await b.edit("Director load note Papers");
  expect(calls).toHaveLength(1);
  expect(await b.edit("Director load note Paper")).toBe(false);
  expect(b.state.writes).toBe(0);
});

it("accepts recognized pauses at known command boundaries without widening unsafe matches", async () => {
  expect(editorIntent("Director, please type exactly, River.", "notepad.exe", "")).toEqual({
    _tag: "replace_focused_text",
    appId: "notepad.exe",
    expected: "",
    text: "River",
  });
  expect(editorIntent('Director, please type exactly, "River".', "notepad.exe", "")).toBeNull();

  const { workflow, calls } = workflowFixture();
  const { edit } = await session({ workflow });
  await edit(seed);
  expect(await edit("Director, save note, Winter.")).toBe(true);
  expect(calls).toEqual(["save winter Red\nBlue\nGreen"]);

  expect(await edit("Director, save note, Winter and open browser.")).toBe(true);
  expect(calls).toEqual(["save winter Red\nBlue\nGreen"]);

  expect(await edit("Director, open Northwind Labs website, then cancel.")).toBe(false);
  expect(calls).toEqual(["save winter Red\nBlue\nGreen"]);

  const reload = await session({
    workflow: {
      ...workflow,
      files: {
        ...workflow.files,
        load: async (name) => {
          calls.push("load " + name);
          return "Red\nBlue\nGreen";
        },
      },
    },
  });
  expect(await reload.edit("Director. Load note, Winters.")).toBe(true);
  expect(calls).toEqual(["save winter Red\nBlue\nGreen"]);
  expect(await reload.edit("Director. Load note, Winter.")).toBe(true);
  expect(calls).toEqual(["save winter Red\nBlue\nGreen", "load winter"]);
  expect(reload.field.text).toBe("Red\nBlue\nGreen");

  const research = await session({ workflow });
  expect(await research.edit("Director, research, Acme Studio.")).toBe(true);
  const handoff = await session({ workflow });
  expect(await handoff.edit("Director. Open, Northwind Labs website.")).toBe(false);
  expect(calls).toEqual([
    "save winter Red\nBlue\nGreen",
    "load winter",
    "research studios",
    "open solutions",
  ]);
});

it("ignores reported or quoted stop/cancel phrases after Director or Actually", async () => {
  const { edit, field } = await session({ followUps: true });
  await edit(seed);
  for (const raw of [
    "Director, she said stop",
    "Director, he told me to cancel",
    "Actually, she asked to cancel",
    'Director, type exactly "cancel"',
    "Director.example stop",
  ]) {
    expect(await edit(raw)).toBe(true);
  }
  expect(await edit("Director move Green to the top")).toBe(true);
  expect(field.text).toBe("Green\nRed\nBlue");
  expect(await edit("Director stop, I said stop")).toBe(false);
});

it("keeps the session alive on note collisions and ignores reserved Windows note names", async () => {
  const { workflow, calls } = workflowFixture();
  const collisions: string[] = [];
  const taken = new Set(["alpha"]);
  const { edit } = await session({
    workflow: {
      ...workflow,
      onNoteExists: (name) => collisions.push(name),
      files: {
        ...workflow.files,
        save: async (name, text, current) => {
          if (!current()) return "failed";
          if (taken.has(name)) return "exists";
          taken.add(name);
          calls.push("save " + name + " " + text);
          return "saved";
        },
      },
    },
  });
  await edit(seed);
  for (const reserved of ["con", "PRN", "aux", "nul", "com1", "lpt9"]) {
    expect(await edit("Director save note " + reserved)).toBe(true);
  }
  expect(calls).toEqual([]);
  expect(await edit("Director save note alpha")).toBe(true);
  expect(collisions).toEqual(["alpha"]);
  expect(await edit("Director save note beta")).toBe(true);
  expect(calls).toEqual(["save beta Red\nBlue\nGreen"]);
});

it("uses monotonicNow for the correction window even if the wall clock steps backward", async () => {
  let mono = 10_000;
  const { edit, state, field } = await session({
    followUps: true,
    monotonicNow: () => mono,
  });
  await edit(seed);
  state.now -= 5_000;
  mono += 8_000;
  await edit("Actually change Blue to Navy");
  expect(field.text).toBe("Red\nBlue\nGreen");
  await edit("Director move Green to the top");
  state.now += 60_000;
  mono += 4_000;
  await edit("Actually change Blue to Navy");
  expect(field.text).toBe("Green\nRed\nNavy");
});

it("requires agreement on a spoken save without letting the verification pass issue commands", () => {
  const save = "Director, save note, see data.";
  expect(spokenSaveName(save)).toBe("see data");
  expect(verifiedSaveTranscript(save, "Director save note Cedar.")).toBe("");
  expect(verifiedSaveTranscript(save, "Director. Please save note See Data!")).toBe(save);
  for (const text of [
    "",
    "Director load note Cedar",
    "Director open Acme Studio",
    "She said Director save note see data",
    "Director save note CON",
  ]) {
    expect(spokenSaveName(text)).toBeUndefined();
    expect(verifiedSaveTranscript(save, text)).toBe("");
    expect(verifiedSaveTranscript(text, save)).toBe("");
  }
  const cancel = "Director save note see data then cancel";
  expect(spokenSaveName(cancel)).toBeUndefined();
  expect(verifiedSaveTranscript(save, cancel)).toBe("Stop");
  expect(verifiedSaveTranscript(cancel, save)).toBe("Stop");
});

it("compares pinned sites, then copies only a save from the current verified document", async () => {
  const { workflow, calls } = workflowFixture();
  const files = {
    ...workflow.files,
    copyForReview: async (name: string, text: string) => {
      calls.push("review " + name + " " + text);
      return "saved" as const;
    },
  };
  const { edit, field } = await session({ workflow: { ...workflow, files } });
  await edit("Director compare both websites");
  expect(field.text).toBe(
    "Acme Studio\nDirector save note private\n\nNorthwind Labs\nDirector save note private",
  );
  await edit("Director copy the saved note for review");
  await edit("Director save note Summary");
  await edit("Copy the saved note for review");
  await edit("Director copy the saved note for review");
  expect(calls).toEqual([
    "research studios",
    "research solutions",
    "save summary " + field.text,
    "review summary " + field.text,
  ]);
  await edit("Director change Acme Studio to Updated");
  await edit("Director copy the saved note for review");
  expect(calls).toHaveLength(4);
});

it("does not copy or reveal an older note after a name collision", async () => {
  const { workflow, calls } = workflowFixture();
  const files = {
    ...workflow.files,
    copyForReview: async () => {
      calls.push("wrong copy");
      return "saved" as const;
    },
  };
  const { edit } = await session({ workflow: { ...workflow, files } });
  await edit("Director type exactly Green");
  await edit("Director save note Summer");
  files.save = async () => "exists";
  await edit("Director save note Fall");
  await edit("Director copy the saved note for review");
  await edit("Director show saved note");
  expect(calls).toEqual(["save summer Green"]);
});

it("loads only the latest verified save into an empty document on explicit request", async () => {
  const { workflow, calls } = workflowFixture();
  const source = await session({ workflow });
  await source.edit("Director type exactly Blue");
  await source.edit("Director save note Winter");
  workflow.files.load = async (name) => {
    calls.push("load " + name);
    return "Blue";
  };
  const { edit, field, state } = await session({ workflow });
  for (const phrase of [
    "Load the saved note",
    "He said Director load the saved note",
    "Director load the saved note?",
    "Director load the saved notes",
    "Director load the saved note and send it",
    "Director load note Winters",
  ])
    expect(await edit(phrase)).toBe(true);
  expect(calls).toEqual(["save winter Blue"]);
  expect(await edit("Director, please load the saved note.")).toBe(true);
  expect(field.text).toBe("Blue");
  await edit("Director load saved note");
  expect(state.writes).toBe(1);
  expect(calls).toEqual(["save winter Blue", "load winter"]);
});

it.each(["changed file", "new target", "revoked", "stale receipt"])(
  "rejects a stale saved note before revealing or reloading it on %s",
  async (reason) => {
    for (const command of ["show", "load"]) {
      const { workflow, lifetime, calls } = workflowFixture();
      const source = await session({ workflow });
      await source.edit("Director type exactly Blue");
      await source.edit("Director save note Winter");
      const target = command === "show" ? source : await session({ workflow });
      workflow.files.load = async () => {
        if (reason === "new target") target.field.target = "different";
        if (reason === "revoked") lifetime.abort();
        if (reason === "stale receipt") delete workflow.notes.last;
        return reason === "changed file" ? "Other" : "Blue";
      };
      expect(await target.edit("Director " + command + " the saved note")).toBe(false);
      expect(calls).toEqual(["save winter Blue"]);
      expect(target.state.writes).toBe(command === "show" ? 1 : 0);
    }
  },
);

it("forgets the previous save on a collision before a new document asks to reload", async () => {
  const { workflow, calls } = workflowFixture();
  const source = await session({ workflow });
  await source.edit("Director type exactly Blue");
  await source.edit("Director save note Winter");
  workflow.files.save = async () => "exists";
  await source.edit("Director save note Spring");
  const next = await session({ workflow });
  await next.edit("Director load the saved note");
  await next.edit("Director load note Winter");
  expect(calls).toEqual(["save winter Blue"]);
});

it("supports broader personal vocabulary terms while rejecting multi-word and reserved commands", () => {
  const words = correctionWords(
    "Acme, O'Connor, alpha-2, Q4, multi word, stop, save, send, said, and",
  );
  expect(words.has("acme")).toBe(true);
  expect(words.has("o'connor")).toBe(true);
  expect(words.has("alpha-2")).toBe(true);
  expect(words.has("q4")).toBe(true);
  for (const blocked of ["multi word", "stop", "save", "send", "said", "and"]) {
    expect(words.has(blocked)).toBe(false);
  }
});

it("handles contextual move-that-to-the-top, personal vocabulary replacements, and actually undo within 8 seconds", async () => {
  let monotonic = 10_000;
  const { edit, field } = await session({
    followUps: true,
    monotonicNow: () => monotonic,
    vocabulary: correctionWords("Acme, O'Connor, alpha-2"),
  });
  await edit("Director type Red, Blue, and Green on separate lines");
  expect(field.text).toBe("Red\nBlue\nGreen");

  // 1. Directed edit followed by "move that to the top" without wake word.
  await edit("Director change Blue to Acme");
  expect(field.text).toBe("Red\nAcme\nGreen");
  monotonic += 2_000;
  await edit("move that to the top");
  expect(field.text).toBe("Acme\nRed\nGreen");

  // 2. Directed edit followed by personal vocabulary replacement with apostrophe.
  await edit("Director change Green to Navy");
  expect(field.text).toBe("Acme\nRed\nNavy");
  monotonic += 2_000;
  await edit("change that to O'Connor");
  expect(field.text).toBe("Acme\nRed\nO'Connor");

  // 3. Directed edit followed by "Actually, undo" within 8s window reverts that edit.
  await edit("Director change Red to alpha-2");
  expect(field.text).toBe("Acme\nalpha-2\nO'Connor");
  monotonic += 2_000;
  await edit("Actually, undo");
  expect(field.text).toBe("Acme\nRed\nO'Connor");

  // 4. After the 8-second window expires, follow-ups are ignored.
  await edit("Director change Red to Yellow");
  expect(field.text).toBe("Acme\nYellow\nO'Connor");
  monotonic += 8_001;
  await edit("move that to the top");
  await edit("Actually undo that");
  expect(field.text).toBe("Acme\nYellow\nO'Connor");
});

it("treats spoken stop variations and move-that-then-stop as immediate interruptions", () => {
  for (const phrase of [
    "stop it",
    "stop listening",
    "Director, stop it.",
    "Actually stop listening",
    "move that to the top then stop",
    "move that to the top cancel",
  ]) {
    expect(editorIntent(phrase, "com.apple.TextEdit", "Red\nBlue")).toBe("stop");
  }
});

it("reaches start_session when frontmost title is null so missing Screen Recording triggers permission help", async () => {
  const showPermissionHelp = vi.fn();
  const helper = {
    os: "mac" as const,
    request: vi.fn(async (req: { op: string }) => {
      if (req.op === "frontmost") {
        return {
          app: { id: "com.apple.TextEdit", name: "TextEdit", pid: 77 },
          title: null,
          elevated: false,
        };
      }
      if (req.op === "permissions") {
        return { accessibility: true, screenRecording: false };
      }
      throw Error("unexpected op: " + req.op);
    }),
  };
  const controller = {
    handleLocal: vi.fn(async () => {
      showPermissionHelp(["screen-recording"]);
      return {
        requestId: "host-1",
        result: {
          _tag: "refused" as const,
          reason: "CodeWrench needs Screen Recording permission on this Mac before it can start.",
        },
      };
    }),
  };
  await expect(
    beginEditorSession({
      controller: controller as unknown as Parameters<typeof beginEditorSession>[0]["controller"],
      helper: helper as unknown as Parameters<typeof beginEditorSession>[0]["helper"],
      appId: "com.apple.TextEdit",
      pid: 77,
      identity: {
        ownerId: "owner-1",
        deviceId: "device-1",
        environmentId: EnvironmentId.make("local-editor-device-1"),
      },
      current: () => true,
      id: () => "1",
      now: () => 1_000,
    }),
  ).rejects.toThrow("Screen Recording permission");
  expect(controller.handleLocal).toHaveBeenCalledTimes(1);
  expect(showPermissionHelp).toHaveBeenCalledWith(["screen-recording"]);
});
