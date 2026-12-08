import { useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import type {
  AutoPilotAccountView,
  EnvironmentId,
  RoutingDecision,
  RoutingLadder,
  RoutingPreference,
  RoutingPreview,
  ServerSettingsPatch,
} from "@t3tools/contracts";
import { serverEnvironment } from "../../state/server";
import {
  useEnvironmentSettings,
  usePersistEnvironmentProviderInstanceMutation,
} from "../../hooks/useSettings";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  attachedSkillChoices,
  pickSummary,
  predictionSummary,
  savingsSummary,
  trialSummary,
  usd,
  type RoutingAccountSummary,
} from "./routingPicks";
import { RoutingDecisionDetails } from "./RoutingDecisionDetails";
import { AutoPilotAccounts, LimitMoveSwitch } from "./AutoPilotAccounts";
import { paceForecast, roughTime } from "./autoPilotForecast";
import { loadingProblem } from "../settings/SkillsSettings.logic";

const preferences: ReadonlyArray<{ id: RoutingPreference; label: string; detail: string }> = [
  {
    id: "save",
    label: "Save Usage",
    detail: "Raises effort less often. Simple tasks still drop to the small model.",
  },
  { id: "balanced", label: "Balanced", detail: "Matches the model and effort to each task." },
  {
    id: "quality",
    label: "Best Quality",
    detail: "Leans toward stronger models and higher effort.",
  },
];
const tiers = [
  { id: "basic", label: "Simple" },
  { id: "standard", label: "Everyday" },
  { id: "advanced", label: "Hard" },
] as const;

