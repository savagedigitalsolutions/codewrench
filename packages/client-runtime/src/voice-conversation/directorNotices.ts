import type { DirectorBoard, DirectorItemState } from "@t3tools/contracts";

/**
 * During a Director call, what changed on the board that the owner should hear: work that
 * finished, failed, or now needs them. The first board is the baseline and is never spoken.
 */
export function createDirectorNoticeObserver(initial: DirectorBoard) {
  const seen = new Map<string, DirectorItemState>(
    initial.items.map((item) => [item.id, item.state]),
  );
  return (board: DirectorBoard): string[] => {
    const notices: string[] = [];
    for (const item of board.items) {
      const before = seen.get(item.id);
      seen.set(item.id, item.state);
      if (before === item.state) continue;
      if (item.state === "done") notices.push(`"${item.title}" is done.`);
      else if (item.state === "needs_owner")
        notices.push(
          `"${item.title}" needs you${item.question ? `: ${item.question.slice(0, 300)}` : "."}`,
        );
      else if (item.state === "failed") notices.push(`"${item.title}" failed.`);
    }
    return notices;
  };
}
