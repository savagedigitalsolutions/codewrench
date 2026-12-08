import type { DirectorEvent, EnvironmentId } from "@t3tools/contracts";
import { Bot, Crown, Mic, Settings2, User } from "lucide-react";
import { useMemo, useState } from "react";

import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { formatRelativeTimeLabel } from "../../../timestampFormat";
import { Button } from "../../ui/button";
import { SectionState } from "./SectionBoundary";
import { feedEntries, type FeedEntry } from "./director2.logic";

const PAGE = 30;

const ACTOR = {
  kernel: { Icon: Settings2, label: "Director" },
  director: { Icon: Crown, label: "Director" },
  owner: { Icon: User, label: "You" },
  worker: { Icon: Bot, label: "An agent" },
  voice: { Icon: Mic, label: "By voice" },
  system: { Icon: Settings2, label: "CodeWrench" },
} as const;

/** The feed rows. Kept apart from the queries so it can be shown from any list of events. */
function FeedList({ entries }: { entries: ReadonlyArray<FeedEntry> }) {
  return (
    <ol data-wb-d2-feed="">
      {entries.map((entry) => {
        const { Icon, label } = ACTOR[entry.actor];
        return (
          <li key={entry.sequence}>
            <Icon size={14} aria-hidden />
            <span>
              <span className="sr-only">{label}: </span>
              {entry.suggestion && <span data-wb-d2-suggestion="">Suggestion</span>}
              {entry.text}
              {entry.count > 1 && (
                <span data-wb-d2-repeat="">
                  ×{entry.count}
                  <span className="sr-only"> times</span>
                </span>
              )}
            </span>
            <time dateTime={entry.at}>{formatRelativeTimeLabel(entry.at)}</time>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * What the Director did, newest first, from its durable timeline: it survives a reload and reads
 * the same on every device. The newest events come live with the board; older ones page in.
 */
export function DirectorFeed({
  environmentId,
  liveEvents,
  filtered = false,
  names,
}: {
  environmentId: EnvironmentId;
  filtered?: boolean;
  /** The board's most recent events, which update as things happen. */
  liveEvents: ReadonlyArray<DirectorEvent>;
  names: ReadonlyMap<string, string>;
}) {
  const first = useEnvironmentQuery(
    filtered
      ? null
      : serverEnvironment.directorEventsPage({ environmentId, input: { limit: PAGE } }),
  );
  const entries = useMemo(
    () => feedEntries([...liveEvents, ...(filtered ? [] : (first.data?.events ?? []))], names),
    [liveEvents, first.data, names, filtered],
  );
  const [older, setOlder] = useState<ReadonlyArray<number>>([]);
  const firstNext = first.data?.nextBeforeSequence ?? null;
  if (entries.length === 0)
    return (
      <>
        <SectionState
          loading={!filtered && first.isPending && first.data === null}
          error={first.data ? null : first.error}
          onRetry={first.refresh}
          what="the Director's activity"
        />
        {(filtered || first.data) && <p data-wb-task-empty="">Nothing has happened yet today.</p>}
      </>
    );
  return (
    <>
      <FeedList entries={entries} />
      {older.map((before, index) => (
        <OlderPage
          key={before}
          environmentId={environmentId}
          beforeSequence={before}
          names={names}
          last={index === older.length - 1}
          onMore={(next) => setOlder((pages) => [...pages, next])}
        />
      ))}
      {older.length === 0 && firstNext !== null && (
        <Button size="sm" variant="ghost" onClick={() => setOlder([firstNext])}>
          Show Older
        </Button>
      )}
    </>
  );
}

function OlderPage({
  environmentId,
  beforeSequence,
  names,
  last,
  onMore,
}: {
  environmentId: EnvironmentId;
  beforeSequence: number;
  names: ReadonlyMap<string, string>;
  last: boolean;
  onMore: (beforeSequence: number) => void;
}) {
  const page = useEnvironmentQuery(
    serverEnvironment.directorEventsPage({ environmentId, input: { beforeSequence, limit: PAGE } }),
  );
  const entries = useMemo(() => feedEntries(page.data?.events ?? [], names), [page.data, names]);
  if (!page.data)
    return (
      <SectionState
        loading={page.isPending}
        error={page.error}
        onRetry={page.refresh}
        what="older activity"
        rows={1}
      />
    );
  const next = page.data.nextBeforeSequence;
  return (
    <>
      <FeedList entries={entries} />
      {last && next !== null && (
        <Button size="sm" variant="ghost" onClick={() => onMore(next)}>
          Show Older
        </Button>
      )}
    </>
  );
}
