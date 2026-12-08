import type { RoutingDecision, RoutingPreview, ServerSettingsPatch } from "@t3tools/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { useThreadShells } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  autoPilotDailyRows,
  autoPilotDiagnosticLabel,
  autoPilotSkillName,
  autoPilotSkillLabel,
  autoPilotThreadSkills,
  recentAutoPilotDecisions,
  setAutoPilotSkillEnabled,
} from "./autoPilotDiagnostics";
import { SettingsActionRow } from "./components/SettingsActionRow";
import { SettingsChoiceRow } from "./components/SettingsChoiceRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import type { SettingsTarget } from "./settings-environment-filter";

/** Each environment owns its own policy, decision history, and thread exclusions. */
export function AutoPilotSettingsSection({ target }: { readonly target: SettingsTarget }) {
  const preview = useAtomCommand(serverEnvironment.routingPreview, { reportFailure: false });
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: true });
  const [result, setResult] = useState<RoutingPreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const [saving, setSaving] = useState(false);
  const writing = useRef(false);
  const threads = useThreadShells();
  const settings = target.serverConfig.settings;
  const supported = target.serverConfig.environment.capabilities.routingPreview === true;
  const load = useCallback(async () => {
    if (!supported) return;
    const request = ++generation.current;
    try {
      const response = await preview({
        environmentId: target.environmentId,
        input: { instanceId: null, cwd: null, task: "" },
      });
      if (request !== generation.current) return;
      if (response._tag === "Success") setResult(response.value);
      else setError("Could not load routing decisions. Try refreshing.");
    } catch {
      if (request === generation.current)
        setError("Could not load routing decisions. Try refreshing.");
    } finally {
      if (request === generation.current) setLoading(false);
    }
  }, [preview, supported, target.environmentId]);
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- State updates happen after the remote preview settles.
    void load();
    return () => {
      generation.current++;
    };
  }, [load]);

  const write = (patch: ServerSettingsPatch) => {
    if (writing.current) return;
    writing.current = true;
    setSaving(true);
    setError(null);
    void update({ environmentId: target.environmentId, input: { patch } })
      .then(
        (response) => {
          if (response._tag === "Failure")
            setError("Could not save Auto-Pilot settings. Try again.");
        },
        () => setError("Could not save Auto-Pilot settings. Try again."),
      )
      .finally(() => {
        writing.current = false;
        setSaving(false);
      });
  };
  const decisions = result ? recentAutoPilotDecisions(result) : [];
  const dismissed = settings.autoPilotDismissedSkills ?? {};
  const skills = autoPilotThreadSkills(decisions, dismissed);
  const daily = result?.scorecard?.daily;
  const supportsQualityControls = result?.autoPilotPolicy !== undefined;
  const threadLabel = (threadId: string) =>
    threads.find(
      (thread) => thread.environmentId === target.environmentId && thread.id === threadId,
    )?.title ?? threadId;

  return (
    <SettingsSection title={`Auto-Pilot · ${target.label}`}>
      {!supported ? (
        <Text className="p-4 text-sm text-foreground-muted">
          This environment does not support routing diagnostics.
        </Text>
      ) : (
        <>
          <SettingsChoiceRow
            label="Quality shadow"
            description="Compare quality-first choices while keeping the current routing behavior."
            selected={(settings.autoPilotPolicy ?? "quality-shadow") === "quality-shadow"}
            separated={false}
            disabled={saving || !supportsQualityControls}
            onPress={() => write({ autoPilotPolicy: "quality-shadow" })}
          />
          <SettingsChoiceRow
            label="Legacy"
            description="Restore legacy routing without the quality shadow comparison."
            selected={settings.autoPilotPolicy === "legacy"}
            separated
            disabled={saving || !supportsQualityControls}
            onPress={() => write({ autoPilotPolicy: "legacy" })}
          />
          <SettingsActionRow
            icon="arrow.clockwise"
            label="Refresh decisions"
            loading={loading}
            disabled={loading || saving}
            onPress={() => {
              setLoading(true);
              setError(null);
              void load();
            }}
          />
          {error ? (
            <Text accessibilityRole="alert" className="px-4 pb-4 text-sm text-danger-foreground">
              {error}
            </Text>
          ) : null}
          {decisions[0] ? (
            <AutoPilotDecision
              key={JSON.stringify([decisions[0].threadId, decisions[0].commandId])}
              decision={decisions[0]}
              title={`Latest · ${threadLabel(decisions[0].threadId)}`}
            />
          ) : null}
          {daily ? (
            <View className="gap-2 border-t border-border-subtle p-4">
              <Text className="text-base font-t3-medium text-foreground">Daily diagnostics</Text>
              <Text className="text-sm text-foreground-muted">Since {daily.since}</Text>
              {autoPilotDailyRows(daily).map(([label, value]) => (
                <Text key={label} className="text-sm text-foreground">
                  {label}: {value}
                </Text>
              ))}
              <Text className="pt-2 text-base font-t3-medium text-foreground">
                Attempt outcomes
              </Text>
              <Text className="text-sm text-foreground-muted">
                Provider completion alone does not verify success.
              </Text>
              {Object.entries(daily.outcomes).map(([kind, count]) => (
                <Text key={kind} className="text-sm text-foreground">
                  {autoPilotDiagnosticLabel(kind)}: {count}
                </Text>
              ))}
            </View>
          ) : null}
          {!loading && !error && decisions.length === 0 ? (
            <Text className="px-4 pb-4 text-sm text-foreground-muted">
              No recent routing decisions.
            </Text>
          ) : null}
          {decisions.slice(1, 10).map((decision) => (
            <AutoPilotDecision
              key={JSON.stringify([decision.threadId, decision.commandId])}
              decision={decision}
              title={`Recent · ${threadLabel(decision.threadId)}`}
            />
          ))}
          {supportsQualityControls && skills.size > 0 ? (
            <View className="border-t border-border-subtle pt-4">
              <Text className="px-4 text-base font-t3-medium text-foreground">
                Automatic skills by thread
              </Text>
              <Text className="px-4 pt-1 text-sm text-foreground-muted">
                Turn off a skill to suppress automatic attachment in that thread. Explicitly
                selected skills still apply.
              </Text>
              {[...skills].map(([threadId, names]) => (
                <View key={threadId} className="pt-4">
                  <Text className="px-4 text-sm font-t3-medium text-foreground-muted">
                    {threadLabel(threadId)}
                  </Text>
                  {names.map((name) => (
                    <SettingsSwitchRow
                      key={name}
                      icon="bolt.circle"
                      label={autoPilotSkillLabel(decisions, threadId, name)}
                      value={!(dismissed[threadId] ?? []).map(autoPilotSkillName).includes(name)}
                      disabled={saving}
                      onValueChange={(enabled) =>
                        write({
                          autoPilotDismissedSkills: setAutoPilotSkillEnabled(
                            dismissed,
                            threadId,
                            name,
                            enabled,
                          ),
                        })
                      }
                    />
                  ))}
                </View>
              ))}
            </View>
          ) : null}
        </>
      )}
    </SettingsSection>
  );
}

