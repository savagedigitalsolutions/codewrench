import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  resolveThreadProvenance,
  type ThreadProvenance,
  type ThreadProvenanceKind,
} from "@t3tools/shared/threadOrigin";
import { Pressable, Text, View } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/AppSymbol";
import { cn } from "../../lib/cn";

export function resolveMobileThreadProvenance(
  thread:
    | Pick<EnvironmentThreadShell, "id" | "lineage" | "forkedFrom" | "source">
    | null
    | undefined,
): ThreadProvenance | null {
  if (!thread) return null;
  return resolveThreadProvenance({
    id: thread.id,
    origin: thread.source?.origin,
    createdBy: thread.source?.createdBy,
    creationSource: thread.source?.creationSource,
    lineage: thread.lineage,
    forkedFrom: thread.forkedFrom,
  });
}

export function mobileThreadProvenanceSymbol(kind: ThreadProvenanceKind): AppSymbolName {
  switch (kind) {
    case "scheduled":
      return "clock";
    case "director":
      return "brain";
    case "agent":
      return "bolt.circle";
    case "subagent":
    case "fork":
      return "arrow.triangle.branch";
  }
}

export function ThreadProvenanceBadge({
  provenance,
  selected = false,
}: {
  readonly provenance: ThreadProvenance;
  readonly selected?: boolean;
}) {
  return (
    <View
      accessible
      accessibilityLabel={provenance.detailLabel}
      className={cn(
        "shrink-0 flex-row items-center gap-1 rounded-full border px-1.5 py-0.5",
        selected
          ? "border-primary-foreground/25 bg-primary-foreground/12"
          : "border-border-subtle bg-muted/60",
      )}
    >
      <SymbolView
        name={mobileThreadProvenanceSymbol(provenance.kind)}
        size={10}
        tintColorClassName={selected ? "accent-primary-foreground" : "accent-muted-foreground"}
        type="monochrome"
      />
      <Text
        className={cn(
          "text-[10px] font-t3-medium",
          selected ? "text-primary-foreground" : "text-muted-foreground",
        )}
        numberOfLines={1}
      >
        {provenance.badgeLabel}
      </Text>
    </View>
  );
}

export function ThreadProvenanceParentBar({
  provenance,
  parentTitle,
  onOpenParent,
}: {
  readonly provenance: ThreadProvenance;
  readonly parentTitle: string | null;
  readonly onOpenParent: () => void;
}) {
  const resolvedParentLabel =
    parentTitle && parentTitle.trim().length > 0 ? parentTitle.trim() : "Parent session";

  return (
    <View className="flex-row items-center justify-between gap-2 rounded-xl border border-border-subtle bg-surface/90 px-3 py-1.5">
      <View className="min-w-0 flex-row items-center gap-1.5">
        <SymbolView
          name={mobileThreadProvenanceSymbol(provenance.kind)}
          size={12}
          tintColorClassName="accent-muted-foreground"
          type="monochrome"
        />
        <Text className="text-xs font-t3-medium text-muted-foreground" numberOfLines={1}>
          {provenance.detailLabel}
        </Text>
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Open parent session: ${resolvedParentLabel}`}
        onPress={onOpenParent}
        className="max-w-[60%] shrink flex-row items-center gap-1 rounded-full border border-border-subtle bg-muted/60 px-2.5 py-1 active:opacity-70"
      >
        <SymbolView
          name="arrow.turn.left.up"
          size={11}
          tintColorClassName="accent-foreground"
          type="monochrome"
        />
        <Text className="shrink text-xs font-t3-medium text-foreground" numberOfLines={1}>
          From {resolvedParentLabel}
        </Text>
      </Pressable>
    </View>
  );
}
