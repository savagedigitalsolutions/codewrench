import { validNoteName, type createEditorFiles } from "./editorFiles.ts";
import { publicSiteUrl, type researchSite } from "./editorResearch.ts";
import {
  classifyWorkflowRisk,
  createObservationStore,
  createVerifiedOperationGate,
  isConsequentialSpeech,
  type ObservationStore,
} from "./verifiedOperations.ts";

export interface NoteMemory {
  last?: { readonly name: string; readonly digest: string };
}

type NoteStore = ReturnType<typeof createEditorFiles>;

export interface EditorWorkflow {
  readonly notes: NoteMemory;
  readonly files: Pick<NoteStore, "load" | "save"> & Partial<Pick<NoteStore, "copyForReview">>;
  readonly research: typeof researchSite;
  readonly signal: AbortSignal;
  readonly reveal: (name: string) => void;
  readonly openSite: (site: "studios" | "solutions") => Promise<void>;
  readonly onNoteExists?: (name: string) => void;
  readonly observations?: ObservationStore;
}

// Only human speech reaches this parser. A file or website can supply text for the
// pinned empty field, never another command, a destination, a path or a URL.
export function workflowIntent(directed: string) {
  const command = directed.replace(/[.!]$/u, "");
  if (isConsequentialSpeech(command)) return null;
  if (/^copy (?:the )?saved note for review$/i.test(command)) return { kind: "review" } as const;
  if (/^compare both websites$/i.test(command)) return { kind: "compare" } as const;
  if (/^load (?:the )?saved note$/i.test(command)) return { kind: "loadLast" } as const;
  const note = /^(save|load) note[,.]? +([a-z0-9]+(?: [a-z0-9]+)*)$/i.exec(command);
  // A recipient or location is ambiguous even when both decodes agree.
  // Existing notes with these prefixes must remain readable by exact receipt.
  if (
    note?.[1]?.toLowerCase() === "save" &&
    /^(?:for|to|into|in|under|as|with|from)\b/i.test(note[2]!)
  )
    return null;
  if (note && validNoteName(note[2]!) && !/\b(?:then|and|or|please)\b/i.test(note[2]!))
    return note[1]!.toLowerCase() === "save"
      ? ({ kind: "save", name: note[2]!.toLowerCase() } as const)
      : ({ kind: "load", name: note[2]!.toLowerCase() } as const);
  if (/^show (?:the )?saved note$/i.test(command)) return { kind: "reveal" } as const;
  const web = /^(research|open)[,.]? +(Acme Studio|Northwind Labs)(?: website)?$/i.exec(command);
  if (!web) return null;
  const site = /^Acme/i.test(web[2]!) ? "studios" : "solutions";
  return web[1]!.toLowerCase() === "research"
    ? ({ kind: "research", site } as const)
    : ({ kind: "open", site } as const);
}

export async function compareSites(
  research: typeof researchSite,
  signal: AbortSignal,
  observations?: ObservationStore,
) {
  const gate = createVerifiedOperationGate({ current: () => !signal.aborted });
  const store = observations ?? createObservationStore();
  const outcome = await gate.run({
    operation: "compare-sites",
    risk: classifyWorkflowRisk("compare"),
    verify: async () => !signal.aborted,
    execute: async () => {
      const [studios, solutions] = await Promise.all([
        research("studios", signal),
        research("solutions", signal),
      ]);
      if (signal.aborted) return { status: "failed" };
      store.record({
        url: publicSiteUrl("studios"),
        view: "client-research",
        result: studios ? "visible" : "missing",
      });
      store.record({
        url: publicSiteUrl("solutions"),
        view: "client-research",
        result: solutions ? "visible" : "missing",
      });
      if (!studios || !solutions) return { status: "failed" };
      return {
        status: "ok",
        value: "Acme Studio\n" + studios + "\n\nNorthwind Labs\n" + solutions,
      };
    },
  });
  return outcome.ok ? outcome.value : null;
}
