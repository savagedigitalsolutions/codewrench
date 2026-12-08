import { AppText } from "../../components/AppText";
import { SymbolView } from "../../components/AppSymbol";
import { Pressable } from "react-native";

export type SidebarFilterButtonIcon =
  | "line.3.horizontal.decrease.circle"
  | "line.3.horizontal.decrease.circle.fill";

export function SidebarFilterButton(props: {
  readonly count?: number;
  readonly accessibilityLabel: string;
  readonly icon: SidebarFilterButtonIcon;
}) {
  return (
    <Pressable
      className="size-11 cursor-pointer items-center justify-center rounded-full bg-subtle active:opacity-70"
      accessibilityLabel={props.accessibilityLabel}
      accessibilityRole="button"
      hitSlop={4}
    >
      {props.count ? (
        <AppText>{props.count}</AppText>
      ) : (
        <SymbolView
          name={props.icon}
          size={16}
          tintColorClassName="accent-foreground"
          type="monochrome"
        />
      )}
    </Pressable>
  );
}
