import type { VoiceDirectorAgendaItem, VoiceDirectorScreenAction } from "@t3tools/contracts";
import { type ReactNode, useState } from "react";
import { Pressable, ScrollView, View, useWindowDimensions } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { GlassSurface } from "../../components/GlassSurface";
import { cn } from "../../lib/cn";
import { useDirectorCallColors } from "./directorCallColors";
import {
  type MobileDirectorTranscriptLine,
  useMobileDirectorCall,
} from "./mobileDirectorCallContext";
import { directorActionKey } from "./speechChunks";

export function CallCard({ children }: { readonly children: ReactNode }) {
  return (
    <GlassSurface chrome="none" fallbackClassName="bg-card" style={{ borderRadius: 26 }}>
      {children}
    </GlassSurface>
  );
}

/** Drops over the call from the header, so opening it never moves the orb. */
export function CallPanel({
  top,
  onClose,
  children,
}: {
  readonly top: number;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const { height } = useWindowDimensions();
  return (
    <View accessibilityViewIsModal className="absolute inset-0" style={{ zIndex: 20 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Close panel"
        className="absolute inset-0"
        onPress={onClose}
      />
      <View style={{ position: "absolute", top, left: 12, right: 12 }}>
        <GlassSurface
          fallbackClassName="bg-card"
          style={{ borderRadius: 28, maxHeight: height * 0.62 }}
        >
          <View pointerEvents="none" className="absolute inset-0 bg-screen opacity-80" />
          {children}
        </GlassSurface>
      </View>
    </View>
  );
}

export function CallTextButton({
  label,
  accessibilityLabel = label,
  onPress,
  disabled = false,
  tone = "tint",
}: {
  readonly label: string;
  readonly accessibilityLabel?: string;
  readonly onPress: () => void;
  readonly disabled?: boolean;
  readonly tone?: "tint" | "plain";
}) {
  const colors = useDirectorCallColors();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      disabled={disabled}
      onPress={onPress}
      className={cn(
        "min-h-[44px] min-w-[44px] shrink-0 justify-center active:opacity-60",
        disabled && "opacity-50",
      )}
    >
      <Text
        className={cn("font-t3-medium text-base", tone === "plain" && "text-foreground")}
        style={tone === "tint" ? { color: colors.tint } : undefined}
      >
        {label}
      </Text>
    </Pressable>
  );
}

const AGENDA_BADGES: Record<
  VoiceDirectorAgendaItem["kind"],
  { readonly label: string; readonly className: string }
> = {
  sign_in: { label: "Sign-In", className: "text-warning-foreground" },
  approval: { label: "Approval", className: "text-primary-text" },
  question: { label: "Question", className: "text-primary-text" },
  externalInbox: { label: "Client", className: "text-adaptive-sky-700-300" },
  pr: { label: "PR", className: "text-adaptive-emerald-700-300" },
  stopped: { label: "Stopped", className: "text-danger-foreground" },
};

export function CallAgenda({
  openCount,
  busy,
  onClose,
}: {
  readonly openCount: number;
  readonly busy: boolean;
  readonly onClose: () => void;
}) {
  const call = useMobileDirectorCall();
  const executed = new Set(call.executedActionKeys);
  return (
    <>
      <View className="min-h-[56px] flex-row items-center justify-between gap-3 px-5 pt-1">
        <Text className="min-w-0 flex-1 font-t3-bold text-base text-foreground">
          On Your Plate · {openCount} Open
        </Text>
        {openCount > 0 && !call.pending && !busy ? (
          <CallTextButton
            label="Talk It Through"
            accessibilityLabel="Start guided triage"
            onPress={() => {
              onClose();
              void call.sendText("Walk me through what's open");
            }}
          />
        ) : null}
      </View>
      <ScrollView
        className="shrink"
        contentContainerClassName="px-5 pb-3"
        showsVerticalScrollIndicator={false}
      >
        {call.agenda.length === 0 ? (
          <Text className="py-4 text-sm text-foreground-muted">
            Nothing waiting on you right now.
          </Text>
        ) : (
          call.agenda.map((entry, index) => {
            // A newer server can send a kind this app has never heard of.
            const badge = AGENDA_BADGES[entry.kind] ?? AGENDA_BADGES.question;
            return (
              <Pressable
                key={entry.id}
                accessibilityRole="button"
                accessibilityLabel={entry.action.label}
                onPress={() => {
                  onClose();
                  void call.executeScreenAction(entry.action, { minimize: true });
                }}
                className={cn(
                  "min-h-[60px] flex-row items-center gap-3 py-3 active:opacity-60",
                  index > 0 && "border-t border-border",
                )}
              >
                <View className="min-w-0 flex-1 gap-0.5">
                  <Text className="font-t3-medium text-base text-foreground" numberOfLines={2}>
                    {entry.title}
                  </Text>
                  <Text className="text-sm text-foreground-muted" numberOfLines={1}>
                    <Text className={cn("font-t3-medium text-sm", badge.className)}>
                      {badge.label}
                    </Text>
                    {executed.has(directorActionKey(entry.action)) ? " · Opened" : ""}
                    {entry.detail ? ` · ${entry.detail}` : ""}
                  </Text>
                </View>
                <Chevron />
              </Pressable>
            );
          })
        )}
      </ScrollView>
    </>
  );
}

function Chevron() {
  return (
    <SymbolView
      name="chevron.right"
      size={13}
      tintColorClassName="accent-icon-subtle"
      type="monochrome"
      weight="semibold"
    />
  );
}

export function CallActionCard({
  action,
  spoken = "",
}: {
  readonly action: VoiceDirectorScreenAction;
  /** What the Director already said about it, so the card never repeats the question. */
  readonly spoken?: string;
}) {
  const call = useMobileDirectorCall();
  const opened = call.executedActionKeys.includes(directorActionKey(action));
  const question =
    action.question && action.question !== action.detail && !spoken.includes(action.question)
      ? action.question
      : null;
  return (
    <CallCard>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={action.label}
        onPress={() => void call.executeScreenAction(action, { minimize: true })}
        className="min-h-[60px] flex-row items-center gap-3 px-5 py-3.5 active:opacity-60"
      >
        <View className="min-w-0 flex-1 gap-0.5">
          <Text className="font-t3-bold text-base text-foreground" numberOfLines={2}>
            {action.label}
          </Text>
          {action.detail ? (
            <Text className="text-sm leading-5 text-foreground-muted" numberOfLines={2}>
              {action.detail}
            </Text>
          ) : null}
          {question ? (
            <Text className="text-sm leading-5 text-foreground" numberOfLines={3}>
              {question}
            </Text>
          ) : null}
          {opened ? <Text className="text-sm text-foreground-muted">Opened</Text> : null}
        </View>
        <Chevron />
      </Pressable>
    </CallCard>
  );
}

export function CallScreenCard({
  screen,
  children,
}: {
  readonly screen: { readonly title: string; readonly detail: string };
  readonly children?: ReactNode;
}) {
  const { height } = useWindowDimensions();
  return (
    <CallCard>
      <View className="gap-1 px-5 py-3.5">
        <Text className="font-t3-bold text-base text-foreground">{screen.title}</Text>
        <ScrollView style={{ maxHeight: height * 0.24 }} showsVerticalScrollIndicator>
          <Text className="text-base leading-6 text-foreground">{screen.detail}</Text>
        </ScrollView>
        {children}
      </View>
    </CallCard>
  );
}

function CallButton({
  label,
  accessibilityLabel,
  onPress,
  strong = false,
}: {
  readonly label: string;
  readonly accessibilityLabel: string;
  readonly onPress: () => void;
  readonly strong?: boolean;
}) {
  const colors = useDirectorCallColors();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      onPress={onPress}
      className="min-h-[48px] flex-1 items-center justify-center rounded-full px-4 active:opacity-70"
      style={{ backgroundColor: strong ? colors.tint : colors.bubble }}
    >
      <Text
        className={cn("font-t3-bold text-base", !strong && "text-foreground")}
        style={strong ? { color: colors.onTint } : undefined}
      >
        {label}
      </Text>
    </Pressable>
  );
}

/** Longer than a double tap, shorter than reading the question. */
export const CONFIRM_READY_MS = 600;

/** `screen` is the full question when it isn't already on the screen in the conversation. */
export function CallConfirmCard({
  screen,
}: {
  readonly screen: { readonly title: string; readonly detail: string } | null | undefined;
}) {
  const call = useMobileDirectorCall();
  // This card can appear under a finger that was tapping Try Again or a prompt.
  const [shownAt] = useState(() => performance.now());
  const buttons = (
    <View className="flex-row gap-2.5 pt-2.5">
      <CallButton
        label="Cancel"
        accessibilityLabel="Cancel Director action"
        onPress={() => void call.cancelPending()}
      />
      <CallButton
        strong
        label="Confirm"
        accessibilityLabel="Confirm Director action"
        onPress={() => {
          if (performance.now() - shownAt >= CONFIRM_READY_MS) void call.confirmPending();
        }}
      />
    </View>
  );
  if (screen) return <CallScreenCard screen={screen}>{buttons}</CallScreenCard>;
  return (
    <CallCard>
      <View className="px-5 py-3.5">
        <Text className="font-t3-bold text-base text-foreground">Confirm This Change?</Text>
        {buttons}
      </View>
    </CallCard>
  );
}

export function CallErrorCard() {
  const call = useMobileDirectorCall();
  return (
    <CallCard>
      <View className="px-5 py-3.5">
        <View className="flex-row items-start gap-2.5">
          <View className="pt-0.5">
            <SymbolView
              name="exclamationmark.triangle"
              size={17}
              tintColorClassName="accent-danger-foreground"
              type="monochrome"
              weight="semibold"
            />
          </View>
          <Text className="min-w-0 flex-1 text-base leading-6 text-foreground">{call.error}</Text>
        </View>
        <View className="flex-row gap-2.5 pt-3">
          <CallButton
            label="Dismiss"
            accessibilityLabel="Dismiss error"
            onPress={() => call.clearError()}
          />
          <CallButton
            strong
            label="Try Again"
            accessibilityLabel="Retry Director call"
            onPress={() => void call.retryCall()}
          />
        </View>
      </View>
    </CallCard>
  );
}

export function CallWorkCard({ busy }: { readonly busy: boolean }) {
  const call = useMobileDirectorCall();
  if (!call.workStatus) return null;
  return (
    <CallCard>
      <View className="flex-row items-center gap-3 px-5 py-2">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Open Session"
          disabled={busy}
          onPress={() => void call.sendText("Open session")}
          className="min-h-[44px] min-w-0 flex-1 justify-center py-1 active:opacity-60"
        >
          <Text className="font-t3-bold text-base text-foreground" numberOfLines={1}>
            {call.environmentLabel}
          </Text>
          <Text
            className="text-sm text-foreground-muted"
            accessibilityLiveRegion="polite"
            numberOfLines={2}
          >
            {call.workActivity ?? call.workStatus} · Open Session
          </Text>
        </Pressable>
        {call.workStatus === "Working" || call.workStatus === "Waiting on You" ? (
          <CallTextButton
            label="Stop Work"
            disabled={busy}
            onPress={() => void call.sendText("Stop work")}
          />
        ) : null}
      </View>
    </CallCard>
  );
}

/** Things to say next, as plain words. During triage its steps come first. */
export function CallPrompts({
  prompts,
  busy,
}: {
  readonly prompts: ReadonlyArray<string>;
  readonly busy: boolean;
}) {
  const call = useMobileDirectorCall();
  const triage = call.pending || call.error ? null : call.triage;
  if (!triage && prompts.length === 0) return null;
  const last = triage ? triage.index >= triage.total : false;
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      className="-mx-4 max-h-[48px] shrink-0"
      contentContainerClassName="flex-row items-center gap-6 px-6"
      keyboardShouldPersistTaps="handled"
    >
      {triage ? (
        <>
          <Text className="text-base text-foreground-muted">
            Triage {triage.index} of {triage.total}
          </Text>
          <CallTextButton
            label={last ? "Done" : "Next"}
            accessibilityLabel={last ? "Finish triage" : "Next triage item"}
            onPress={() => void call.sendText(last ? "Finish triage" : "Next item")}
          />
          {triage.index > 1 ? (
            <CallTextButton
              label="Previous"
              accessibilityLabel="Previous triage item"
              onPress={() => void call.sendText("Previous item")}
            />
          ) : null}
        </>
      ) : null}
      {prompts.map((prompt) => (
        <CallTextButton
          key={prompt}
          label={prompt}
          tone="plain"
          disabled={busy}
          onPress={() => void call.sendText(prompt)}
        />
      ))}
    </ScrollView>
  );
}

