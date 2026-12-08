import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import type { EnvironmentThreadSearchMatch } from "@t3tools/client-runtime/state/thread-search";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  resultsByKey: new Map<
    string,
    { readonly matches: ReadonlyArray<EnvironmentThreadSearchMatch>; readonly isLoading: boolean }
  >(),
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => {
    if (typeof atom === "string") {
      return (
        fixture.resultsByKey.get(atom) ?? {
          matches: [],
          isLoading: true,
        }
      );
    }
    return { matches: [], isLoading: false };
  },
}));

vi.mock("@t3tools/client-runtime/state/thread-search", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@t3tools/client-runtime/state/thread-search")>();
  return {
    ...actual,
    createThreadSearchResultsAtomFamily: () => (key: string) => key,
  };
});

vi.mock("./atom-registry", () => ({ appAtomRegistry: {} }));
vi.mock("./orchestration", () => ({ orchestrationEnvironment: {} }));
vi.mock("./projects", () => ({ projectEnvironment: {} }));
vi.mock("./query", () => ({ useEnvironmentQuery: vi.fn() }));
vi.mock("./vcs", () => ({ vcsEnvironment: {} }));
vi.mock("./pull-requests", () => ({ composerPullRequests: {} }));

import { makeThreadSearchKey } from "@t3tools/client-runtime/state/thread-search";
import { useThreadSearch } from "./queries";

const envId = EnvironmentId.make("env-1");
const envIds = [envId] as const;

const matchFor = (threadId: string, snippet: string): EnvironmentThreadSearchMatch => ({
  environmentId: envId,
  threadId: ThreadId.make(threadId),
  projectId: ProjectId.make("project-1"),
  source: "user",
  snippet,
  messageCreatedAt: "2026-06-01T00:00:00.000Z",
});

let renderer: ReactTestRenderer | undefined;

afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  fixture.resultsByKey.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("useThreadSearch", () => {
  it("retains prior matches across debounce and in-flight loading without flickering empty", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    const firstMatches = [matchFor("thread-1", "deploy pipeline")];
    const nextMatches = [matchFor("thread-2", "deployment check")];

    fixture.resultsByKey.set(makeThreadSearchKey(envIds, "de"), {
      matches: firstMatches,
      isLoading: false,
    });
    fixture.resultsByKey.set(makeThreadSearchKey(envIds, "dep"), {
      matches: [],
      isLoading: true,
    });

    let latest: ReturnType<typeof useThreadSearch> | undefined;
    function Harness(props: { readonly query: string }) {
      latest = useThreadSearch(envIds, props.query);
      return null;
    }

    await act(() => {
      renderer = create(<Harness query="de" />);
    });
    expect(latest).toEqual({ matches: firstMatches, isPending: false });

    // Typing another character starts the 200ms debounce: previous matches stay visible.
    await act(() => {
      renderer!.update(<Harness query="dep" />);
    });
    expect(latest).toEqual({ matches: firstMatches, isPending: true });

    // Debounce fires and switches to the new loading atom: previous matches still stay visible.
    await act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(latest).toEqual({ matches: firstMatches, isPending: true });

    // Once the new query resolves, matches swap directly to the new results.
    fixture.resultsByKey.set(makeThreadSearchKey(envIds, "dep"), {
      matches: nextMatches,
      isLoading: false,
    });
    await act(() => {
      renderer!.update(<Harness query="dep" />);
    });
    expect(latest).toEqual({ matches: nextMatches, isPending: false });

    // Clearing the query below 2 characters clears results immediately without waiting for debounce.
    await act(() => {
      renderer!.update(<Harness query="d" />);
    });
    expect(latest).toEqual({ matches: [], isPending: false });
  });
});
