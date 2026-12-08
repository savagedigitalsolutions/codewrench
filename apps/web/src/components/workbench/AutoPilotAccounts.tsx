import { useState } from "react";
import type {
  AutoPilotAccountView,
  AutoPilotBilling,
  AutoPilotPaidUse,
  AutoPilotPlanAdvice,
  AutoPilotView,
  ServerSettingsPatch,
} from "@t3tools/contracts";

const paidChoices: ReadonlyArray<{ id: AutoPilotPaidUse; label: string; detail: string }> = [
  { id: "never", label: "Never", detail: "Threads start only on your plans." },
  {
    id: "fallback",
    label: "Only when my plans run out",
    detail: "A paid model is used only when every plan is out of allowance or unavailable.",
  },
  {
    id: "stretch",
    label: "Simple tasks, to stretch my plans",
    detail:
      "When a plan is running ahead of its week, simple tasks go to another plan with room, then to the cheapest paid model.",
  },
  {
    id: "cheapest",
    label: "Whenever it is cheapest",
    detail:
      "Simple and everyday work goes to a paid model strong enough for it; hard work stays on your plans.",
  },
];

const billingLabel: Record<AutoPilotBilling, string> = {
  subscription: "Plan",
  paid: "Paid per use",
  free: "Local",
};
const tierLabel = { basic: "Simple", standard: "Everyday", advanced: "Hard" } as const;

const dollars = (value: number) =>
  !Number.isFinite(value)
    ? "unknown"
    : value < 0.01 && value > 0
      ? "under $0.01"
      : `$${value.toFixed(2)}`;

function checkText(check: AutoPilotAccountView["models"][number]["check"]) {
  if (!check) return null;
  if (check.state === "passed") return "Checked";
  if (check.state === "failed") return `Check failed${check.detail ? `: ${check.detail}` : ""}`;
  return "Checking…";
}

/**
 * The switch for moving a thread whose plan hit a usage limit. It is shown with Auto-Pilot on or
 * off: off, or without leave to change the chosen model, the move keeps the thread's model.
 */
export function LimitMoveSwitch({
  view,
  mayChangeModel,
  busy,
  save,
}: {
  view: Pick<AutoPilotView, "failover" | "paidUse">;
  mayChangeModel: boolean;
  busy: boolean;
  save: (patch: ServerSettingsPatch) => Promise<void>;
}) {
  return (
    <>
      <label data-wb-routing-check="">
        <input
          type="checkbox"
          checked={view.failover}
          disabled={busy}
          onChange={(event) => void save({ autoPilotFailover: event.target.checked })}
        />
        Move A Thread When Its Plan Hits A Limit
      </label>
      <small>
        {mayChangeModel
          ? `Instead of waiting hours for the reset, the thread continues on another plan with room${
              view.paidUse === "never" ? "" : ", or on a paid model as set above"
            }, with the conversation so far handed over. Pick a model in the thread to move it back.`
          : "Instead of waiting hours for the reset, the thread continues on another plan that has room for the same model, with the conversation so far handed over. The model never changes; with no such plan the thread waits for the reset."}
      </small>
    </>
  );
}

/**
 * Which accounts Auto-Pilot may start threads on, and whether it may spend on pay-per-token ones.
 * Paid and local models are listed with their tier, price and check, because those decide whether
 * Auto-Pilot will use them.
 */
