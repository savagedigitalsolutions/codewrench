import type { Director2Settings, EnvironmentId } from "@t3tools/contracts";
import { useId, useState } from "react";

import { Switch } from "../../ui/switch";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import { useDirector2Settings, useSaveDirector2Settings } from "./useDirector2";

type SwitchKey = keyof Director2Settings;

/** One row per switch: what it does, and what turning it on costs or risks. */
const DIRECTOR_SWITCHES: ReadonlyArray<{
  readonly key: SwitchKey;
  readonly label: string;
  readonly does: string;
  readonly costs: string;
  /** Asked before turning it on. */
  readonly confirm?: string;
}> = [
  {
    key: "enabled",
    label: "New Director",
    does: "Shows Inbox, Work and Team. Open Tools for Sessions and Computers. The Director plans your outcomes and assigns work to your agents.",
    costs:
      "Uses model time, up to the daily spending limit you set. Run setup first so it knows its agent and limits.",
  },
  {
    key: "shadow",
    label: "Suggest mode",
    does: "The Director records what it would do and starts nothing on its own.",
    costs:
      "Turning this off lets it start work by itself within your limits. It still asks before anything on the always-ask list.",
  },
  {
    key: "computers",
    label: "Agent computers",
    does: "Gives each agent its own computer on the server, which you can watch and take over from Computers.",
    costs:
      "Up to 4 GB of server memory per running computer. The server needs a one-time setup before computers can start.",
  },
  {
    key: "sharedBrowser",
    label: "Shared signed-in browser",
    does: "Web pages the agents open use one browser on the server that keeps your sign-ins. Sign in once from Computers and every new thread opens the site signed in.",
    costs:
      "Any agent with a shell on this server can read those saved sign-ins or drive that browser and act as you on those sites. Gmail, file and chrome pages are blocked in it. One computer slot is kept for it.",
    confirm:
      "Turn on the shared signed-in browser? Every thread's web pages will open in one browser that keeps your sign-ins, and any agent with a shell here could use them. Gmail is blocked in it.",
  },
  {
    key: "hostControlMac",
    label: "Let agents control your Mac",
    does: "Any of your agents can use apps on your Mac when you allow it: it asks you each time, and Esc stops it.",
    costs:
      "It sees and clicks the apps you allow. Mail, messages, passwords and banking stay blocked, and every action is logged.",
    confirm:
      "Let your agents control your Mac? They will still ask you each time, Esc stops it, and mail, messages, passwords and banking stay blocked.",
  },
  {
    key: "hostControlWindows",
    label: "Let agents control your Windows PC",
    does: "Any of your agents can use apps on your PC when you allow it: it asks you each time, and Esc stops it.",
    costs:
      "It sees and clicks the apps you allow, but not admin windows. Mail, messages, passwords and banking stay blocked, and every action is logged.",
    confirm:
      "Let your agents control your Windows PC? They will still ask you each time, Esc stops it, and mail, messages, passwords and banking stay blocked.",
  },
  {
    key: "voiceComputer",
    label: "Spoken Commands on Your Computer",
    does: "When you talk to the Director in the desktop app, short commands run at once on the computer you speak from: open or switch to an app, type, scroll, close a window, undo and stop. No AI model is used for them.",
    costs:
      "It needs the switch for your Mac or your PC above. Unless you trust that computer, it asks you first. Mail, messages, passwords and banking stay blocked.",
  },
  {
    key: "scoutThreads",
    label: "Scout: stalled work",
    does: "The Director looks for work that stopped: agents' conversations that failed mid-task, pull requests left green or failing, and agent-state next steps nobody picked up. Agent sessions appear together in the daily digest.",
    costs:
      "Each piece uses model time within your daily limit, at most $5 each, and the scout adds at most 4 open pieces and 6 a day per source. Merges go through the usual finish script.",
  },
  {
    key: "sessionSweep",
    label: "Act on Session Findings",
    does: "Stalled work lists proposed session actions in the daily digest. Turn this on to let the Director resume stopped work, answer a question covered by the rules, or settle a finished child.",
    costs: "Resumed work uses model time. Suggest mode and scout dry run still prevent changes.",
  },
  {
    key: "scoutLeads",
    label: "Scout: leads waiting for a reply",
    does: "Leads waiting for an answer get researched and a reply drafted, with every fact sourced. It never sends: the draft waits for you to approve and send it.",
    costs: "Needs a leads check installed on the server. Uses model time per draft.",
  },
  {
    key: "scoutHealth",
    label: "Scout: health and errors",
    does: "Failed scheduled tasks, many conversations failing at once, a model provider failing or signed out, and what the installed health checks report (sites, SEO alerts). The Director fixes the cause and proves it.",
    costs:
      "Uses model time per fix. Anything that needs your sign-in, a key or a payment comes back to you as a question.",
  },
  {
    key: "scoutGoals",
    label: "Scout: your goals",
    does: "Each agent goal becomes an outcome on the board, and once a day the Director plans the next steps for goals with nothing open.",
    costs: "One planning turn a day per quiet goal, plus the work it plans.",
  },
  {
    key: "scoutDryRun",
    label: "Scout dry run",
    does: "The scout only writes what it would add or close to the timeline, so you can check it finds one item per real problem.",
    costs:
      "Turning this off lets the scout add work, which starts on its own within your limits. Client sends and the always-ask list still stop for you.",
  },
  {
    key: "accountRebalance",
    label: "Move Owners Off Full Accounts",
    does: "When a Claude or ChatGPT account passes 80% of its weekly limit, the Director and the department owners the organisation file put on it move to your other account of the same kind with room, and move back once it has room again. Owners you moved by hand stay put. Each move is in the timeline and the daily digest.",
    costs:
      "No extra spend: it only changes which signed-in account the owners run on. Its first day only lists what it would move.",
  },
  {
    key: "stopSecondRead",
    label: "Smart Second Read",
    does: "Has a fast review model take a second look at ambiguous safety matches and apply your standing rules before pausing to ask you. Unambiguous client sends, purchases, secrets and destructive deletes still always ask you.",
    costs: "One small model call when a flagged item is ambiguous.",
  },
];

