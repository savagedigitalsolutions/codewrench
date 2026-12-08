import type { RoutingMoveNotice } from "@t3tools/shared/routingPresentation";
import { View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { cn } from "../../lib/cn";

export interface ThreadRoutingNoticeProps {
  readonly notice: RoutingMoveNotice;
}

/**
 * Compact inline timeline banner announcing when Auto-Pilot or quota failover
 * automatically moved a turn to a different account, model, or effort level.
 */
export function ThreadRoutingNotice(props: ThreadRoutingNoticeProps) {
  const { notice } = props;
  const isFailover = notice.kind === "failover";

  return (
    <View
      accessible
      accessibilityLabel={`${notice.badge}: ${notice.transition}${notice.reason ? `. ${notice.reason}` : ""}`}
      className={cn(
        "mb-2 rounded-2xl border px-3 py-2",
        isFailover ? "border-warning-border bg-warning-surface" : "border-border-subtle bg-card",
      )}
    >
      <View className="flex-row items-center gap-1.5">
        <SymbolView
          name={
            isFailover ? "arrow.left.arrow.right" : { ios: "sparkles", android: "auto_awesome" }
          }
          size={12}
          tintColorClassName={isFailover ? "accent-warning-foreground" : "accent-icon-subtle"}
          type="monochrome"
        />
        <Text
          className={cn(
            "text-2xs font-t3-semibold",
            isFailover ? "text-warning-foreground" : "text-foreground-muted",
          )}
        >
          {notice.badge}
        </Text>
      </View>
      <Text
        className={cn(
          "mt-0.5 text-xs font-t3-medium leading-4",
          isFailover ? "text-warning-foreground" : "text-foreground",
        )}
      >
        {notice.transition}
      </Text>
      {notice.reason ? (
        <Text
          className={cn(
            "mt-0.5 text-2xs leading-4",
            isFailover ? "text-warning-foreground" : "text-foreground-muted",
          )}
          numberOfLines={2}
        >
          {notice.reason}
        </Text>
      ) : null}
    </View>
  );
}
