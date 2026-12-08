import { resolveInlineThreadContext } from "@t3tools/shared/calmInbox";
import { Text, View } from "react-native";

/**
 * Compact inline snippet showing the originating thread title and a two-line plain-text preview
 * of the latest assistant message on mobile approval, check-in, and Director decision cards.
 */
export function ThreadContextSnippet({
  threadTitle,
  latestAssistantPreview,
  calm = false,
  compact = false,
  dedupeAgainst,
}: {
  readonly threadTitle?: string | null | undefined;
  readonly latestAssistantPreview?: string | null | undefined;
  readonly calm?: boolean | undefined;
  readonly compact?: boolean | undefined;
  readonly dedupeAgainst?: string | null | undefined;
}) {
  const context = resolveInlineThreadContext({
    threadTitle,
    latestAssistantPreview,
    calm,
    dedupeAgainst,
  });
  if (!context) return null;
  return (
    <View
      className={
        compact
          ? "mt-1 gap-0.5 rounded-r-lg border-l-2 border-border-subtle bg-subtle/60 px-2 py-1"
          : "mt-1.5 gap-0.5 rounded-r-lg border-l-2 border-border-subtle bg-subtle/60 px-2.5 py-1.5"
      }
    >
      {context.threadTitle ? (
        <Text
          className={
            compact
              ? "text-xs font-medium text-foreground"
              : "text-xs font-semibold text-foreground"
          }
          numberOfLines={1}
        >
          {context.threadTitle}
        </Text>
      ) : null}
      {context.latestAssistantPreview ? (
        <Text className="text-xs text-foreground-muted" numberOfLines={2}>
          {context.latestAssistantPreview}
        </Text>
      ) : null}
    </View>
  );
}
