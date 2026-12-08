import {
  formatContextWindowTokens,
  type ContextWindowSnapshot,
} from "@t3tools/client-runtime/state/context-window";

/** "62%" when the window size is known, otherwise the token count ("48k"). */
export function contextWindowLabel(usage: ContextWindowSnapshot): string {
  if (usage.usedPercentage !== null && Number.isFinite(usage.usedPercentage)) {
    return `${Math.round(usage.usedPercentage)}%`;
  }
  return formatContextWindowTokens(usage.usedTokens);
}

/** The details shown when the ring is tapped. */
export function contextWindowDetail(usage: ContextWindowSnapshot): string {
  const used = formatContextWindowTokens(usage.usedTokens);
  const lines = [
    usage.maxTokens != null
      ? `${used} of ${formatContextWindowTokens(usage.maxTokens)} tokens used.`
      : `${used} tokens used.`,
  ];
  if (usage.compactsAutomatically === true) {
    lines.push("The agent compacts the conversation on its own when the window fills.");
  } else if (usage.usedPercentage !== null && usage.usedPercentage > 90) {
    lines.push("The window is nearly full. Send /compact to summarize the conversation.");
  }
  return lines.join("\n\n");
}