/** Auto-Pilot: one switch, one preference, one pacing option. Everything else is under Advanced. */
export function AutomaticRoutingControl({
  environmentId,
  preview,
  onChanged,
  threadId,
}: {
  environmentId: EnvironmentId;
  preview: RoutingPreview;
  onChanged: () => void;
  threadId?: string | null;
}) {
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const on = preview.mode !== "advisory";
  const shadow = preview.mode === "shadow";
  const preference = preview.preference ?? "balanced";
  const save = async (patch: ServerSettingsPatch) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      const result = await update({ environmentId, input: { patch } });
      if (!mounted.current) return;
      if (result._tag === "Success") onChanged();
      else
        setError("Could not save. Only an administrator of this environment can change routing.");
    } catch {
      if (mounted.current)
        setError("Connection interrupted. Refresh Routing to check whether the change was saved.");
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  const splitThreads = useEnvironmentSettings(environmentId, (all) => all.autoSplitThreads);
  const providerInstances = useEnvironmentSettings(environmentId, (all) => all.providerInstances);
  const dismissedByThread = useEnvironmentSettings(
    environmentId,
    (all) => all.autoPilotDismissedSkills,
  );
  const persistInstance = usePersistEnvironmentProviderInstanceMutation(environmentId);
  // The instance comes from this client's settings, whose keys are redacted; the server keeps the
  // stored key when a redacted one comes back, as it does for every edit in Settings.
  const addModel = async (account: AutoPilotAccountView, model: string) => {
    const instance = providerInstances[account.instanceId];
    if (!instance || pending.current) return;
    const config = (instance.config ?? {}) as { customModels?: unknown };
    const existing = Array.isArray(config.customModels) ? config.customModels : [];
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      const result = await persistInstance({
        operation: "upsert",
        instanceId: account.instanceId,
        instance: { ...instance, config: { ...config, customModels: [...existing, model] } },
      });
      if (!mounted.current) return;
      if (result._tag === "Success") onChanged();
      else setError("Could not add the model. Only an administrator of this environment can.");
    } catch {
      if (mounted.current)
        setError("Connection interrupted. Refresh to check whether it was added.");
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  const setTier = (
    instanceId: RoutingPreview["accounts"][number]["instanceId"],
    tier: (typeof tiers)[number]["id"],
    slug: string,
  ) => {
    // Only the person's own choices are saved; every other tier stays automatic.
    const chosen: RoutingLadder = preview.ladders?.[instanceId] ?? {};
    const { [tier]: _removed, ...rest } = chosen;
    const ladder = slug ? { ...rest, [tier]: slug } : rest;
    void save({ routingLadders: { ...preview.ladders, [instanceId]: ladder } });
  };
  const pace = preview.pace;
  const ahead = pace ? Math.round(pace.usedPercent - pace.elapsedPercent) : 0;
  const scorecard = preview.scorecard;
  const accountSummaries: ReadonlyArray<RoutingAccountSummary> = [
    ...preview.accounts,
    ...(preview.autoPilot?.accounts.filter(
      (candidate) =>
        !preview.accounts.some((existing) => existing.instanceId === candidate.instanceId),
    ) ?? []),
  ];
  const last = scorecard?.recent[0];
  const threadDecision = threadId
    ? ((preview.threadDecisions ?? []).reduce<RoutingDecision | null>(
        (latest, candidate) =>
          !latest || candidate.decidedAt >= latest.decidedAt ? candidate : latest,
        null,
      ) ??
      scorecard?.recent.find((candidate) => candidate.threadId === threadId) ??
      null)
    : null;
  const showLastSeparately =
    last !== undefined && (!threadDecision || last.commandId !== threadDecision.commandId);
  const dismissedSkills = preview.dismissedSkills ?? [];
  const threadSkills = [
    ...new Map([
      ...dismissedSkills.map((id) => [id, { id, name: id }] as const),
      ...(preview.threadDecisions ?? [])
        .flatMap(attachedSkillChoices)
        .map((skill) => [skill.id, skill] as const),
    ]).values(),
  ];
  const setSkillDismissed = (name: string, dismissed: boolean) => {
    if (!threadId) return;
    const next = dismissed
      ? [...new Set([...dismissedSkills, name])]
      : dismissedSkills.filter((skill) => skill !== name);
    void save({ autoPilotDismissedSkills: { ...dismissedByThread, [threadId]: next } });
  };
  const saved = savingsSummary(scorecard?.savings);
  const trial = trialSummary(scorecard?.trialSavings);
  const skillsHint =
    preview.skillListing === "selected"
      ? (loadingProblem(preview) ??
        "Jev picks skills for each message. None of them cost tokens until one is used.")
      : "Every provider lists its own skills in every session, used or not.";
  // Measured from when the server took the reading, so the line matches the numbers beside it.
  const forecast = paceForecast(pace, Date.parse(preview.checkedAt));
  const stretching =
    preview.pacing === false
      ? "Turn this on to stretch what is left."
      : preview.autoPilot &&
          (preview.autoPilot.paidUse === "stretch" || preview.autoPilot.paidUse === "cheapest")
        ? "Auto-Pilot is sending simple tasks to another plan or a paid model, and using lighter settings, to stretch it."
        : "Auto-Pilot is using lighter settings to stretch what is left.";
  const paceHint = !pace
    ? "This account reports no weekly allowance."
    : forecast?.runsOutAt != null
      ? `At this pace it runs out ${roughTime(forecast.runsOutAt)}, before it resets ${roughTime(
          forecast.resetsAt,
        )} (${Math.round(pace.usedPercent)}% used, ${pace.elapsedPercent}% of the week gone). ${stretching}`
      : ahead >= 10
        ? `${Math.round(pace.usedPercent)}% used with ${pace.elapsedPercent}% of the week gone. ${stretching}`
        : `On pace: ${Math.round(pace.usedPercent)}% used with ${pace.elapsedPercent}% of the week gone${
            forecast ? `, lasting until it resets ${roughTime(forecast.resetsAt)}` : ""
          }.`;
  return (
    <section aria-label="Auto-Pilot" data-wb-auto-routing="">
      <div data-wb-auto-head="">
        <p>
          {on
            ? "Picks the model and effort for each new thread. A model you pick yourself is left alone."
            : "Messages run on the model you pick."}
        </p>
        <div role="group" aria-label="Auto-Pilot" data-wb-routing-modes="">
          <Button
            size="sm"
            variant={on ? "default" : "outline"}
            aria-pressed={on}
            disabled={busy || on}
            onClick={() => void save({ routingMode: "automatic" })}
          >
            On
          </Button>
          <Button
            size="sm"
            variant={on ? "outline" : "default"}
            aria-pressed={!on}
            disabled={busy || !on}
            onClick={() => void save({ routingMode: "manual" })}
          >
            Off
          </Button>
        </div>
      </div>
      {error && <p role="alert">{error}</p>}
      {!on && preview.autoPilot && (
        <div data-wb-auto-row="">
          <LimitMoveSwitch
            view={preview.autoPilot}
            mayChangeModel={false}
            busy={busy}
            save={save}
          />
        </div>
      )}
      {on && (
        <>
          {threadDecision && (
            <>
              <p data-wb-route-last="" data-wb-route-thread="">
                <span>This thread</span>
                <strong>{pickSummary(threadDecision, accountSummaries)}</strong>
                {threadDecision.applied ? "" : " (not applied)"}
              </p>
              <RoutingDecisionDetails decision={threadDecision} />
            </>
          )}
          {!threadDecision && preview.predicted && (
            <p data-wb-route-last="" data-wb-route-next="">
              <span>{threadId ? "Next message" : "New thread"}</span>
              <strong>{predictionSummary(preview.predicted, accountSummaries)}</strong>
              {preview.predicted.accountReason ? ` (${preview.predicted.accountReason})` : ""}
            </p>
          )}
          {showLastSeparately && (
            <>
              <p data-wb-route-last="">
                <span>Last pick</span>
                <strong>{pickSummary(last, accountSummaries)}</strong>
                {last.applied ? "" : " (not applied)"}
              </p>
              <RoutingDecisionDetails decision={last} />
            </>
          )}
          {scorecard?.daily && (
            <details>
              <summary>Last 24 Hours</summary>
              <p>
                {scorecard.daily.decisions} recorded decisions · {scorecard.daily.retained} kept the
                model · {scorecard.daily.modelChanges} model changes ·{" "}
                {scorecard.daily.accountFailovers} account failovers · {scorecard.daily.escalations}{" "}
                escalations
              </p>
              <p>
                Classification time: {(scorecard.daily.classificationMs / 1000).toFixed(1)} seconds
                total · {scorecard.daily.timeouts} timeouts
                {scorecard.daily.withoutDiagnostics > 0 &&
                  ` · ${scorecard.daily.withoutDiagnostics} older decisions have no timing details`}
              </p>
              <p>
                {scorecard.daily.outcomes.provider_completion} provider completions ·{" "}
                {scorecard.daily.outcomes.verified_success} verified successes ·{" "}
                {scorecard.daily.outcomes.task_quality_failure} evidenced task failures ·{" "}
                {scorecard.daily.outcomes.user_correction} explicit corrections
              </p>
              <p>
                {scorecard.daily.outcomes.quota_failure} usage limits ·{" "}
                {scorecard.daily.outcomes.auth_failure} sign-in failures ·{" "}
                {scorecard.daily.outcomes.infrastructure_failure} infrastructure failures ·{" "}
                {scorecard.daily.outcomes.cancellation} cancellations ·{" "}
                {scorecard.daily.outcomes.unknown} unknown outcomes
              </p>
              <small>
                A completed provider turn is not proof that the task succeeded. Outcomes count
                attempts; decisions count routing choices.
              </small>
            </details>
          )}
          {preview.autoPilotPolicy !== undefined && (
            <div data-wb-auto-row="">
              <label data-wb-routing-check="">
                <input
                  type="checkbox"
                  checked={preview.autoPilotPolicy === "quality-shadow"}
                  disabled={busy}
                  onChange={(event) =>
                    void save({
                      autoPilotPolicy: event.target.checked ? "quality-shadow" : "legacy",
                    })
                  }
                />
                Compare Quality-First Routing
              </label>
              <small>
                Records alternative choices for evaluation. Your current routing still controls
                which model runs.
              </small>
            </div>
          )}
          {saved && (
            <p data-wb-route-last="" data-wb-route-saved="">
              <span>So far</span>
              <strong>{saved.headline}</strong>
            </p>
          )}
          <div data-wb-auto-row="">
            <div role="group" aria-label="Preference" data-wb-routing-modes="">
              {preferences.map((item) => (
                <Button
                  key={item.id}
                  size="sm"
                  variant={item.id === preference ? "default" : "outline"}
                  aria-pressed={item.id === preference}
                  disabled={busy || item.id === preference}
                  onClick={() => void save({ routingPreference: item.id })}
                >
                  {item.label}
                </Button>
              ))}
            </div>
            <small>{preferences.find((item) => item.id === preference)?.detail}</small>
          </div>
          <div data-wb-auto-row="">
            <label data-wb-routing-check="">
              <input
                type="checkbox"
                checked={preview.pacing !== false}
                disabled={busy}
                onChange={(event) => void save({ routingPacing: event.target.checked })}
              />
              Make It Last The Week
            </label>
            <small>{paceHint}</small>
          </div>
          {preview.autoPilot && (
            <AutoPilotAccounts
              view={preview.autoPilot}
              trial={shadow}
              busy={busy}
              save={save}
              onAddModel={addModel}
            />
          )}
          <div data-wb-auto-row="">
            <label data-wb-routing-check="">
              <input
                type="checkbox"
                checked={preview.skillListing === "selected"}
                disabled={busy}
                onChange={(event) =>
                  void save({ skillListing: event.target.checked ? "selected" : "all" })
                }
              />
              Load Only The Skills Each Message Needs
            </label>
            <small>{skillsHint}</small>
          </div>
          <div data-wb-auto-row="">
            <label data-wb-routing-check="">
              <input
                type="checkbox"
                checked={splitThreads !== false}
                disabled={busy}
                onChange={(event) => void save({ autoSplitThreads: event.target.checked })}
              />
              Split A Message With Several Problems Into Threads
            </label>
            <small>
              When a new thread’s first message holds independent problems that are each more than a
              one-liner, each one gets a thread of its own, so none pays for the others’
              conversation. The thread you started keeps your message and a Keep together button
              that runs it all there instead. Needs a paid or local model allowed above to judge it;
              without one, messages run as written.
            </small>
          </div>
          <p data-wb-auto-foot="">
            {preview.jevConfigured
              ? "Judged by Jev."
              : "Judged by built-in rules. Connect a Jev key under Skills, Budget And Accounts for sharper picks."}
            {preview.selectionBudget?.status === "ready" && (
              <span data-wb-jev-spend="">
                {" "}
                Jev spend today: {usd(preview.selectionBudget.spentMicroUsd)} of{" "}
                {usd(preview.selectionBudget.capMicroUsd)}.
              </span>
            )}
          </p>
          {threadId && threadSkills.length > 0 && (
            <details>
              <summary>Automatic Skills In This Thread</summary>
              <p>
                Turn off an irrelevant automatic skill. A skill you explicitly request will still
                load.
              </p>
              {threadSkills.map(({ id, name }) => (
                <label key={id} data-wb-routing-check="">
                  <input
                    type="checkbox"
                    checked={!dismissedSkills.includes(id)}
                    disabled={busy}
                    onChange={(event) => setSkillDismissed(id, !event.target.checked)}
                  />
                  {name}
                </label>
              ))}
            </details>
          )}
          <details>
            <summary>Models And Recent Picks</summary>
            <div data-wb-auto-more="">
              <p>
                Auto-Pilot works out each account’s models from their names and prices. Change a row
                only if a pick looks wrong; Automatic hands it back.
              </p>
              {preview.accounts.map((account) =>
                account.models && account.models.length > 0 ? (
                  <div data-wb-route-ladder="" key={account.instanceId}>
                    <strong>{account.name}</strong>
                    {tiers.map((tier) => {
                      const chosen = preview.ladders?.[account.instanceId]?.[tier.id];
                      const picked = account.models?.find(
                        (model) => model.slug === account.ladder?.[tier.id],
                      );
                      return (
                        <label key={tier.id}>
                          {tier.label}
                          <select
                            disabled={busy}
                            value={chosen ?? ""}
                            onChange={(event) =>
                              setTier(account.instanceId, tier.id, event.target.value)
                            }
                          >
                            <option value="">
                              {chosen
                                ? "Automatic"
                                : picked
                                  ? `Automatic: ${picked.name}`
                                  : "Automatic: effort only"}
                            </option>
                            {account.models?.map((model) => (
                              <option key={model.slug} value={model.slug}>
                                {model.name}
                              </option>
                            ))}
                          </select>
                        </label>
                      );
                    })}
                  </div>
                ) : null,
              )}
              {saved && (
                <div data-wb-route-savings="">
                  <strong>Estimated API-Equivalent Cost Difference</strong>
                  {saved.lines.map((line) => (
                    <span key={line}>{line}</span>
                  ))}
                  <small>{saved.note}</small>
                </div>
              )}
              {scorecard && scorecard.total > 0 && (
                <>
                  <p>
                    {scorecard.total} messages judged · {scorecard.changed} changed ·{" "}
                    {scorecard.overridden} overridden by you
                    {scorecard.split ? ` · ${scorecard.split} split into threads` : ""}
                  </p>
                  <ol data-wb-route-decisions="">
                    {scorecard.recent.map((decision) => (
                      <li key={decision.commandId}>
                        <strong>{pickSummary(decision, accountSummaries)}</strong>
                        <span>
                          {decision.applied ? "Applied" : "Not applied"}
                          {decision.overridden ? " · Overridden" : ""} ·{" "}
                          {new Date(decision.decidedAt).toLocaleString()}
                        </span>
                        <small>{decision.reason}</small>
                        <RoutingDecisionDetails decision={decision} />
                      </li>
                    ))}
                  </ol>
                </>
              )}
              <label data-wb-routing-check="">
                <input
                  type="checkbox"
                  checked={shadow}
                  disabled={busy}
                  onChange={(event) =>
                    void save({ routingMode: event.target.checked ? "shadow" : "automatic" })
                  }
                />
                Trial Run: Record Picks Without Applying Them
              </label>
              {trial && <small data-wb-route-trial="">{trial}</small>}
              {preview.skillListing === "selected" && (
                <p data-wb-skill-providers="">
                  Claude, OpenCode and Antigravity start with no skills listed, and so does Codex
                  when it runs from its own CodeWrench home. Grok stops reading your Claude and
                  Cursor skill folders but still lists skills of its own. A Codex set up to use your
                  own ~/.codex folder directly, and Cursor, which has no setting for this, still
                  list theirs.
                </p>
              )}
              <Button
                size="sm"
                variant="outline"
                onClick={() => void navigate({ to: "/settings/skills" })}
              >
                Open Skills Settings
              </Button>
            </div>
          </details>
        </>
      )}
    </section>
  );
}
