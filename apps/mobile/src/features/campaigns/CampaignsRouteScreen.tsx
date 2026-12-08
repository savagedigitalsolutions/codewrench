import type { EnvironmentId } from "@t3tools/contracts";
import { useNavigation } from "@react-navigation/native";
import { useMemo } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { ScreenScrollView as ScrollView } from "../../components/ScreenScrollView";
import { ActionButton } from "../settings/components/ActionButton";
import {
  AndroidSettingsEnvironmentFilter,
  SettingsEnvironmentFilterHeader,
} from "../settings/components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import {
  SettingsEnvironmentFilterProvider,
  useSettingsEnvironmentFilter,
} from "../settings/settings-environment-filter";
import { groupCampaignsByClient } from "./campaignList";
import { useCampaignBoard } from "./useCampaignBoards";

export const CAMPAIGNS_READ_ONLY_NOTE =
  "Approving, editing and publishing posts happen in CodeWrench on your computer for now.";

function EnvironmentCampaigns(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
}) {
  const navigation = useNavigation();
  const { board, error, loading, refresh } = useCampaignBoard(props.environmentId);
  const groups = useMemo(() => (board ? groupCampaignsByClient(board) : []), [board]);
  const prefix = props.label ? `${props.label}: ` : "";

  if (loading) {
    return <Text className="px-2 text-base text-foreground-muted">{prefix}Loading campaigns…</Text>;
  }
  if (!board) {
    return (
      <View className="gap-2 rounded-2xl bg-grouped-card p-4">
        <Text accessibilityRole="alert" className="text-base text-danger-foreground">
          {prefix}Could not load campaigns. {error ?? ""}
        </Text>
        <ActionButton label="Try Again" onPress={refresh} />
      </View>
    );
  }
  if (groups.length === 0) {
    return (
      <Text className="px-2 text-base text-foreground-muted">
        {prefix}No clients or campaigns yet. Add them in CodeWrench on your computer.
      </Text>
    );
  }
  return (
    <>
      {props.label ? (
        <Text accessibilityRole="header" className="px-2 text-base font-t3-medium text-foreground">
          {props.label}
        </Text>
      ) : null}
      {groups.map((group) => (
        <SettingsSection key={group.id || "other"} title={group.name}>
          {group.campaigns.length === 0 ? (
            <Text className="p-4 text-sm text-foreground-muted">No campaigns yet.</Text>
          ) : (
            group.campaigns.map((campaign, index) => (
              <Pressable
                key={campaign.id}
                accessibilityRole="button"
                accessibilityLabel={`${campaign.name}, ${campaign.counts}, ${campaign.mode}`}
                className={
                  index === 0
                    ? "min-h-14 flex-row items-center gap-4 p-4 active:opacity-70"
                    : "min-h-14 flex-row items-center gap-4 border-t border-border-subtle p-4 active:opacity-70"
                }
                onPress={() =>
                  navigation.navigate("Campaign", {
                    environmentId: props.environmentId,
                    campaignId: campaign.id,
                    title: campaign.name,
                  })
                }
              >
                <View className="min-w-0 flex-1 gap-0.5">
                  <Text className="text-lg text-foreground" numberOfLines={1}>
                    {campaign.name}
                  </Text>
                  <Text
                    className={
                      campaign.needsApproval > 0
                        ? "text-sm font-t3-medium text-primary-text"
                        : "text-sm text-foreground-muted"
                    }
                    numberOfLines={2}
                  >
                    {campaign.counts}
                  </Text>
                  <Text className="text-xs text-foreground-muted">{campaign.mode}</Text>
                </View>
                <SymbolView
                  name="chevron.right"
                  size={16}
                  tintColorClassName="accent-chevron"
                  type="monochrome"
                  weight="semibold"
                />
              </Pressable>
            ))
          )}
        </SettingsSection>
      ))}
    </>
  );
}

function CampaignsScreen() {
  const { selectedTargets, availableTargets } = useSettingsEnvironmentFilter();
  const insets = useSafeAreaInsets();
  return (
    <>
      <SettingsEnvironmentFilterHeader />
      <SettingsScreen title="Campaigns" trailing={<AndroidSettingsEnvironmentFilter />}>
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          showsVerticalScrollIndicator={false}
          className="flex-1"
          contentContainerClassName="gap-5 px-5 pt-4"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
        >
          {selectedTargets.length === 0 ? (
            <Text accessibilityRole="alert" className="px-2 text-base text-foreground-muted">
              {availableTargets.length === 0
                ? "Connect to your agent workspace to see campaigns."
                : "No environments match these filters. Change the filter above."}
            </Text>
          ) : (
            selectedTargets.map((target) => (
              <EnvironmentCampaigns
                key={target.environmentId}
                environmentId={target.environmentId}
                label={selectedTargets.length > 1 ? target.label : null}
              />
            ))
          )}
          <Text className="px-2 text-sm text-foreground-muted">{CAMPAIGNS_READ_ONLY_NOTE}</Text>
        </ScrollView>
      </SettingsScreen>
    </>
  );
}

/** Every client's campaigns with their post counts, as the desktop Campaigns view lists them. */
export function CampaignsRouteScreen() {
  return (
    <SettingsEnvironmentFilterProvider>
      <CampaignsScreen />
    </SettingsEnvironmentFilterProvider>
  );
}