export function CallTranscriptLine({
  line,
  cards,
}: {
  readonly line: MobileDirectorTranscriptLine;
  readonly cards: ReadonlyArray<VoiceDirectorScreenAction>;
}) {
  const colors = useDirectorCallColors();
  if (line.who === "You") {
    return (
      <View
        className="max-w-[86%] self-end rounded-3xl px-4 py-2.5"
        style={{ backgroundColor: colors.bubble }}
      >
        <Text className="text-base leading-6 text-foreground">{line.text}</Text>
      </View>
    );
  }
  return (
    <View className="gap-3">
      <Text className="text-lg leading-7 text-foreground">{line.text}</Text>
      {line.screen ? <CallScreenCard screen={line.screen} /> : null}
      {cards.slice(0, 3).map((action) => (
        <CallActionCard key={directorActionKey(action)} action={action} spoken={line.text} />
      ))}
    </View>
  );
}

export function CallIconButton({
  icon,
  accessibilityLabel,
  onPress,
}: {
  readonly icon: AppSymbolName;
  readonly accessibilityLabel: string;
  readonly onPress: () => void;
}) {
  return (
    <GlassSurface chrome="none" fallbackClassName="bg-card" style={{ borderRadius: 22 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        onPress={onPress}
        className="h-[44px] w-[44px] items-center justify-center active:opacity-60"
      >
        <SymbolView
          name={icon}
          size={17}
          tintColorClassName="accent-icon"
          type="monochrome"
          weight="semibold"
        />
      </Pressable>
    </GlassSurface>
  );
}
