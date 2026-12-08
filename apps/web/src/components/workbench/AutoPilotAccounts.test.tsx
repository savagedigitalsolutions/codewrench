import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { ProviderInstanceId, type AutoPilotView } from "@t3tools/contracts";
import { AutoPilotAccounts } from "./AutoPilotAccounts";

const claude = ProviderInstanceId.make("claude");
const openrouter = ProviderInstanceId.make("openrouter");
const local = ProviderInstanceId.make("local");
const view = (over: Partial<AutoPilotView> = {}): AutoPilotView => ({
  paidUse: "stretch",
  dailyCapUsd: 5,
  spentTodayUsd: 0.0412,
  unpricedToday: 0,
  unattendedCapUsd: 2,
  unattendedTodayUsd: 0.01,
  failover: true,
  changeModelChoice: false,
  planUsdPerMonth: 200,
  endpointOrder: [],
  accounts: [
    {
      instanceId: claude,
      name: "Claude",
      billing: "subscription",
      billingSet: false,
      use: true,
      models: [],
    },
    {
      instanceId: openrouter,
      name: "OpenRouter",
      billing: "paid",
      billingSet: false,
      use: true,
      models: [
        {
          slug: "deepseek/deepseek-v4.1-flash-1017",
          name: "deepseek/deepseek-v4.1-flash-1017",
          tier: "basic",
          inputPerMillionUsd: 0.15,
          outputPerMillionUsd: 0.6,
          check: { state: "passed", checkedAt: "2026-10-19T00:00:00.000Z", detail: null },
        },
      ],
    },
    {
      instanceId: local,
      name: "Local (Uncensored Qwen)",
      billing: "free",
      billingSet: false,
      use: false,
      models: [],
    },
  ],
  ...over,
});

