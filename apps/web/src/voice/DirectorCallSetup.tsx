import type { DirectorCallModel } from "@t3tools/contracts";
import { useState } from "react";
import { DIRECTOR_SPEECH_GUIDE_URL } from "../branding";
import { missingSpeech, needsProvider, type CallPieces } from "./callPieces";

type Choice = DirectorCallModel["choices"][number];

const Guide = ({ children }: { children: string }) => (
  <a data-voice-text-btn="" href={DIRECTOR_SPEECH_GUIDE_URL} target="_blank" rel="noreferrer">
    {children}
  </a>
);

/**
 * What a call on this server still needs. This is the only place a provider is picked for calls,
 * and it is offered only to somebody without a local model.
 */
export function DirectorCallSetup({
  pieces,
  changing,
  onSave,
  onClose,
  onOpenProviders,
}: {
  readonly pieces: CallPieces;
  /** Opened from Call Options to change a provider that is already picked. */
  readonly changing: boolean;
  /** Saves the pick on the server, or clears it. Resolves false when the server refused. */
  readonly onSave: (choice: Choice | null) => Promise<boolean>;
  readonly onClose: () => void;
  readonly onOpenProviders: () => void;
}) {
  const { model } = pieces;
  const choices = model?.choices ?? [];
  const [picked, setPicked] = useState<string | null>(model?.chosen ?? null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const missing = missingSpeech(pieces);

  if (model?.local && !model.ready)
    return (
      <section data-voice-card="" data-voice-setup="" aria-label="Local Model">
        <strong>The Local Model Isn’t Ready</strong>
        <p>
          Calls may not get an answer until it is fully set up. Nothing you say goes to another
          provider instead.
        </p>
        <div data-voice-setup-actions="">
          <Guide>Setup Guide</Guide>
        </div>
      </section>
    );

  const choosing = needsProvider(pieces) || (changing && !!model && !model.local);
  if (!choosing) return missing ? <Guide>How to Set Up Speech</Guide> : null;

  if (!choices.length)
    return (
      <section data-voice-card="" data-voice-setup="" aria-label="Call Setup">
        <strong>Nothing Can Answer Calls Yet</strong>
        <p>
          This server has no local model{missing && `, and it can’t ${missing} yet`}. Set up a local
          model, or connect Claude, Codex or Antigravity.
        </p>
        <div data-voice-setup-actions="">
          <Guide>Setup Guide</Guide>
          <button type="button" data-voice-primary-cta="" onClick={onOpenProviders}>
            Open Providers
          </button>
        </div>
      </section>
    );

  const only = choices.length === 1 ? choices[0] : undefined;
  const choice = only ?? choices.find((item) => item.instanceId === picked);
  const current = changing ? choices.find((item) => item.instanceId === model?.chosen) : undefined;
  const save = async (next: Choice | null) => {
    setSaving(true);
    setFailed(false);
    const saved = await onSave(next);
    setSaving(false);
    if (saved) onClose();
    else setFailed(true);
  };

  return (
    <section data-voice-card="" data-voice-setup="" aria-label="What Answers Your Calls">
      <strong>What Answers Your Calls</strong>
      {!current && (
        <p>
          This server has no local model{only ? `, but ${only.name} can answer` : ""}.
          {missing && ` It also can’t ${missing} yet.`}
        </p>
      )}
      {!only && (
        <fieldset disabled={saving}>
          <legend>Provider</legend>
          {choices.map((item) => (
            <label key={item.instanceId}>
              <input
                type="radio"
                name="director-call-provider"
                checked={item.instanceId === picked}
                onChange={() => setPicked(item.instanceId)}
              />
              <span>{item.name}</span>
              {item.modelName && <small>{item.modelName}</small>}
            </label>
          ))}
        </fieldset>
      )}
      <p>
        What you say on calls, the board details and notes needed to answer, and what your connected
        apps answer, go to {choice?.name ?? "the provider you pick"}. Calls count toward your usage
        there.
      </p>
      {failed && (
        <p role="alert" data-voice-note="wrong">
          Could not save the choice. You may not have permission to change this server’s settings.
        </p>
      )}
      <div data-voice-setup-actions="">
        {current ? (
          <button
            type="button"
            data-voice-text-btn=""
            disabled={saving}
            onClick={() => void save(null)}
          >
            Stop Using {current.name}
          </button>
        ) : (
          <Guide>Setup Guide</Guide>
        )}
        {changing && (
          <button type="button" data-voice-text-btn="" disabled={saving} onClick={onClose}>
            Cancel
          </button>
        )}
        {choice?.instanceId !== current?.instanceId || !current ? (
          <button
            type="button"
            data-voice-primary-cta=""
            disabled={saving || !choice}
            onClick={() => choice && void save(choice)}
          >
            {saving ? "Saving…" : choice ? `Use ${choice.name}` : "Pick a Provider"}
          </button>
        ) : null}
      </div>
    </section>
  );
}
