import { useNavigation } from "@react-navigation/native";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/AppText";
import { SymbolView } from "../../components/AppSymbol";
import { useMobileNotifications } from "./NotificationsProvider";

/** Shared HomeScreen also supplies the tablet sidebar, so both have the same unread entry. */
export function HomeNotificationsRow({
  unreadOnly = false,
}: { readonly unreadOnly?: boolean } = {}) {
  const navigation = useNavigation();
  const { unreadCount } = useMobileNotifications();
  if (unreadOnly && !unreadCount) return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Notifications${unreadCount ? `, ${unreadCount} Unread` : ""}`}
      onPress={() => navigation.navigate("Notifications")}
      className="mx-4 mb-2 mt-1 min-h-14 flex-row items-center gap-3 rounded-2xl bg-grouped-card px-4 py-3 active:opacity-70"
    >
      <SymbolView
        name="bell"
        size={22}
        tintColorClassName="accent-icon"
        type="monochrome"
        weight="regular"
      />
      <Text className="flex-1 text-base font-t3-medium text-foreground">Notifications</Text>
      {unreadCount > 0 ? (
        <View className="min-w-7 items-center rounded-full bg-subtle px-2 py-1">
          <Text className="font-t3-bold text-primary-text">
            {unreadCount > 99 ? "99+" : unreadCount}
          </Text>
        </View>
      ) : null}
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
