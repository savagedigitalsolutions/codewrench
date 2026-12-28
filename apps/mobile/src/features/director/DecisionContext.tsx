import type { DirectorItem } from "@t3tools/contracts";
import { View } from "react-native";
import { AppText as Text } from "../../components/AppText";

export function DecisionContext({ item }: { item: DirectorItem }) {
  if (item.state !== "needs_owner") return null;
  const checked = item.directorChecked?.trim();
  const recommendation = item.directorRecommendation?.trim();
  if (
    !checked &&
    !recommendation &&
    item.questionKind !== "allow" &&
    item.questionKind !== "confirm_done"
  )
    return null;
  return (
    <View className="gap-1 rounded-2xl bg-subtle p-3">
      {recommendation ? (
        <>
          <Text accessibilityRole="header" className="font-t3-bold text-sm text-foreground">
            Director’s Recommendation
          </Text>
          <Text selectable className="text-base leading-6 text-foreground">
            {recommendation}
          </Text>
        </>
      ) : null}
      <Text accessibilityRole="header" className="font-t3-bold text-sm text-foreground">
        What Was Checked
      </Text>
      <Text selectable className="text-sm leading-5 text-foreground">
        {checked ||
          "No verification notes were attached. Review the original work before deciding."}
      </Text>
    </View>
  );
}
