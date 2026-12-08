import { describe, expect, it } from "vite-plus/test";
import type { DirectorBoard, DirectorItem } from "@t3tools/contracts";

import { createDirectorNoticeObserver } from "./directorNotices.ts";

const item = (
  id: string,
  title: string,
  state: DirectorItem["state"],
  question: string | null = null,
) => ({ id, title, state, question }) as unknown as DirectorItem;
const board = (...items: DirectorItem[]) => ({ items }) as unknown as DirectorBoard;

describe("createDirectorNoticeObserver", () => {
  it("speaks finished, failed and needs-you changes once, and never the starting board", () => {
    const observe = createDirectorNoticeObserver(
      board(item("a", "Clear the backlog", "running"), item("b", "Old question", "needs_owner")),
    );
    expect(
      observe(
        board(item("a", "Clear the backlog", "running"), item("b", "Old question", "needs_owner")),
      ),
    ).toEqual([]);
    expect(
      observe(
        board(
          item("a", "Clear the backlog", "done"),
          item("b", "Old question", "needs_owner"),
          item("c", "Send the link", "needs_owner", "May I send it?"),
          item("d", "Refresh pricing", "failed"),
          item("e", "New work", "queued"),
        ),
      ),
    ).toEqual([
      '"Clear the backlog" is done.',
      '"Send the link" needs you: May I send it?',
      '"Refresh pricing" failed.',
    ]);
    expect(observe(board(item("a", "Clear the backlog", "done")))).toEqual([]);
  });
});
