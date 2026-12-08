import type { EnvironmentId } from "@t3tools/contracts";
import { useNavigation } from "@react-navigation/native";
import { Pressable, View } from "react-native";

import { type AppSymbolName, SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { SettingsSection } from "../settings/components/SettingsSection";
import { campaignsHeadline } from "./campaignList";
import { CampaignBoardSource, useCampaignBoardReports } from "./useCampaignBoards";

function LinkRow(props: {
  readonly icon: AppSymbolName;
  readonly label: string;
  readonly value: string;
  readonly highlight: boolean;
  readonly first: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${props.label}, ${props.value}`}
      className={
        props.first
          ? "min-h-14 flex-row items-center gap-4 p-4 active:opacity-70"
          : "min-h-14 flex-row items-center gap-4 border-t border-border-subtle p-4 active:opacity-70"
      }
      onPress={props.onPress}
    >
      <SymbolView
        name={props.icon}
        size={22}
        tintColorClassName="accent-icon"
        type="monochrome"
        weight="regular"
      />
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="text-lg text-foreground">{props.label}</Text>
        <Text
          className={
            props.highlight
              ? "text-sm font-t3-medium text-primary-text"
              : "text-sm text-foreground-muted"
          }
          numberOfLines={2}
        >
          {props.value}
        </Text>
      </View>
      <SymbolView
        name="chevron.right"
        size={16}
        tintColorClassName="accent-chevron"
        type="monochrome"
        weight="semibold"
      />
    </Pressable>
  );
}

/**
 * The Campaigns and Schedules rows on the agents screen, the two desktop Agents tab views the
 * phone shows read-only. Campaigns reads "3 campaigns · 2 posts need approval".
 */
export function AgentCampaignsLinks(props: {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
}) {
  const navigation = useNavigation();
  const { reports, report } = useCampaignBoardReports();
  const loaded = props.environmentIds.flatMap((id) => {
    const board = reports[id]?.board;
    return board ? [board] : [];
  });
  const failed = props.environmentIds.filter(
    (id) => !reports[id]?.board && reports[id]?.error != null,
  );
  const campaignsValue =
    loaded.length > 0
      ? campaignsHeadline(loaded)
      : failed.length > 0 && failed.length === props.environmentIds.length
        ? "Could not load campaigns."
        : "Loading…";
  const waiting = loaded.some((board) =>
    board.campaigns.some((campaign) => (campaign.postCounts["needs-approval"] ?? 0) > 0),
  );
  return (
    <>
      {props.environmentIds.map((environmentId) => (
        <CampaignBoardSource key={environmentId} environmentId={environmentId} onChange={report} />
      ))}
      <SettingsSection>
        <LinkRow
          icon="megaphone"
          label="Campaigns"
          value={campaignsValue}
          highlight={waiting}
          first
          onPress={() => navigation.navigate("Campaigns")}
        />
        <LinkRow
          icon="clock"
          label="Schedules"
          value="Work your agents run on a timetable"
          highlight={false}
          first={false}
          onPress={() =>
            navigation.navigate("SettingsSheet", {
              screen: "SettingsContent",
              params: { screen: "SettingsScheduledTasks" },
            })
          }
        />
      </SettingsSection>
    </>
  );
}
