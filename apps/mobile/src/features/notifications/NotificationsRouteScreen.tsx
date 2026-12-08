import { useNavigation } from "@react-navigation/native";
import { useState } from "react";
import { FlatList, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppText as Text } from "../../components/AppText";
import { useMobileNotifications } from "./NotificationsProvider";
import { noticeKey } from "./notifications.logic";

export function NotificationsRouteScreen() {
  const {
    notices,
    unreadCount,
    loading,
    hasUnavailableSources,
    environments,
    openNotice,
    markRead,
    markAllRead,
  } = useMobileNotifications();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const [unreadOnly, setUnreadOnly] = useState(false);
  const rows = unreadOnly ? notices.filter((notice) => notice.unread) : notices;
  return (
    <View className="flex-1 bg-screen">
      <FlatList
        data={rows}
        keyExtractor={noticeKey}
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{ padding: 16, paddingBottom: insets.bottom + 24, gap: 8 }}
        ListHeaderComponent={
          <View className="gap-3 pb-3">
            <View className="flex-row flex-wrap items-center gap-2">
              {([false, true] as const).map((unread) => (
                <Pressable
                  key={String(unread)}
                  accessibilityRole="button"
                  accessibilityState={{ selected: unreadOnly === unread }}
                  onPress={() => setUnreadOnly(unread)}
                  className={
                    unreadOnly === unread
                      ? "min-h-12 justify-center rounded-xl bg-subtle px-4"
                      : "min-h-12 justify-center px-4"
                  }
                >
                  <Text className="font-t3-medium text-foreground">
                    {unread ? `Unread (${unreadCount})` : "All"}
                  </Text>
                </Pressable>
              ))}
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ disabled: unreadCount === 0 }}
                disabled={unreadCount === 0}
                onPress={markAllRead}
                className="min-h-12 justify-center px-3"
              >
                <Text className={unreadCount > 0 ? "text-primary-text" : "text-foreground-muted"}>
                  Mark All Read
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                onPress={() =>
                  navigation.navigate("SettingsSheet", {
                    screen: "SettingsContent",
                    params: { screen: "SettingsNotifications" },
                  })
                }
                className="min-h-12 justify-center px-3"
              >
                <Text className="text-primary-text">Notification Settings</Text>
              </Pressable>
            </View>
            <Text className="text-sm text-foreground-muted">Across All Environments</Text>
            {hasUnavailableSources ? (
              <Text accessibilityRole="alert" className="text-sm text-foreground-muted">
                Some environments are unavailable. Notifications will update when they reconnect.
              </Text>
            ) : null}
            {loading ? (
              <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
                Loading Notifications…
              </Text>
            ) : null}
          </View>
        }
        ListEmptyComponent={
          loading || hasUnavailableSources ? undefined : (
            <View className="gap-2 py-12">
              <Text className="text-xl font-t3-bold text-foreground">
                {unreadOnly ? "All Caught Up" : "No Notifications Yet"}
              </Text>
              <Text className="text-foreground-muted">
                Completions, requests, and agent approvals appear here as your environments report
                them.
              </Text>
            </View>
          )
        }
        renderItem={({ item }) => {
          const environment = environments.find((env) => env.environmentId === item.environmentId);
          const timestamp = Date.parse(item.at);
          return (
            <View className="rounded-2xl border border-border bg-grouped-card">
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`${item.unread ? "Unread. " : ""}${item.label}. ${item.title}. ${environment?.label ?? item.environmentId}`}
                onPress={() => openNotice(item)}
                className="gap-1 p-4"
              >
                <View className="flex-row flex-wrap items-center gap-2">
                  <Text className="font-t3-bold text-primary-text">{item.label}</Text>
                  {item.unread ? (
                    <Text className="text-xs font-t3-bold text-primary-text">Unread</Text>
                  ) : null}
                </View>
                <Text className="text-base font-t3-medium text-foreground">{item.title}</Text>
                {item.excerpt ? (
                  <Text className="text-sm text-foreground-muted" numberOfLines={3}>
                    {item.excerpt}
                  </Text>
                ) : null}
                <Text className="text-xs text-foreground-muted">
                  {environment?.label ?? item.environmentId}
                  {Number.isFinite(timestamp) ? ` · ${new Date(timestamp).toLocaleString()}` : ""}
                </Text>
              </Pressable>
              {item.unread ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Mark Read: ${item.title}`}
                  onPress={() => markRead(item)}
                  className="min-h-12 justify-center px-4 pb-2"
                >
                  <Text className="text-sm text-primary-text">Mark Read</Text>
                </Pressable>
              ) : null}
            </View>
          );
        }}
      />
    </View>
  );
}
