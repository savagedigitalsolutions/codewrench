import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/unstable/ai";
import * as KnowledgeBaseService from "../../../knowledge/KnowledgeBaseService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    KnowledgeBaseService.KnowledgeBaseService,
  ],
};

const KbSearchTool = Tool.make("kb_search", {
  ...shared,
  description:
    "Search the local read-only knowledge base (.md and .txt files) by keyword. Ranks matches across file paths, markdown headings, and document body, returning concise snippets.",
  parameters: Schema.Struct({
    query: Schema.String.annotate({
      description: "Search keywords or phrase to match across knowledge base documents.",
    }),
    prefix: Schema.optional(
      Schema.String.annotate({
        description:
          "Optional relative path prefix to restrict search scope (for example, 'ops' or 'sales/playbooks').",
      }),
    ),
    limit: Schema.optional(
      Schema.Number.annotate({
        description: "Maximum number of ranked hits to return (default 10, max 50).",
      }),
    ),
  }),
  success: Schema.Struct({
    hits: Schema.Array(
      Schema.Struct({
        path: Schema.String,
        title: Schema.String,
        snippet: Schema.String,
        score: Schema.Number,
        updatedAt: Schema.String,
      }),
    ),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false);

const KbReadTool = Tool.make("kb_read", {
  ...shared,
  description:
    "Read a single .md or .txt document from the local read-only knowledge base by relative path.",
  parameters: Schema.Struct({
    path: Schema.String.annotate({
      description: "Relative path to a .md or .txt file inside the knowledge base.",
    }),
    maxChars: Schema.optional(
      Schema.Number.annotate({
        description: "Maximum number of characters to return (default 16000, max 64000).",
      }),
    ),
  }),
  success: Schema.Struct({
    path: Schema.String,
    content: Schema.String,
    truncated: Schema.Boolean,
    sizeBytes: Schema.Number,
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false);

const KbListTool = Tool.make("kb_list", {
  ...shared,
  description:
    "List available .md and .txt files in the local read-only knowledge base, optionally filtered by a relative path prefix.",
  parameters: Schema.Struct({
    prefix: Schema.optional(
      Schema.String.annotate({
        description: "Optional relative path prefix to filter listed files.",
      }),
    ),
    limit: Schema.optional(
      Schema.Number.annotate({
        description: "Maximum number of files to return (default 100, max 500).",
      }),
    ),
  }),
  success: Schema.Struct({
    entries: Schema.Array(
      Schema.Struct({
        path: Schema.String,
        sizeBytes: Schema.Number,
        updatedAt: Schema.String,
      }),
    ),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false);

export const KnowledgeToolkit = Toolkit.make(KbSearchTool, KbReadTool, KbListTool);