function AutoPilotDecision({
  decision,
  title,
}: {
  readonly decision: RoutingDecision;
  readonly title: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const diagnostics = decision.diagnostics;
  return (
    <View className="gap-2 border-t border-border-subtle p-4">
      <Text className="text-sm font-t3-medium text-foreground-muted">{title}</Text>
      <Text className="text-base text-foreground">
        {decision.toModelName ?? decision.toModel} · {decision.applied ? "Applied" : "Not applied"}
      </Text>
      <Text className="text-sm text-foreground">{autoPilotDiagnosticLabel(decision.reason)}</Text>
      <Text className="text-sm text-foreground-muted">{decision.decidedAt}</Text>
      {diagnostics?.shadow ? (
        <Text className="text-sm text-foreground-muted">
          {diagnostics.shadow.changed
            ? `Shadow would choose ${diagnostics.shadow.model}`
            : "Shadow agrees with the current choice"}
        </Text>
      ) : null}
      {diagnostics ? (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Routing details for ${title}`}
            accessibilityState={{ expanded }}
            onPress={() => setExpanded((value) => !value)}
            className="min-h-11 justify-center active:opacity-70"
          >
            <Text className="text-sm font-t3-medium text-foreground">
              {expanded ? "Hide routing details" : "Show candidates and exclusions"}
            </Text>
          </Pressable>
          {expanded ? (
            <View className="gap-2">
              {decision.skillReasons?.map((reason, index) => (
                <Text
                  key={decision.skillIds?.[index] ?? index}
                  className="text-sm text-foreground-muted"
                >
                  {decision.skillNames?.[index] ?? decision.skillName ?? "Skill"}: {reason}
                </Text>
              ))}
              <Text className="text-sm text-foreground-muted">
                {diagnostics.policyVersion} · {diagnostics.classificationSource} ·{" "}
                {diagnostics.classificationMs} ms ·{" "}
                {autoPilotDiagnosticLabel(diagnostics.reasonCode)}
              </Text>
              {diagnostics.candidates.length === 0 ? (
                <Text className="text-sm text-foreground-muted">
                  No candidate details recorded.
                </Text>
              ) : null}
              {diagnostics.candidates.map((candidate, index) => (
                <Text
                  key={JSON.stringify([candidate.instanceId, candidate.model, index])}
                  className="text-sm text-foreground-muted"
                >
                  {candidate.model} ({candidate.instanceId}) ·{" "}
                  {candidate.eligible ? "Eligible" : "Excluded"}
                  {candidate.reasons.length
                    ? `: ${candidate.reasons.map(autoPilotDiagnosticLabel).join(", ")}`
                    : ""}
                </Text>
              ))}
              {diagnostics.shadow ? (
                <Text className="text-sm text-foreground-muted">
                  Shadow: {diagnostics.shadow.model} ({diagnostics.shadow.instanceId}) ·{" "}
                  {autoPilotDiagnosticLabel(diagnostics.shadow.reason)}
                </Text>
              ) : null}
            </View>
          ) : null}
        </>
      ) : (
        <Text className="text-sm text-foreground-muted">
          Detailed diagnostics were not recorded for this decision.
        </Text>
      )}
    </View>
  );
}