export function AutoPilotAccounts({
  view,
  busy,
  save,
  onAddModel,
  trial = false,
}: {
  view: AutoPilotView;
  /** Trial Run applies no pick, so a limit move keeps the model there too. */
  trial?: boolean;
  busy: boolean;
  save: (patch: ServerSettingsPatch) => Promise<void>;
  /** Adds a model the account's endpoint lists to that account's own settings. */
  onAddModel?: (account: AutoPilotAccountView, model: string) => Promise<void>;
}) {
  // What the person is typing; the saved limit shows whenever they are not.
  const [draft, setDraft] = useState<string | null>(null);
  const [unattendedDraft, setUnattendedDraft] = useState<string | null>(null);
  const [planDraft, setPlanDraft] = useState<string | null>(null);
  const cap = draft ?? String(view.dailyCapUsd);
  const unattendedCap = unattendedDraft ?? String(view.unattendedCapUsd);
  const planPrice = planDraft ?? String(view.planUsdPerMonth);
  const subscriptionAccounts = view.accounts.filter(
    (account) => account.billing === "subscription",
  );
  const paidAccounts = view.accounts.filter((account) => account.billing !== "subscription");
  const current = paidChoices.find((choice) => choice.id === view.paidUse) ?? paidChoices[0]!;
  // Settings merge per account, so only the account that changed is sent.
  const setUse = (account: AutoPilotAccountView, use: boolean) =>
    void save({ autoPilotAccounts: { [account.instanceId]: { use } } });
  const commitCap = () => {
    const value = Number(cap);
    setDraft(null);
    if (cap.trim() === "" || !Number.isFinite(value) || value < 0 || value > 1000) return;
    if (value !== view.dailyCapUsd) void save({ autoPilotDailyCapUsd: value });
  };
  const commitPlanPrice = () => {
    const value = Number(planPrice);
    setPlanDraft(null);
    if (planPrice.trim() === "" || !Number.isFinite(value) || value < 0 || value > 100000) return;
    if (value !== view.planUsdPerMonth) void save({ autoPilotPlanUsdPerMonth: value });
  };
  const commitUnattendedCap = () => {
    const value = Number(unattendedCap);
    setUnattendedDraft(null);
    if (unattendedCap.trim() === "" || !Number.isFinite(value) || value < 0 || value > 1000) return;
    if (value !== view.unattendedCapUsd) void save({ autoPilotUnattendedCapUsd: value });
  };
  const plan = view.plan;
  const week = view.week;
  const weekLine =
    week && (week.moves > 0 || week.paidUsd > 0)
      ? `This week Auto-Pilot moved ${week.moves} thread${week.moves === 1 ? "" : "s"}${
          week.moves > 0
            ? ` (${[
                week.toPlans > 0 ? `${week.toPlans} to another plan` : null,
                week.toPaid > 0 ? `${week.toPaid} to a paid model` : null,
                week.afterLimit > 0 ? `${week.afterLimit} after a limit` : null,
              ]
                .filter(Boolean)
                .join(", ")})`
            : ""
        }; paid models cost ${dollars(week.paidUsd)}.`
      : null;
  return (
    <div data-wb-auto-row="" data-wb-autopilot-paid="">
      {weekLine && <p data-wb-autopilot-week="">{weekLine}</p>}
      {plan && <PlanAdvice plan={plan} accounts={view.accounts} />}
      <label data-wb-autopilot-field="">
        <span>Paid Models</span>
        <select
          value={view.paidUse}
          disabled={busy}
          onChange={(event) =>
            void save({ autoPilotPaidUse: event.target.value as AutoPilotPaidUse })
          }
        >
          {paidChoices.map((choice) => (
            <option key={choice.id} value={choice.id}>
              {choice.label}
            </option>
          ))}
        </select>
      </label>
      <small>{current.detail}</small>
      {view.paidUse !== "never" && (
        <>
          <label data-wb-autopilot-field="">
            <span>Daily Limit</span>
            <span data-wb-autopilot-money="">
              $
              <input
                type="number"
                inputMode="decimal"
                min={0}
                max={1000}
                step={1}
                value={cap}
                disabled={busy}
                aria-label="Daily limit in dollars for paid models"
                onChange={(event) => setDraft(event.target.value)}
                onBlur={commitCap}
                onKeyDown={(event) => {
                  if (event.key === "Enter") commitCap();
                }}
              />
            </span>
          </label>
          <small data-wb-autopilot-spent="">
            Paid today: {dollars(view.spentTodayUsd)} of {dollars(view.dailyCapUsd)}. Checked before
            every paid turn, so the limit holds inside a thread too, not only when one starts.
          </small>
          {view.unpricedToday > 0 && (
            <small data-wb-autopilot-unpriced="">
              {view.unpricedToday === 1
                ? "A turn today ran on a model with no known price"
                : `${view.unpricedToday} turns today ran on a model with no known price`}
              , so today's spend is unknown and paid turns are paused until it has one.
            </small>
          )}
          <label data-wb-autopilot-field="">
            <span>Unattended Limit</span>
            <span data-wb-autopilot-money="">
              $
              <input
                type="number"
                inputMode="decimal"
                min={0}
                max={1000}
                step={1}
                value={unattendedCap}
                disabled={busy}
                aria-label="Daily limit in dollars for paid turns nobody started"
                onChange={(event) => setUnattendedDraft(event.target.value)}
                onBlur={commitUnattendedCap}
                onKeyDown={(event) => {
                  if (event.key === "Enter") commitUnattendedCap();
                }}
              />
            </span>
          </label>
          <small data-wb-autopilot-unattended="">
            Nobody started by hand today: {dollars(view.unattendedTodayUsd)} of{" "}
            {dollars(view.unattendedCapUsd)}. Scheduled tasks, subagents and restarts count here,
            under the daily limit above. Zero turns this separate limit off.
          </small>
          <label data-wb-autopilot-field="">
            <span>Monthly Plan</span>
            <span data-wb-autopilot-money="">
              $
              <input
                type="number"
                inputMode="decimal"
                min={0}
                max={100000}
                step={10}
                value={planPrice}
                disabled={busy}
                aria-label="Monthly price in dollars of a second plan"
                onChange={(event) => setPlanDraft(event.target.value)}
                onBlur={commitPlanPrice}
                onKeyDown={(event) => {
                  if (event.key === "Enter") commitPlanPrice();
                }}
              />
            </span>
          </label>
          <small>
            Compared with pay-per-token spend. Zero turns the comparison off, and the comparison
            never changes a setting.
          </small>
          <small>
            Work sent to a paid model goes to that company and is billed by it. Check its data
            policy before sending private code.
          </small>
        </>
      )}
      <label data-wb-routing-check="">
        <input
          type="checkbox"
          checked={view.changeModelChoice}
          disabled={busy}
          onChange={(event) => void save({ autoPilotChangeModelChoice: event.target.checked })}
        />
        Let Auto-Pilot Change The Model I Choose
      </label>
      <small>
        {view.changeModelChoice
          ? "Auto-Pilot may start a message on another model when that fits better."
          : "A model picked in the composer runs as picked, from the first message on."}
      </small>
      <LimitMoveSwitch
        view={view}
        mayChangeModel={view.changeModelChoice && !trial}
        busy={busy}
        save={save}
      />
      {subscriptionAccounts.length > 1 && (
        <AccountOrder
          title="Plan Order"
          detail="Tried in this order when plans have the same remaining allowance. A plan with more room left still goes first."
          order={view.endpointOrder}
          accounts={subscriptionAccounts}
          busy={busy}
          save={save}
        />
      )}
      {paidAccounts.length > 1 && (
        <AccountOrder
          title="Endpoint Order"
          detail="Tried in this order when their prices are within 10% of each other. Beyond that the cheaper endpoint still wins, and a free local model always comes first."
          order={view.endpointOrder}
          accounts={paidAccounts}
          busy={busy}
          save={save}
        />
      )}
      <ul data-wb-autopilot-accounts="" aria-label="Accounts Auto-Pilot may use">
        {view.accounts.map((account) => (
          <li key={account.instanceId}>
            <label data-wb-routing-check="">
              <input
                type="checkbox"
                checked={account.use}
                disabled={busy}
                onChange={(event) => setUse(account, event.target.checked)}
              />
              {account.name}
              <span data-wb-autopilot-billing="">{billingLabel[account.billing]}</span>
            </label>
            {account.autoModeBills && (
              <small data-wb-autopilot-automode="">
                Auto mode asks this endpoint whether each action is safe, and that question is
                billed as another request on every turn. A thread set to Auto runs as Accept Edits
                here instead: file edits are applied without asking, and anything else waits for
                you. Full Access is unchanged.
              </small>
            )}
            {account.billing !== "subscription" && account.use && (
              <ul data-wb-autopilot-models="">
                {account.models.map((model) => (
                  <li key={model.slug}>
                    <span>{model.name}</span>
                    <span>{model.tier ? tierLabel[model.tier] : "No tier"}</span>
                    {model.inputPerMillionUsd !== null && model.outputPerMillionUsd !== null && (
                      <span>
                        ${model.inputPerMillionUsd} in / ${model.outputPerMillionUsd} out per
                        million
                      </span>
                    )}
                    {model.tier && <span>{checkText(model.check)}</span>}
                    {model.heldBack && model.record && (
                      <span data-wb-autopilot-held="">
                        Held back: {model.record.problems} of {model.record.picks} recent picks
                        failed or were changed by hand
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {account.billing === "paid" &&
              account.use &&
              onAddModel &&
              account.available &&
              account.available.length > 0 && (
                <AddModel account={account} busy={busy} onAddModel={onAddModel} />
              )}
          </li>
        ))}
      </ul>
      {paidAccounts.length === 0 && (
        <small>No paid or local accounts are connected. Add one under Settings → Providers.</small>
      )}
    </div>
  );
}

/**
 * Pay-per-token spend next to a monthly plan. It is a comparison of prices and nothing more: the
 * daily split is shown so the projection has a visible cause, not just a total.
 */
function PlanAdvice({
  plan,
  accounts,
}: {
  plan: AutoPilotPlanAdvice;
  accounts: ReadonlyArray<AutoPilotAccountView>;
}) {
  const name = (instanceId: AutoPilotPlanAdvice["byInstance"][number]["instanceId"]) =>
    accounts.find((account) => account.instanceId === instanceId)?.name ?? instanceId;
  const cacheShare = (day: AutoPilotPlanAdvice["days"][number]) =>
    day.inputTokens > 0 ? Math.round((day.cachedTokens / day.inputTokens) * 100) : 0;
  return (
    <div data-wb-autopilot-plan="">
      <p data-wb-autopilot-verdict="">
        {plan.suggestsPlan
          ? `At this pace pay-per-token costs ${dollars(plan.projectedUsdPerMonth)} a month, and a plan at ${dollars(plan.planUsdPerMonth)} is cheaper by ${dollars(plan.savingsUsdPerMonth)} a month.`
          : `At this pace pay-per-token costs ${dollars(plan.projectedUsdPerMonth)} a month, under the ${dollars(plan.planUsdPerMonth)} plan.`}
      </p>
      <small data-wb-autopilot-mtd="">
        Billed this month so far: {dollars(plan.monthToDateUsd)}. The month is the last seven days
        at this pace.
      </small>
      {plan.notice && (
        <small data-wb-autopilot-notice="">
          Shown once a week: at this pace a second plan would cost less than pay-per-token.
        </small>
      )}
      <ul data-wb-autopilot-plan-split="" aria-label="Billed spend by account this week">
        {plan.byInstance.map((entry) => (
          <li key={entry.instanceId}>
            {name(entry.instanceId)}: {dollars(entry.usd)} over {entry.turns} turn
            {entry.turns === 1 ? "" : "s"}
          </li>
        ))}
      </ul>
      <ul data-wb-autopilot-plan-days="" aria-label="Billed spend by day this week">
        {plan.days.map((day) => (
          <li key={day.day}>
            {day.day}: {dollars(day.usd)} over {day.turns} turn{day.turns === 1 ? "" : "s"},{" "}
            {day.inputTokens} tokens read, {cacheShare(day)}% cached
          </li>
        ))}
      </ul>
      {plan.unpricedTurns > 0 && (
        <small>
          {plan.unpricedTurns === 1 ? "One turn" : `${plan.unpricedTurns} turns`} in that time ran
          on a model with no known price, so both figures are a floor.
        </small>
      )}
    </div>
  );
}

/**
 * The order Auto-Pilot uses to break ties within a billing group (subscription plans at equal
 * remaining allowance, or paid/local endpoints priced within ten percent of each other). Saving a
 * move keeps any IDs already saved for the other group intact inside `autoPilotEndpointOrder`.
 */
function AccountOrder({
  title,
  detail,
  order,
  accounts,
  busy,
  save,
}: {
  title: string;
  detail: string;
  order: ReadonlyArray<AutoPilotAccountView["instanceId"]>;
  accounts: ReadonlyArray<AutoPilotAccountView>;
  busy: boolean;
  save: (patch: ServerSettingsPatch) => Promise<void>;
}) {
  const rank = (instanceId: AutoPilotAccountView["instanceId"]) => {
    const index = order.indexOf(instanceId);
    return index === -1 ? Number.POSITIVE_INFINITY : index;
  };
  // Listed accounts first in their saved order, then any the list has never named, so every
  // account in the group shows and a move can always send the group's complete order.
  const listed = accounts
    .map((account, index) => ({ account, index, rank: rank(account.instanceId) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((item) => item.account);
  const move = (instanceId: AutoPilotAccountView["instanceId"], direction: -1 | 1) => {
    const next = listed.map((account) => account.instanceId);
    const from = next.indexOf(instanceId);
    const to = from + direction;
    if (from < 0 || to < 0 || to >= next.length) return;
    [next[from], next[to]] = [next[to]!, next[from]!];
    const groupIds = new Set(next);
    const preserved = order.filter((id) => !groupIds.has(id));
    void save({ autoPilotEndpointOrder: [...next, ...preserved] });
  };
  return (
    <div data-wb-autopilot-order="">
      <span>{title}</span>
      <ol>
        {listed.map((account, index) => (
          <li key={account.instanceId}>
            <span>{account.name}</span>
            <span data-wb-autopilot-billing="">{billingLabel[account.billing]}</span>
            <button
              type="button"
              disabled={busy || index === 0}
              aria-label={`Move ${account.name} up`}
              onClick={() => move(account.instanceId, -1)}
            >
              ↑
            </button>
            <button
              type="button"
              disabled={busy || index === listed.length - 1}
              aria-label={`Move ${account.name} down`}
              onClick={() => move(account.instanceId, 1)}
            >
              ↓
            </button>
          </li>
        ))}
      </ol>
      <small>{detail}</small>
    </div>
  );
}

/** Picks one more model from the list the account's endpoint publishes. */
function AddModel({
  account,
  busy,
  onAddModel,
}: {
  account: AutoPilotAccountView;
  busy: boolean;
  onAddModel: (account: AutoPilotAccountView, model: string) => Promise<void>;
}) {
  const [model, setModel] = useState("");
  const listId = `wb-autopilot-models-${account.instanceId}`;
  const known = new Set(account.available ?? []);
  return (
    <form
      data-wb-autopilot-add=""
      onSubmit={(event) => {
        event.preventDefault();
        if (!known.has(model)) return;
        void onAddModel(account, model).then(() => setModel(""));
      }}
    >
      <input
        list={listId}
        value={model}
        disabled={busy}
        placeholder="Add a model, e.g. deepseek"
        aria-label={`Add a model to ${account.name}`}
        onChange={(event) => setModel(event.target.value)}
      />
      <datalist id={listId}>
        {(account.available ?? []).map((slug) => (
          <option key={slug} value={slug} />
        ))}
      </datalist>
      <button type="submit" disabled={busy || !known.has(model)}>
        Add
      </button>
    </form>
  );
}
