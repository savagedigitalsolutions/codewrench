import * as NodeCrypto from "node:crypto";

export interface ClassificationContext {
  readonly latestTaskSummary?: string;
  readonly projectContext?: string;
  readonly delegationObjective?: string;
  readonly cwd?: string | null;
  readonly attachmentMetadata?: readonly {
    readonly name?: string;
    readonly mediaType?: string;
    readonly sizeBytes?: number;
  }[];
}

const bounded = (text: string, limit: number): string => {
  if (text.length <= limit) return text;
  const marker = "\n[… omitted …]\n";
  const head = Math.ceil((limit - marker.length) / 2);
  return text.slice(0, head) + marker + text.slice(-(limit - marker.length - head));
};

/** The current request owns the budget; supporting context only uses remaining space. */
export function classificationContext(request: string, input: ClassificationContext): string {
  const context = [
    input.latestTaskSummary && `Latest task summary: ${bounded(input.latestTaskSummary, 700)}`,
    input.projectContext && `Project: ${bounded(input.projectContext, 400)}`,
    input.delegationObjective && `Delegation objective: ${bounded(input.delegationObjective, 500)}`,
    input.attachmentMetadata?.length &&
      `Attachments: ${bounded(JSON.stringify(input.attachmentMetadata), 600)}`,
  ]
    .filter(Boolean)
    .join("\n");
  const current = bounded(request, 8_000);
  const remaining = 8_000 - current.length;
  const label = "\n\nSupporting context (not the current request):\n";
  return context && remaining > label.length + 20
    ? current + label + bounded(context, remaining - label.length)
    : current;
}

/** Hash the full inputs, not their lossy classification excerpt. Never retain raw prompts. */
export function classificationKey(input: unknown): string {
  return NodeCrypto.createHash("sha256").update(JSON.stringify(input)).digest("hex");
}
