import type { AgentBriefSettings, EnvironmentId } from "@t3tools/contracts";
import { useId, useState } from "react";

import { useAgentBriefSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { ScheduleFields } from "../settings/ScheduleFields";
import { scheduleToDraft, type ScheduleDraft } from "../settings/scheduledTasksSettings.logic";
import { Alert, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Checkbox } from "../ui/checkbox";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { briefFromDraft, briefToDraft, checkInFromDraft } from "./agentUpdatesSettings.logic";

const INTERVALS = [
  { minutes: 30, label: "30 minutes" },
  { minutes: 60, label: "hour" },
  { minutes: 120, label: "2 hours" },
  { minutes: 240, label: "4 hours" },
] as const;

const EVENTS = [
  { key: "notifyNeedsYou", label: "Something needs you" },
  { key: "notifyDone", label: "A task is done" },
  { key: "notifyFailed", label: "A task failed" },
] as const satisfies ReadonlyArray<{ key: keyof AgentBriefSettings; label: string }>;

/**
 * A form draft that starts again from the saved value whenever that value changes, here or on
 * another device. A half-typed time that is not valid yet stays in the draft only.
 */
function useDraft(saved: ScheduleDraft, savedKey: string) {
  const [state, setState] = useState({ key: savedKey, draft: saved });
  const current = state.key === savedKey ? state : { key: savedKey, draft: saved };
  if (current !== state) setState(current);
  const setDraft = (draft: ScheduleDraft) => setState({ key: savedKey, draft });
  return [current.draft, setDraft] as const;
}

/**
 * Agents tab > Manage > Updates, also under Settings > Scheduled tasks: the morning brief, which
 * events send a headline alert, and the check-in schedule new goals start with. Every change is
 * saved to the servers that store it and kept on this device for the ones that do not yet.
 */
export function AgentUpdatesPanel({
  environmentId,
  connected,
}: {
  environmentId: EnvironmentId;
  connected: boolean;
}) {
  const id = useId();
  const { value, serverStoresIt, serverKnown } = useAgentBriefSettings(environmentId);
  const update = useUpdateEnvironmentSettings(environmentId);
  const save = (patch: Partial<AgentBriefSettings>) => {
    const next = { ...value, ...patch };
    // A server that predates the setting would drop it; this device's copy is the saved value.
    update(
      serverStoresIt ? { agentBrief: next, localAgentBrief: next } : { localAgentBrief: next },
    );
  };
  const director = useEnvironmentQuery(
    connected ? serverEnvironment.directorSnapshot({ environmentId, input: {} }) : null,
  );
  const noMain = director.data != null && director.data.config.agentId === null;
  const [briefDraft, setBriefDraft] = useDraft(
    briefToDraft(value),
    `${value.timeOfDay}|${value.weekdays.join(",")}`,
  );
  const [checkInDraft, setCheckInDraft] = useDraft(
    scheduleToDraft(value.goalCheckIn),
    JSON.stringify(value.goalCheckIn),
  );
  const interval =
    INTERVALS.find((option) => option.minutes === value.alertIntervalMinutes) ?? INTERVALS[0];

  return (
    <div className="flex max-w-2xl flex-col gap-6" data-wb-updates="">
      {serverKnown && !serverStoresIt && (
        <Alert variant="warning">
          <AlertDescription>
            This computer runs an older CodeWrench server that cannot send briefs or alerts. Your
            choices are kept on this device and apply once it is updated.
          </AlertDescription>
        </Alert>
      )}

      <section className="flex flex-col gap-3" aria-labelledby={`${id}-brief`}>
        <div className="flex flex-wrap items-center gap-3">
          <Switch
            aria-labelledby={`${id}-brief`}
            aria-describedby={`${id}-brief-about`}
            checked={value.enabled}
            onCheckedChange={(enabled) => save({ enabled })}
          />
          <h3 id={`${id}-brief`} className="font-medium text-sm">
            Morning brief
          </h3>
          <Badge variant="outline">Uses your plan's usage</Badge>
        </div>
        <p id={`${id}-brief-about`} className="text-muted-foreground text-sm">
          Your Main agent writes one line per task: what happened, what is ready and what needs you.
          It shows at the top of Main and on your phone. Each brief is one run on your plan, on
          every computer that has a Main agent. The time is the computer's own clock.
        </p>
        {value.enabled && noMain && (
          <p role="status" className="text-sm text-warning-foreground">
            Choose a Main agent first. The brief runs in Main's conversation.
          </p>
        )}
        <ScheduleFields
          idPrefix={`${id}-brief-time`}
          fixedOnly
          timeLabel="Send at"
          value={briefDraft}
          onChange={(patch) => {
            const next = { ...briefDraft, ...patch };
            setBriefDraft(next);
            const schedule = briefFromDraft(next);
            if (schedule) save(schedule);
          }}
        />
      </section>

      <section className="flex flex-col gap-3" aria-labelledby={`${id}-alerts`}>
        <h3 id={`${id}-alerts`} className="font-medium text-sm">
          Headline alerts
        </h3>
        <p className="text-muted-foreground text-sm">
          A short alert to your phone, such as "3 things in progress and 1 that needs you". It is
          counted, not written by a model, so it costs nothing. Phones get it from each computer
          they are paired with.
        </p>
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-2 text-sm">Send one when</legend>
          {EVENTS.map((event) => (
            <label key={event.key} className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={value[event.key]}
                onCheckedChange={(checked) => save({ [event.key]: checked === true })}
              />
              {event.label}
            </label>
          ))}
        </fieldset>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span id={`${id}-interval`}>At most once every</span>
          <Select
            value={String(interval.minutes)}
            onValueChange={(next) => {
              const minutes = Number(next);
              if (INTERVALS.some((option) => option.minutes === minutes))
                save({ alertIntervalMinutes: minutes });
            }}
          >
            <SelectTrigger size="sm" className="w-36" aria-labelledby={`${id}-interval`}>
              <SelectValue>{interval.label}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {INTERVALS.map((option) => (
                <SelectItem key={option.minutes} value={String(option.minutes)}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      </section>

      <section className="flex flex-col gap-3" aria-labelledby={`${id}-goals`}>
        <h3 id={`${id}-goals`} className="font-medium text-sm">
          Goal check-ins
        </h3>
        <p className="text-muted-foreground text-sm">
          How often a new goal checks in, unless you choose otherwise when you make it.
        </p>
        <ScheduleFields
          idPrefix={`${id}-check-in`}
          value={checkInDraft}
          onChange={(patch) => {
            const next = { ...checkInDraft, ...patch };
            setCheckInDraft(next);
            const schedule = checkInFromDraft(next);
            if (schedule) save({ goalCheckIn: schedule });
          }}
        />
      </section>
    </div>
  );
}
