import { useState } from "react";
import { Modal, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AndroidHeaderIconButton } from "../../components/AndroidScreenHeader";
import { AppText } from "../../components/AppText";
import { SymbolView } from "../../components/AppSymbol";
import { CompactBrandTitle } from "../../components/CompactBrandTitle";
import { buildHomeWorkspaceAndroidMenuActions } from "./home-workspace-menu";

const destinations = [
  { id: "notifications", title: "Notifications", icon: "bell" },
  ...buildHomeWorkspaceAndroidMenuActions(),
  { id: "settings", title: "Settings", icon: "gearshape" },
] as const;

export function WorkspaceDrawer({ onSelect }: { readonly onSelect: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const insets = useSafeAreaInsets();
  const close = () => setOpen(false);
  return (
    <>
      <AndroidHeaderIconButton
        accessibilityLabel="Open workspace menu"
        icon="line.3.horizontal"
        onPress={() => setOpen(true)}
      />
      <Modal
        transparent
        visible={open}
        statusBarTranslucent
        animationType="fade"
        onRequestClose={close}
      >
        <View className="flex-1 bg-black/35">
          <Pressable accessible={false} className="absolute inset-0" onPress={close} />
          <View
            className="h-full w-[86%] max-w-[360px] bg-screen px-3"
            style={{
              paddingTop: insets.top + 6,
              paddingBottom: Math.max(insets.bottom, 12),
              paddingLeft: insets.left + 12,
            }}
          >
            <View className="mb-4 flex-row items-center justify-between pl-3">
              <View className="min-w-0 flex-1">
                <CompactBrandTitle allowFontScaling={false} />
              </View>
              <AndroidHeaderIconButton
                accessibilityLabel="Close workspace menu"
                icon="xmark"
                onPress={close}
              />
            </View>
            <ScrollView>
              {destinations.map(({ id, title, icon }) => (
                <View key={id}>
                  {id === "workspace:environments" ? (
                    <View className="mx-3 my-3 h-px bg-border" />
                  ) : null}
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => {
                      close();
                      onSelect(id);
                    }}
                    className="min-h-14 flex-row items-center gap-4 rounded-2xl px-3 py-3 active:bg-grouped-card"
                  >
                    <SymbolView
                      name={icon}
                      size={22}
                      tintColorClassName="accent-icon"
                      type="monochrome"
                    />
                    <AppText className="flex-1 text-base font-t3-medium text-foreground">
                      {title}
                    </AppText>
                  </Pressable>
                </View>
              ))}
            </ScrollView>
          </View>
        </View>
      </Modal>
    </>
  );
}
