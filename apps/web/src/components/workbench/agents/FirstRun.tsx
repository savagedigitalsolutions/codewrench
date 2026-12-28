import {
  DIRECTOR_GLOBAL_CONCURRENCY_MAX,
  type DirectorBoard,
  type WorkspaceAgent,
} from "@t3tools/contracts";
import { Archive, ArrowLeft, ArrowRight, Check, Plus, ShieldCheck, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { VoiceDictation } from "../VoiceDictation";
import { agentName } from "../agentTasks.logic";
import { cleanOutcomes, type OutcomeSuggestion } from "./director2.logic";

/** What the Director always stops and asks about. Enforced on the server; listed here in plain words. */
const HARD_STOPS = [
  "Messaging a client, by any route",
  "Buying anything or spending money",
  "Using passwords, keys or other secrets",
  "Deleting data",
  "Changing prices, billing or payroll",
  "Changing wording you have approved",
] as const;

export interface FirstRunChoices {
  readonly directorAgentId: string;
  readonly outcomes: ReadonlyArray<string>;
  readonly dailyBudgetUsd: number;
  readonly globalConcurrency: number;
  /** Start in suggest mode: it records what it would do and starts nothing. */
  readonly suggestOnly: boolean;
}

const STEPS = ["Your team", "What it owns", "Guardrails"] as const;

/**
 * Setting up the Director in three screens: tidy the team and pick the Director, say what it
 * should own, then set the guardrails and turn it on. Every choice can be changed later from the
 * Agents tab.
 */
export function FirstRun({
  agents,
  unusedAgents,
  defaultDirectorId,
  suggestions,
  board,
  onArchiveUnused,
  onTurnOn,
  onCancel,
}: {
  /** Active agents. */
  agents: ReadonlyArray<WorkspaceAgent>;
  /** Agents nobody has used for two weeks, offered for archiving. */
  unusedAgents: ReadonlyArray<WorkspaceAgent>;
  defaultDirectorId: string | null;
  suggestions: ReadonlyArray<OutcomeSuggestion>;
  /** The board as it is now, for its current limits and outcomes; null on a new board. */
  board: DirectorBoard | null;
  /** Archives `unusedAgents`; resolves to how many could not be archived. */
  onArchiveUnused: () => Promise<number>;
  /** Saves everything and turns the Director on; resolves to an error message, or null. */
  onTurnOn: (choices: FirstRunChoices) => Promise<string | null>;
  onCancel: () => void;
}) {
  const id = useId();
  const [step, setStep] = useState(0);
  // Each new screen moves focus to its heading, so a screen reader announces where you are.
  const heading = useRef<HTMLHeadingElement>(null);
  const firstStep = useRef(true);
  useEffect(() => {
    if (firstStep.current) {
      firstStep.current = false;
      return;
    }
    heading.current?.focus();
  }, [step]);
  const [directorId, setDirectorId] = useState<string>(
    defaultDirectorId && agents.some((a) => a.profile.id === defaultDirectorId)
      ? defaultDirectorId
      : (agents.find((a) => /director/i.test(a.profile.name))?.profile.id ??
          agents[0]?.profile.id ??
          ""),
  );
  const [archiving, setArchiving] = useState(false);
  const [archiveNote, setArchiveNote] = useState<string | null>(null);
  const [outcomes, setOutcomes] = useState<ReadonlyArray<string>>(["", "", ""]);
  const [budget, setBudget] = useState(String(board?.limits.dailyBudgetUsd ?? 20));
  const [concurrency, setConcurrency] = useState(board?.limits.globalConcurrency ?? 4);
  const [suggestOnly, setSuggestOnly] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const owned = board?.initiatives.filter((i) => i.status === "active").map((i) => i.title) ?? [];
  const chosen = cleanOutcomes(outcomes);
  const budgetValue = Number(budget);
  const budgetValid = budget.trim() !== "" && Number.isFinite(budgetValue) && budgetValue >= 0;
  const setOutcome = (index: number, value: string) =>
    setOutcomes((rows) => rows.map((row, i) => (i === index ? value : row)));
  const addOutcome = (value: string) =>
    setOutcomes((rows) => {
      const empty = rows.findIndex((row) => row.trim() === "");
      if (empty >= 0) return rows.map((row, i) => (i === empty ? value : row));
      return rows.length < 5 ? [...rows, value] : rows;
    });
  const canContinue = step === 0 ? directorId !== "" : step === 1 ? true : budgetValid;
  return (
    <section data-wb-d2-first-run="" aria-labelledby={`${id}-title`}>
      <header data-wb-view-heading="">
        <div>
          <p data-wb-eyebrow="">
            Set up the Director · Step {step + 1} of {STEPS.length}
          </p>
          <h2 id={`${id}-title`} tabIndex={-1} ref={heading}>
            {step === 0 ? "Your team" : step === 1 ? "What should the Director own?" : "Guardrails"}
          </h2>
        </div>
        <Button variant="ghost" size="sm" onClick={onCancel}>
          <X size={14} aria-hidden />
          Not now
        </Button>
      </header>
      <ol data-wb-d2-steps="" aria-label="Steps">
        {STEPS.map((label, index) => (
          <li
            key={label}
            aria-current={index === step ? "step" : undefined}
            data-done={index < step || undefined}
          >
            {index < step ? <Check size={12} aria-hidden /> : <span>{index + 1}</span>}
            {label}
          </li>
        ))}
      </ol>

      {step === 0 && (
        <div data-wb-d2-step="">
          <p>
            The Director plans the work and hands each part to one of your agents. Pick which agent
            is the Director.
          </p>
          <div data-wb-d2-field="">
            <label htmlFor={`${id}-director`}>The Director is</label>
            <select
              id={`${id}-director`}
              value={directorId}
              onChange={(event) => setDirectorId(event.target.value)}
            >
              {agents.length === 0 && <option value="">Create an agent first</option>}
              {agents.map((agent) => (
                <option key={agent.profile.id} value={agent.profile.id}>
                  {agentName(agent.profile.name)}
                </option>
              ))}
            </select>
          </div>
          {unusedAgents.length > 0 ? (
            <div data-wb-d2-unused="">
              <h3>
                {unusedAgents.length} {unusedAgents.length === 1 ? "agent has" : "agents have"} not
                been used for two weeks
              </h3>
              <ul aria-label="Unused agents">
                {unusedAgents.map((agent) => (
                  <li key={agent.profile.id}>{agentName(agent.profile.name)}</li>
                ))}
              </ul>
              <p>
                Archiving keeps their history and settings. You can restore any of them from Team.
              </p>
              <Button
                variant="outline"
                disabled={archiving}
                onClick={async () => {
                  setArchiving(true);
                  setArchiveNote(null);
                  const failed = await onArchiveUnused();
                  setArchiving(false);
                  setArchiveNote(
                    failed === 0
                      ? "Archived."
                      : `${failed} could not be archived. Try again; the rest are archived.`,
                  );
                }}
              >
                <Archive size={14} aria-hidden />
                {archiving ? "Archiving…" : `Archive all ${unusedAgents.length}`}
              </Button>
            </div>
          ) : (
            <p data-wb-d2-tidy="">
              <Check size={14} aria-hidden /> Your team is tidy: every agent has been used lately.
            </p>
          )}
          {archiveNote && (
            <p role="status" data-wb-d2-note="">
              {archiveNote}
            </p>
          )}
        </div>
      )}

      {step === 1 && (
        <div data-wb-d2-step="">
          <p>
            Name 3 to 5 outcomes in your own words. The Director breaks each one into work for the
            team. Type them or use the microphone.
          </p>
          {owned.length > 0 && <p data-wb-d2-note="">Already owned: {owned.join(", ")}.</p>}
          <ol data-wb-d2-outcomes="">
            {outcomes.map((value, index) => (
              // oxlint-disable-next-line react/no-array-index-key -- Fixed slots: rows are only added at the end, never moved or removed.
              <li key={index}>
                <label htmlFor={`${id}-outcome-${index}`} className="sr-only">
                  Outcome {index + 1}
                </label>
                <Input
                  id={`${id}-outcome-${index}`}
                  value={value}
                  maxLength={200}
                  placeholder={index === 0 ? "For example: Clear the correspondence backlog" : ""}
                  onChange={(event) => setOutcome(index, event.target.value)}
                />
              </li>
            ))}
          </ol>
          <div data-wb-d2-outcome-tools="">
            {outcomes.length < 5 && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setOutcomes((rows) => [...rows, ""])}
              >
                <Plus size={14} aria-hidden />
                Add another
              </Button>
            )}
            <VoiceDictation onTranscript={(text) => text.trim() && addOutcome(text.trim())} />
          </div>
          {suggestions.length > 0 && (
            <div data-wb-d2-suggestions="">
              <h3>Suggestions from your goals and schedules</h3>
              <ul>
                {suggestions.map((suggestion) => {
                  const added = chosen.some(
                    (title) => title.toLowerCase() === suggestion.title.toLowerCase(),
                  );
                  return (
                    <li key={suggestion.title}>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={added || chosen.length >= 5}
                        aria-label={`Add ${suggestion.title}`}
                        onClick={() => addOutcome(suggestion.title)}
                      >
                        {added ? <Check size={14} aria-hidden /> : <Plus size={14} aria-hidden />}
                        {suggestion.title}
                      </Button>
                      <small>{suggestion.source}</small>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </div>
      )}

      {step === 2 && (
        <div data-wb-d2-step="">
          <h3>The Director always stops and asks you before</h3>
          <ul data-wb-d2-hard-stops="" aria-label="Always asks first">
            {HARD_STOPS.map((stop) => (
              <li key={stop}>
                <ShieldCheck size={16} aria-hidden />
                {stop}
              </li>
            ))}
          </ul>
          <p>These are always on. Each one shows up in Needs you as a single question.</p>
          <div data-wb-d2-field="">
            <label htmlFor={`${id}-budget`}>Spending limit per day (US dollars)</label>
            <Input
              id={`${id}-budget`}
              type="number"
              inputMode="decimal"
              min={0}
              step={1}
              value={budget}
              aria-invalid={!budgetValid || undefined}
              aria-describedby={`${id}-budget-help`}
              onChange={(event) => setBudget(event.target.value)}
            />
            <small id={`${id}-budget-help`}>
              {budgetValid
                ? "New work waits until tomorrow once today's spending reaches this."
                : "Enter an amount of 0 or more."}
            </small>
          </div>
          <div data-wb-d2-field="">
            <label htmlFor={`${id}-concurrency`}>Agents working at once</label>
            <select
              id={`${id}-concurrency`}
              value={concurrency}
              onChange={(event) => setConcurrency(Number(event.target.value))}
            >
              {Array.from({ length: DIRECTOR_GLOBAL_CONCURRENCY_MAX }, (_, index) => index + 1).map(
                (n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ),
              )}
            </select>
          </div>
          <label data-wb-checkbox="" data-wb-d2-suggest="">
            <input
              type="checkbox"
              checked={suggestOnly}
              onChange={(event) => setSuggestOnly(event.target.checked)}
            />
            <span>
              Start in suggest mode
              <small>
                It records what it would do and starts nothing on its own. Recommended for the first
                week.
              </small>
            </span>
          </label>
        </div>
      )}

      {error && (
        <p role="alert" data-wb-error="">
          {error}
        </p>
      )}
      <footer data-wb-d2-step-actions="">
        {step > 0 && (
          <Button variant="ghost" disabled={saving} onClick={() => setStep(step - 1)}>
            <ArrowLeft size={14} aria-hidden />
            Back
          </Button>
        )}
        {step < STEPS.length - 1 ? (
          <Button disabled={!canContinue} onClick={() => setStep(step + 1)}>
            {step === 1 && chosen.length === 0 ? "Skip for now" : "Continue"}
            <ArrowRight size={14} aria-hidden />
          </Button>
        ) : (
          <Button
            disabled={!canContinue || saving || directorId === ""}
            onClick={async () => {
              setSaving(true);
              setError(null);
              const failure = await onTurnOn({
                directorAgentId: directorId,
                outcomes: chosen,
                dailyBudgetUsd: budgetValue,
                globalConcurrency: concurrency,
                suggestOnly,
              });
              setSaving(false);
              if (failure) setError(failure);
            }}
          >
            {saving ? "Turning on…" : "Turn on the Director"}
          </Button>
        )}
      </footer>
    </section>
  );
}