/**
 * Agents > Manage > Director switches: every Director 2.0 switch in plain words. Each change
 * saves straight to the server; setup turns on the first one, the rest are turned on here.
 */
export function DirectorSwitches({
  environmentId,
  connected,
  onRunSetup,
}: {
  environmentId: EnvironmentId | null;
  connected: boolean;
  onRunSetup: () => void;
}) {
  const id = useId();
  const { value, supported } = useDirector2Settings(environmentId);
  const save = useSaveDirector2Settings(environmentId);
  const [saving, setSaving] = useState<SwitchKey | null>(null);
  if (!connected || !supported)
    return (
      <section data-wb-d2-switches="">
        <h2>Director Switches</h2>
        <p>
          {connected
            ? "This CodeWrench server is too old for the new Director. Update it to use these switches."
            : "Connect to your agent workspace to change the Director switches."}
        </p>
      </section>
    );
  const change = async (key: SwitchKey, on: boolean) => {
    const row = DIRECTOR_SWITCHES.find((entry) => entry.key === key)!;
    if (on && row.confirm && !window.confirm(row.confirm)) return;
    setSaving(key);
    const saved = await save(
      value,
      key === "sessionSweep" ? { sessionSweep: { mode: on ? "act" : "dry_run" } } : { [key]: on },
    );
    setSaving(null);
    toastManager.add(
      stackedThreadToast(
        saved
          ? { type: "success", title: `${row.label}: ${on ? "on" : "off"}` }
          : {
              type: "error",
              title: `Could not turn ${row.label.toLowerCase()} ${on ? "on" : "off"}`,
              description: "Nothing changed. Try again.",
            },
      ),
    );
  };
  return (
    <section data-wb-d2-switches="" aria-labelledby={`${id}-title`}>
      <header data-wb-view-heading="">
        <div>
          <h2 id={`${id}-title`}>Director Switches</h2>
          <p>
            Each part of the new Director is off until you turn it on. Setup turns on the first one.{" "}
            <button type="button" data-wb-link="" onClick={onRunSetup}>
              Run Setup
            </button>
          </p>
        </div>
      </header>
      <ul data-wb-d2-switch-list="">
        {DIRECTOR_SWITCHES.map((row) => (
          <li key={row.key} data-wb-tool-switch="">
            <span>
              <strong id={`${id}-${row.key}-label`}>{row.label}</strong>
              <small id={`${id}-${row.key}-does`}>{row.does}</small>
              <small data-wb-d2-switch-costs="">{row.costs}</small>
            </span>
            <Switch
              aria-labelledby={`${id}-${row.key}-label`}
              aria-describedby={`${id}-${row.key}-does`}
              checked={
                row.key === "sessionSweep" ? value.sessionSweep?.mode === "act" : value[row.key]
              }
              disabled={saving !== null}
              onCheckedChange={(on) => void change(row.key, on)}
            />
          </li>
        ))}
      </ul>
    </section>
  );
}
