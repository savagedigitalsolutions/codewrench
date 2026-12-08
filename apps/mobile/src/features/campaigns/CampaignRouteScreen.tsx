import { CAMPAIGN_PLATFORM_LABELS, EnvironmentId, type CampaignPost } from "@t3tools/contracts";
import {
  POST_STATUS_LABEL,
  cardSummary,
  cardSummaryLine,
  groupPostsByColumn,
} from "@t3tools/shared/campaignPresentation";
import { type StaticScreenProps, useFocusEffect } from "@react-navigation/native";
import { useCallback, useMemo, useState } from "react";
import { AppState, Linking, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/AppText";
import { ScreenScrollView as ScrollView } from "../../components/ScreenScrollView";
import { ActionButton } from "../settings/components/ActionButton";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import { CAMPAIGNS_READ_ONLY_NOTE } from "./CampaignsRouteScreen";
import { useCampaignBoard } from "./useCampaignBoards";

/** What a post's publish attempts came to, platform by platform. */
function publishLines(post: CampaignPost) {
  return Object.entries(post.publishResults).map(([platform, result]) => ({
    platform,
    label: CAMPAIGN_PLATFORM_LABELS[platform as keyof typeof CAMPAIGN_PLATFORM_LABELS] ?? platform,
    success: result.success,
    link: result.link ?? null,
    error: result.error ?? null,
  }));
}

function PostRow(props: {
  readonly post: CampaignPost;
  readonly first: boolean;
  readonly now: Date;
}) {
  const { post } = props;
  const summary = cardSummary(post, props.now);
  return (
    <View className={props.first ? "gap-1.5 p-4" : "gap-1.5 border-t border-border-subtle p-4"}>
      <Text className="text-base text-foreground" numberOfLines={4}>
        {summary.caption || "No caption yet."}
      </Text>
      <Text className="text-sm text-foreground-muted">{cardSummaryLine(summary)}</Text>
      <Text className="text-xs text-foreground-muted">
        {[summary.creator, summary.approval].filter((part) => part !== null).join(" · ")}
      </Text>
      {post.changeRequest ? (
        <Text className="text-sm text-foreground-muted" numberOfLines={3}>
          Changes asked for: {post.changeRequest}
        </Text>
      ) : null}
      {publishLines(post).map((line) =>
        line.success && line.link ? (
          <Pressable
            key={line.platform}
            accessibilityRole="link"
            accessibilityLabel={`Open the ${line.label} post`}
            onPress={() => void Linking.openURL(line.link!).catch(() => undefined)}
          >
            <Text className="text-sm font-t3-medium text-primary-text">View on {line.label}</Text>
          </Pressable>
        ) : line.success ? (
          <Text key={line.platform} className="text-sm text-foreground-muted">
            Posted on {line.label}
          </Text>
        ) : (
          <Text key={line.platform} className="text-sm text-danger-foreground">
            {line.label}: {line.error ?? "Publishing failed."}
          </Text>
        ),
      )}
    </View>
  );
}

/** One campaign's posts, grouped the way the desktop board's columns are. Read-only. */
export function CampaignRouteScreen(
  props: StaticScreenProps<{
    readonly environmentId: string;
    readonly campaignId: string;
    readonly title?: string;
  }>,
) {
  const environmentId = EnvironmentId.make(props.route.params.environmentId);
  const { campaignId } = props.route.params;
  const insets = useSafeAreaInsets();
  const [now, setNow] = useState(() => new Date());
  useFocusEffect(
    useCallback(() => {
      const update = () => setNow(new Date());
      update();
      const timer = setInterval(update, 60_000);
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") update();
      });
      return () => {
        clearInterval(timer);
        subscription.remove();
      };
    }, []),
  );
  const { board, error, loading, refresh } = useCampaignBoard(environmentId, campaignId);
  const campaign = board?.campaigns.find((entry) => entry.id === campaignId) ?? null;
  const groups = useMemo(() => (board ? groupPostsByColumn(board.posts) : null), [board]);
  const title = campaign?.name ?? props.route.params.title ?? "Campaign";
  const filled = groups ? groups.columns.filter((column) => column.posts.length > 0) : [];

  return (
    <SettingsScreen title={title}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {loading ? (
          <Text className="px-2 text-base text-foreground-muted">Loading posts…</Text>
        ) : !board ? (
          <View className="gap-2 rounded-2xl bg-grouped-card p-4">
            <Text accessibilityRole="alert" className="text-base text-danger-foreground">
              Could not load this campaign. {error ?? ""}
            </Text>
            <ActionButton label="Try Again" onPress={refresh} />
          </View>
        ) : !campaign ? (
          <Text accessibilityRole="alert" className="px-2 text-base text-foreground-muted">
            This campaign is no longer on the server.
          </Text>
        ) : (
          <>
            {filled.length === 0 && groups?.rejected.length === 0 ? (
              <Text className="px-2 text-base text-foreground-muted">No posts yet.</Text>
            ) : null}
            {filled.map((column) => (
              <SettingsSection
                key={column.status}
                title={`${column.label} · ${column.posts.length}`}
              >
                {column.posts.map((post, index) => (
                  <PostRow key={post.id} post={post} first={index === 0} now={now} />
                ))}
              </SettingsSection>
            ))}
            {groups && groups.rejected.length > 0 ? (
              <SettingsSection title={`${POST_STATUS_LABEL.rejected} · ${groups.rejected.length}`}>
                {groups.rejected.map((post, index) => (
                  <PostRow key={post.id} post={post} first={index === 0} now={now} />
                ))}
              </SettingsSection>
            ) : null}
          </>
        )}
        <Text className="px-2 text-sm text-foreground-muted">{CAMPAIGNS_READ_ONLY_NOTE}</Text>
      </ScrollView>
    </SettingsScreen>
  );
}
