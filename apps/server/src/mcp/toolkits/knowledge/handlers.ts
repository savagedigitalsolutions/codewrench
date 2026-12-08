import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as KnowledgeBaseService from "../../../knowledge/KnowledgeBaseService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { KnowledgeToolkit } from "./tools.ts";

const mapKbError = (error: KnowledgeBaseService.KnowledgeBaseError): OrchestratorMcpFailure =>
  new OrchestratorMcpFailure({
    code: error.code === "io_error" ? "orchestration_error" : "invalid_request",
    message: error.message,
  });

export const KnowledgeToolkitHandlersLive = KnowledgeToolkit.toLayer({
  kb_search: (input) =>
    Effect.gen(function* () {
      yield* McpInvocationContext.McpInvocationContext;
      const kb = yield* KnowledgeBaseService.KnowledgeBaseService;
      const hits = yield* kb
        .search({
          query: input.query,
          ...(input.prefix !== undefined ? { prefix: input.prefix } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
        })
        .pipe(Effect.mapError(mapKbError));
      return { hits };
    }),

  kb_read: (input) =>
    Effect.gen(function* () {
      yield* McpInvocationContext.McpInvocationContext;
      const kb = yield* KnowledgeBaseService.KnowledgeBaseService;
      return yield* kb
        .read({
          path: input.path,
          ...(input.maxChars !== undefined ? { maxChars: input.maxChars } : {}),
        })
        .pipe(Effect.mapError(mapKbError));
    }),

  kb_list: (input) =>
    Effect.gen(function* () {
      yield* McpInvocationContext.McpInvocationContext;
      const kb = yield* KnowledgeBaseService.KnowledgeBaseService;
      const entries = yield* kb
        .list({
          ...(input.prefix !== undefined ? { prefix: input.prefix } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
        })
        .pipe(Effect.mapError(mapKbError));
      return { entries };
    }),
});
