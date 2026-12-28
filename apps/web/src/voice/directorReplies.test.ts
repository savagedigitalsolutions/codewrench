import { describe, expect, it, vi } from "vite-plus/test";
import { createDirectorReplies } from "./directorReplies";
describe("Director replies", () => {
  it("sends corrections in order and lets only the current reply open a screen or play", async () => {
    let resolve!: (value: string) => void;
    const response = new Promise<string>((done) => {
      resolve = done;
    });
    const request = vi.fn(async (text: string) => text).mockReturnValueOnce(response);
    const present = vi.fn();
    const queue = createDirectorReplies(() => true, request, present);
    const one = queue.send("1", "Open releases");
    const two = queue.send("2", "Show checks instead");
    await Promise.resolve();
    expect(request).toHaveBeenCalledTimes(1);
    resolve("First result");
    await Promise.all([one, two]);
    expect(present.mock.calls).toEqual([
      ["1", "First result", false, expect.any(Function)],
      ["2", "Show checks instead", true, expect.any(Function)],
    ]);
  });
  it.each([
    "Director, confirm",
    "Hey, Director, yes, confirm that!",
    "Director do it.",
    "DIRECTOR, GO AHEAD",
  ])("requests a fresh readback for %s queued behind a proposal", async (confirmation) => {
    const request = vi.fn(async (text: string) => text);
    const queue = createDirectorReplies(() => true, request, vi.fn());
    const first = queue.send("1", "Pause the board");
    const second = queue.send("2", confirmation);
    await Promise.all([first, second]);
    expect(request.mock.calls.map(([text]) => text)).toEqual(["Pause the board", "repeat that"]);
  });

  it("lets the button under a whole question answer it unheard, but not once withdrawn", async () => {
    const request = vi.fn(async (text: string, _id: string, _tapped?: string) => text);
    const queue = createDirectorReplies(() => true, request, vi.fn());
    await queue.send("1", "Pause the board");
    await queue.send("2", "Director, confirm", "token-1");
    await queue.send("3", "Director, confirm");
    const tapped = queue.send("4", "Director, confirm", "token-2");
    queue.interrupt();
    await tapped;
    expect(request.mock.calls).toEqual([
      ["Pause the board", "1"],
      ["Director, confirm", "2", "token-1"],
      ["repeat that", "3"],
      ["", "4"],
    ]);
  });

  it("discards qualifiers with the entire oversized turn instead of authorizing its suffix", async () => {
    const request = vi.fn(async (text: string) => text);
    const present = vi.fn();
    const queue = createDirectorReplies(() => true, request, present);
    await queue.send("1", "Pause the board");
    present.mock.calls[0]![3]();
    await queue.send("2", "Do not say" + "Director, confirm".padStart(4000));
    await queue.send("3", "Director, confirm");
    expect(request.mock.calls.map(([text]) => text)).toEqual([
      "Pause the board",
      "",
      "repeat that",
    ]);
  });

  it("withdraws an interrupted confirmation before it leaves the queue", async () => {
    const request = vi.fn(async (text: string) => text);
    const present = vi.fn();
    const queue = createDirectorReplies(() => true, request, present);
    await queue.send("1", "Pause the board");
    present.mock.calls[0]![3]();
    const proposal = queue.send("2", "Director, confirm");
    queue.interrupt();
    await proposal;
    expect(request.mock.calls.map(([text]) => text)).toEqual(["Pause the board", ""]);
  });

  it("ignores late playback completion and consumes a completed readback once", async () => {
    const request = vi.fn(async (text: string) => text);
    const present = vi.fn();
    const queue = createDirectorReplies(() => true, request, present);
    await queue.send("1", "Pause the board");
    queue.interrupt();
    present.mock.calls[0]![3]();
    await queue.send("2", "Director, confirm");
    present.mock.calls[1]![3]();
    queue.interrupt();
    await queue.send("3", "Director, confirm");
    await queue.send("4", "Director, confirm");
    expect(request.mock.calls.map(([text]) => text)).toEqual([
      "Pause the board",
      "repeat that",
      "Director, confirm",
      "repeat that",
    ]);
  });

  it("ignores a response and drops queued actions after hangup", async () => {
    let resolve!: (value: string) => void;
    const response = new Promise<string>((done) => {
      resolve = done;
    });
    let active = true;
    const request = vi.fn(() => response),
      present = vi.fn();
    const queue = createDirectorReplies(() => active, request, present);
    const one = queue.send("1", "Open releases");
    const two = queue.send("2", "Show checks");
    await Promise.resolve();
    active = false;
    resolve("Open");
    await Promise.all([one, two]);
    expect(request).toHaveBeenCalledOnce();
    expect(present).not.toHaveBeenCalled();
  });
  it("keeps confirmation-sensitive recognition off until interrupted requests drain, even on failure", async () => {
    const request = vi.fn(async (text: string) => text).mockRejectedValueOnce(new Error("offline"));
    const queue = createDirectorReplies(() => true, request, vi.fn());
    const result = queue.send("1", "Open releases");
    queue.interrupt();
    expect(queue.busy).toBe(true);
    await expect(result).rejects.toThrow("offline");
    expect(queue.busy).toBe(false);
    await queue.send("2", "Check the build");
    expect(queue.busy).toBe(false);
  });
  it("allows interruption before a new transcript has arrived", async () => {
    const present = vi.fn();
    const queue = createDirectorReplies(
      () => true,
      async () => "Last reply",
      present,
    );
    const one = queue.send("1", "Open releases");
    queue.interrupt();
    await one;
    expect(present).toHaveBeenCalledWith("1", "Last reply", false, expect.any(Function));
  });
});