let renderer: ReactTestRenderer | null = null;
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = null;
});
const render = (value: AutoPilotView, save = vi.fn(async () => {})) => {
  act(() => {
    renderer = create(<AutoPilotAccounts view={value} busy={false} save={save} />);
  });
  const text = () =>
    JSON.stringify(renderer!.toJSON())
      .replace(/"[a-zA-Z-]+":/g, "")
      .replace(/[{}[\],"]+/g, " ");
  return { save, text, root: renderer!.root };
};

it("shows each account's billing, the paid model's tier, price and check, and today's spend", () => {
  const { text } = render(view());
  expect(text()).toContain("Paid per use");
  expect(text()).toContain("Local");
  expect(text()).toContain("Simple");
  expect(text()).toContain("$ 0.15  in / $ 0.6  out per million");
  expect(text()).toContain("Checked");
  expect(text()).toContain("Paid today:  $0.04  of  $5.00");
});

it("saves the paid setting and only the account that changed", () => {
  const { save, root } = render(view());
  act(() => {
    root.findByType("select").props.onChange({ target: { value: "never" } });
  });
  expect(save).toHaveBeenCalledWith({ autoPilotPaidUse: "never" });
  const boxes = root.findAll((node) => node.type === "input" && node.props.type === "checkbox");
  // Two switches for Auto-Pilot itself, then one box per account: Claude, OpenRouter, Local.
  act(() => {
    boxes[4]!.props.onChange({ target: { checked: true } });
  });
  expect(save).toHaveBeenLastCalledWith({ autoPilotAccounts: { [local]: { use: true } } });
});

it("saves whether Auto-Pilot may change the model the person picked", () => {
  const { save, root, text } = render(view());
  expect(text()).toContain("from the first message on");
  const boxes = root.findAll((node) => node.type === "input" && node.props.type === "checkbox");
  act(() => boxes[0]!.props.onChange({ target: { checked: true } }));
  expect(save).toHaveBeenCalledWith({ autoPilotChangeModelChoice: true });
});

it("keeps a bad daily limit from being saved", () => {
  const { save, root } = render(view());
  const input = root.findByProps({ "aria-label": "Daily limit in dollars for paid models" });
  act(() => input.props.onChange({ target: { value: "-3" } }));
  act(() => input.props.onBlur());
  expect(save).not.toHaveBeenCalled();
  act(() =>
    root
      .findByProps({ "aria-label": "Daily limit in dollars for paid models" })
      .props.onChange({ target: { value: "8" } }),
  );
  act(() =>
    root.findByProps({ "aria-label": "Daily limit in dollars for paid models" }).props.onBlur(),
  );
  expect(save).toHaveBeenCalledWith({ autoPilotDailyCapUsd: 8 });
});

it("shows the unattended limit and says when unknown prices pause paid turns", () => {
  const { text } = render(view({ unattendedTodayUsd: 0.42, unpricedToday: 2 }));
  const line = text().slice(text().indexOf("Nobody started by hand today"));
  expect(line).toContain("$0.42");
  expect(line).toContain("$2.00");
  expect(text()).toContain("2 turns today ran on a model with no known price");
  act(() => renderer?.unmount());
  renderer = null;
  expect(render(view()).text()).not.toContain("no known price");
});

it("saves the unattended limit", () => {
  const { save, root } = render(view());
  const input = root.findByProps({
    "aria-label": "Daily limit in dollars for paid turns nobody started",
  });
  act(() => input.props.onChange({ target: { value: "3.5" } }));
  act(() => input.props.onBlur());
  expect(save).toHaveBeenCalledWith({ autoPilotUnattendedCapUsd: 3.5 });
});

it("says when Auto mode bills an extra request on an account's endpoint", () => {
  const flagged = (autoModeBills: boolean) => {
    const base = view();
    return {
      ...base,
      accounts: base.accounts.map((account) =>
        account.instanceId === openrouter ? { ...account, autoModeBills } : account,
      ),
    };
  };
  const { text } = render(flagged(true));
  expect(text()).toContain("billed as another request on every turn");
  expect(text()).toContain("runs as Accept Edits here instead");
  act(() => renderer?.unmount());
  renderer = null;
  expect(render(flagged(false)).text()).not.toContain("billed as another request");
});

const plan = {
  planUsdPerMonth: 200,
  projectedUsdPerMonth: 340.5,
  monthToDateUsd: 61.2,
  suggestsPlan: true,
  savingsUsdPerMonth: 140.5,
  byInstance: [
    { instanceId: openrouter, usd: 40, turns: 12 },
    { instanceId: local, usd: 0.5, turns: 1 },
  ],
  days: [
    { day: "2026-10-22", usd: 40, turns: 12, inputTokens: 2_000, cachedTokens: 1_500 },
    { day: "2026-10-23", usd: 0.5, turns: 1, inputTokens: 0, cachedTokens: 0 },
  ],
  unpricedTurns: 1,
  notice: false,
};

it("compares pay-per-token spend with a plan and shows what is behind the figure", () => {
  const { text } = render(view({ plan }));
  expect(text()).toContain("costs $340.50 a month");
  expect(text()).toContain("is cheaper by $140.50 a month");
  expect(text()).toMatch(/Billed this month so far:\s+\$61\.20/);
  expect(text()).toMatch(/OpenRouter\s*:\s+\$40\.00\s+over\s+12\s+turn/);
  expect(text()).toMatch(
    /2026-10-22\s*:\s+\$40\.00\s+over\s+12\s+turn\s*s\s+2000\s+tokens read\s+75\s*% cached/,
  );
  expect(text()).toMatch(/One turn\s+in that time ran on a model with no known price/);
  // The notice waits for the week's first read.
  expect(text()).not.toContain("Shown once a week");
  act(() => renderer?.unmount());
  renderer = null;
  expect(render(view({ plan: { ...plan, notice: true } })).text()).toContain("Shown once a week");
});

it("says when pay-per-token is under the plan price", () => {
  const { text } = render(
    view({
      plan: { ...plan, projectedUsdPerMonth: 12, suggestsPlan: false, savingsUsdPerMonth: 0 },
    }),
  );
  expect(text()).toMatch(/costs \$12\.00 a month\s+under the \$200\.00 plan/);
  expect(text()).not.toContain("cheaper by");
});

it("saves the plan price it compares against", () => {
  const { save, root } = render(view());
  const input = root.findByProps({ "aria-label": "Monthly price in dollars of a second plan" });
  act(() => input.props.onChange({ target: { value: "150" } }));
  act(() =>
    root.findByProps({ "aria-label": "Monthly price in dollars of a second plan" }).props.onBlur(),
  );
  expect(save).toHaveBeenCalledWith({ autoPilotPlanUsdPerMonth: 150 });
});

it("hides the limit and spend when paid models are off", () => {
  const { text } = render(view({ paidUse: "never" }));
  expect(text()).not.toContain("Paid today");
  expect(text()).toContain("Threads start only on your plans.");
});

it("reorders endpoints, sending the whole order", () => {
  const first = render(view({ endpointOrder: [openrouter, local] }));
  expect(first.root.findByProps({ "aria-label": "Move OpenRouter up" }).props.disabled).toBe(true);
  expect(
    first.root.findByProps({ "aria-label": "Move Local (Uncensored Qwen) down" }).props.disabled,
  ).toBe(true);
  act(() =>
    first.root.findByProps({ "aria-label": "Move Local (Uncensored Qwen) up" }).props.onClick(),
  );
  expect(first.save).toHaveBeenCalledWith({ autoPilotEndpointOrder: [local, openrouter] });
  // Listed first in their saved order, then any endpoint the order has never named.
  const unnamed = render(view());
  act(() =>
    unnamed.root.findByProps({ "aria-label": "Move Local (Uncensored Qwen) up" }).props.onClick(),
  );
  expect(unnamed.save).toHaveBeenCalledWith({ autoPilotEndpointOrder: [local, openrouter] });
});

it("saves the move-on-limit switch", () => {
  const { save, root } = render(view());
  // The model-choice switch comes first, then this one.
  const box = root.findAll((node) => node.type === "input" && node.props.type === "checkbox")[1]!;
  expect(box.props.checked).toBe(true);
  act(() => box.props.onChange({ target: { checked: false } }));
  expect(save).toHaveBeenCalledWith({ autoPilotFailover: false });
});

it("sums up the week, says which models are held back, and adds a listed model", async () => {
  const onAddModel = vi.fn(async () => {});
  const base = view();
  const withLearning: AutoPilotView = {
    ...base,
    week: { moves: 5, toPlans: 2, toPaid: 3, afterLimit: 1, paidUsd: 0.31 },
    accounts: base.accounts.map((account) =>
      account.instanceId === openrouter
        ? {
            ...account,
            available: ["deepseek/deepseek-v4-pro", "z-ai/glm-5.3-flash"],
            models: account.models.map((model) => ({
              ...model,
              record: { picks: 12, problems: 5 },
              heldBack: true,
            })),
          }
        : account,
    ),
  };
  act(() => {
    renderer = create(
      <AutoPilotAccounts view={withLearning} busy={false} save={vi.fn()} onAddModel={onAddModel} />,
    );
  });
  const text = JSON.stringify(renderer!.toJSON());
  expect(text).toContain("This week Auto-Pilot moved ");
  expect(text).toContain("2 to another plan, 3 to a paid model, 1 after a limit");
  expect(text).toContain("Held back: ");
  const input = renderer!.root.findByProps({ "aria-label": "Add a model to OpenRouter" });
  act(() => input.props.onChange({ target: { value: "not-listed" } }));
  const form = renderer!.root.findByProps({ "data-wb-autopilot-add": "" });
  await act(async () => form.props.onSubmit({ preventDefault() {} }));
  expect(onAddModel).not.toHaveBeenCalled();
  act(() =>
    renderer!.root
      .findByProps({ "aria-label": "Add a model to OpenRouter" })
      .props.onChange({ target: { value: "deepseek/deepseek-v4-pro" } }),
  );
  await act(async () =>
    renderer!.root
      .findByProps({ "data-wb-autopilot-add": "" })
      .props.onSubmit({ preventDefault() {} }),
  );
  expect(onAddModel).toHaveBeenCalledWith(
    expect.objectContaining({ instanceId: openrouter }),
    "deepseek/deepseek-v4-pro",
  );
});

it("reorders subscription plans in Plan Order while preserving saved paid endpoint order", () => {
  const agCs = ProviderInstanceId.make("antigravity");
  const agRm = ProviderInstanceId.make("antigravity_antigravity_rm");
  const base = view();
  const withTwoPlans = view({
    endpointOrder: [openrouter, local],
    accounts: [
      {
        instanceId: agCs,
        name: "Antigravity - CS",
        billing: "subscription",
        billingSet: false,
        use: true,
        models: [],
      },
      {
        instanceId: agRm,
        name: "Antigravity - RM",
        billing: "subscription",
        billingSet: false,
        use: true,
        models: [],
      },
      ...base.accounts.filter((account) => account.billing !== "subscription"),
    ],
  });
  const rendered = render(withTwoPlans);
  expect(rendered.text()).toContain("Plan Order");
  expect(rendered.text()).toContain("Endpoint Order");
  act(() =>
    rendered.root.findByProps({ "aria-label": "Move Antigravity - RM up" }).props.onClick(),
  );
  expect(rendered.save).toHaveBeenCalledWith({
    autoPilotEndpointOrder: [agRm, agCs, openrouter, local],
  });

  // Moving a paid endpoint preserves the saved subscription plan order.
  act(() => renderer?.unmount());
  renderer = null;
  const renderedPaid = render({
    ...withTwoPlans,
    endpointOrder: [agRm, agCs, openrouter, local],
  });
  act(() =>
    renderedPaid.root
      .findByProps({ "aria-label": "Move Local (Uncensored Qwen) up" })
      .props.onClick(),
  );
  expect(renderedPaid.save).toHaveBeenCalledWith({
    autoPilotEndpointOrder: [local, openrouter, agRm, agCs],
  });
});
