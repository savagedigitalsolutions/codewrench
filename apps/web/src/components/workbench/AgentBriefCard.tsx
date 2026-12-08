import { Sun } from "lucide-react";
import { useMemo, useState } from "react";

import { formatRelativeTimeLabel } from "../../timestampFormat";
import { briefLines, type Brief } from "./agentBrief.logic";

// A brief older than this is yesterday's news: it starts folded.
const FRESH_MS = 18 * 60 * 60_000;

/**
 * The morning brief at the top of Main: one line per task, "Task: what happened. What is ready.
 * What needs you." The whole reply stays in Main's conversation.
 */
export function AgentBriefCard({ brief, nowMs }: { brief: Brief; nowMs: number }) {
  const lines = useMemo(() => briefLines(brief.text), [brief.text]);
  const [open, setOpen] = useState(() => nowMs - Date.parse(brief.at) < FRESH_MS);
  const id = `wb-brief-${brief.runId}`;
  return (
    <section data-wb-brief-card="" aria-label="Morning brief">
      <header>
        <span data-wb-brief-icon="">
          <Sun size={13} aria-hidden />
        </span>
        <h3>Morning brief</h3>
        <time dateTime={brief.at}>{formatRelativeTimeLabel(brief.at)}</time>
        <button
          type="button"
          data-wb-link=""
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen((value) => !value)}
        >
          {open ? "Hide" : "Show"}
        </button>
      </header>
      <ul id={id} hidden={!open}>
        {lines.map((line) => (
          <li key={`${line.task ?? ""}:${line.text}`}>
            {line.task ? <strong>{line.task}:</strong> : null} {line.text}
          </li>
        ))}
      </ul>
    </section>
  );
}
