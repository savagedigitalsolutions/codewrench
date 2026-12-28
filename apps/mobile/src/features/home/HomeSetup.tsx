import { Platform, Pressable, ScrollView, View } from "react-native";
import Svg, { Path, Rect } from "react-native-svg";
import { AppText } from "../../components/AppText";
import { SymbolView } from "../../components/AppSymbol";
import { withUniwind } from "uniwind";
import { HomeNotificationsRow } from "../notifications/HomeNotificationsRow";

const ThemedSvg = withUniwind(Svg);

function PairingIllustration() {
  return (
    <View
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="mt-6 items-center rounded-[22px] bg-foreground py-5"
    >
      <ThemedSvg
        width={136}
        height={88}
        viewBox="0 0 360 230"
        fill="none"
        colorClassName="accent-screen"
        stroke="currentColor"
        strokeWidth={4}
        strokeLinejoin="round"
      >
        <Path d="M23 187V33q0-12 12-12h239q12 0 12 12v35" />
        <Path d="M10 187h226v11H27q-17 0-17-11Z" fill="currentColor" />
        <Path d="M127 84h-11v13m0 19v12h12m46-44h12v13m0 12v19h-12" />
        <Path
          d="m140 94-8 22m21-24-11 29m24-29-11 29m20-27-8 22"
          stroke="#ED7142"
          strokeWidth={6}
        />
        <Rect x={236} y={68} width={93} height={149} rx={14} />
        <Path d="M270 136h-5v-5m0 17v6h5m23-23h6v5m0 12v6h-6" stroke="#ED7142" strokeWidth={6} />
        <Path d="M265 207h35m-31-128h27" strokeLinecap="round" />
      </ThemedSvg>
    </View>
  );
}

export function HomeSetup(props: {
  readonly onScan: () => void;
  readonly onManual: () => void;
  readonly top: number;
  readonly bottom: number;
}) {
  return (
    <ScrollView
      className="flex-1 bg-screen"
      contentContainerStyle={{
        flexGrow: 1,
        alignItems: "center",
        paddingHorizontal: 24,
        paddingTop: props.top + 16,
        paddingBottom: props.bottom + 12,
      }}
    >
      <View className="w-full max-w-[400px] grow">
        <HomeNotificationsRow unreadOnly={Platform.OS === "android"} />
        <View className="grow justify-center py-5">
          <AppText
            accessibilityRole="header"
            className="text-4xl font-t3-bold tracking-tight text-foreground"
          >
            Connect Your Computer
          </AppText>
          <AppText className="mb-5 mt-4 text-base leading-normal text-foreground-muted">
            On your computer, open Settings in CodeWrench and select Connections. Find the QR code
            for your pairing link.
          </AppText>
          <Pressable
            accessibilityRole="button"
            onPress={props.onScan}
            className="min-h-14 flex-row items-center justify-center gap-2.5 rounded-2xl bg-primary px-5 py-3 active:opacity-75"
          >
            <SymbolView
              name="qrcode.viewfinder"
              size={21}
              tintColorClassName="accent-primary-foreground"
              type="monochrome"
            />
            <AppText className="shrink text-center text-base font-t3-medium text-primary-foreground">
              Scan QR Code
            </AppText>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={props.onManual}
            className="mt-2 min-h-12 items-center justify-center rounded-2xl px-4 py-3 active:bg-grouped-card"
          >
            <AppText className="text-center text-base font-t3-medium text-foreground">
              Enter Manually
            </AppText>
          </Pressable>
          <PairingIllustration />
        </View>
      </View>
    </ScrollView>
  );
}
