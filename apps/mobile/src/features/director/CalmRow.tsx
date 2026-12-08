import type { WorkspaceAgent } from "@t3tools/contracts";
import type { DecisionUrgencyReason } from "@t3tools/shared/calmInbox";
import { useEffect, useState, type ReactNode } from "react";
import { Modal, Pressable, ScrollView, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/AppSymbol";
import { ThreadContextSnippet } from "../../components/ThreadContextSnippet";
import { AgentAvatar } from "../settings/AgentAvatar";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

export function CalmButton(props: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  primary?: boolean;
  accessibilityLabel?: string;
}) {
  const { themeAppearance } = useAppearancePreferences();
  const blue = themeAppearance === "dark" ? "#0a84ff" : "#0071e3";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityState={{ disabled: !!props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      className="min-h-11 justify-center self-start active:opacity-70"
      style={{ opacity: props.disabled ? 0.5 : 1 }}
    >
      <View
        className="rounded-full px-3.5 py-1.5"
        style={props.primary ? { backgroundColor: blue } : undefined}
      >
        <Text className="text-sm font-semibold" style={{ color: props.primary ? "white" : blue }}>
          {props.label}
        </Text>
      </View>
    </Pressable>
  );
}

export function CalmRow(props: {
  onSheetClose?: (() => void) | undefined;
  focusNonce?: number | undefined;
  onFocusConsumed?: (() => void) | undefined;
  title: string;
  ask: string;
  threadTitle?: string | null | undefined;
  latestAssistantPreview?: string | null | undefined;
  agent?: WorkspaceAgent | undefined;
  needsYou?: boolean;
  primaryLabel: string;
  onPrimary?: (() => void) | undefined;
  secondaryAction?: {
    readonly label: string;
    readonly accessibilityLabel?: string;
    readonly onPress: () => void;
  };
  urgencyLabel?: string | null | undefined;
  urgencyReason?: DecisionUrgencyReason | null | undefined;
  onNotNow?: (() => void) | undefined;
  onCloseItem?: (() => void) | undefined;
  disabled?: boolean;
  technical?: string | null;
  history?: readonly string[];
  evidence?: readonly string[];
  children?: (dismiss: () => void) => ReactNode;
}) {
  const [panel, setPanel] = useState<"detail" | "menu" | null>(
    props.onSheetClose || props.focusNonce ? "detail" : null,
  );
  useEffect(() => {
    if (!props.focusNonce) return;
    setPanel("detail");
    props.onFocusConsumed?.();
  }, [props.focusNonce]);
  const [technicalOpen, setTechnicalOpen] = useState(false);
  const insets = useSafeAreaInsets();
  const dismiss = () => {
    setPanel(null);
    setTechnicalOpen(false);
    props.onSheetClose?.();
  };
  const details = () => setPanel("detail");
  const avatar = (size: number) =>
    props.agent ? (
      <AgentAvatar
        profile={props.agent.profile}
        size={size}
        state={props.needsYou ? "needsYou" : "idle"}
      />
    ) : (
      <View
        className="items-center justify-center rounded-2xl bg-subtle"
        style={{ width: size, height: size }}
      >
        <SymbolView name="person.crop.circle" size={size / 2} tintColorClassName="accent-icon" />
      </View>
    );

  return (
    <View className="gap-0.5 px-3.5 py-2">
      {!props.onSheetClose && (
        <>
          <View className="flex-row items-start">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={props.title + ". " + props.ask}
              onPress={details}
              className="min-h-11 min-w-0 flex-1 flex-row items-center gap-3 active:opacity-70"
            >
              <View>
                {avatar(38)}
                {props.needsYou && (
                  <View
                    className="absolute bottom-0 right-0 size-2.5 rounded-full"
                    style={{ backgroundColor: "#ff9f0a" }}
                  />
                )}
              </View>
              <View className="min-w-0 flex-1 gap-0.5">
                <View className="flex-row flex-wrap items-center gap-1.5">
                  <Text className="text-base font-semibold text-foreground" numberOfLines={2}>
                    {props.title}
                  </Text>
                  {props.urgencyLabel ? (
                    <View
                      className="rounded-full px-2 py-0.5"
                      style={{
                        backgroundColor:
                          props.urgencyReason === "outage" ||
                          props.urgencyReason === "client_waiting"
                            ? "rgba(229, 72, 77, 0.16)"
                            : props.urgencyReason === "sign_in"
                              ? "rgba(10, 132, 255, 0.15)"
                              : "rgba(255, 159, 10, 0.18)",
                      }}
                    >
                      <Text
                        className="text-xs font-semibold"
                        style={{
                          color:
                            props.urgencyReason === "outage" ||
                            props.urgencyReason === "client_waiting"
                              ? "#d92d20"
                              : props.urgencyReason === "sign_in"
                                ? "#0071e3"
                                : "#b95400",
                        }}
                      >
                        {props.urgencyLabel}
                      </Text>
                    </View>
                  ) : null}
                </View>
                <Text className="text-sm text-foreground-muted" numberOfLines={1}>
                  {props.ask}
                </Text>
                <ThreadContextSnippet
                  threadTitle={props.threadTitle}
                  latestAssistantPreview={props.latestAssistantPreview}
                  calm
                  compact
                  dedupeAgainst={props.ask}
                />
              </View>
            </Pressable>
            {(props.onNotNow || props.onCloseItem) && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={"More Actions for " + props.title}
                onPress={() => setPanel("menu")}
                className="size-11 items-center justify-center active:opacity-70"
              >
                <SymbolView name="ellipsis" size={20} tintColorClassName="accent-icon" />
              </Pressable>
            )}
          </View>
          <View className="flex-row flex-wrap items-center gap-1 pl-[50px]">
            <CalmButton
              primary={!!props.needsYou}
              label={props.primaryLabel}
              disabled={!!props.disabled}
              accessibilityLabel={props.primaryLabel + ", " + props.title}
              onPress={props.onPrimary ?? details}
            />
            {props.secondaryAction && (
              <CalmButton
                label={props.secondaryAction.label}
                accessibilityLabel={props.secondaryAction.accessibilityLabel}
                onPress={props.secondaryAction.onPress}
              />
            )}
          </View>
        </>
      )}
      {panel !== null && (
        <Modal
          visible
          transparent
          animationType="slide"
          onRequestClose={dismiss}
          statusBarTranslucent
        >
          <View className="flex-1 justify-end bg-black/40" style={{ paddingTop: insets.top + 12 }}>
            <Pressable accessible={false} onPress={dismiss} className="absolute inset-0" />
            <View
              accessibilityViewIsModal
              className="max-h-[92%] rounded-t-3xl bg-grouped-card"
              style={{ paddingBottom: Math.max(insets.bottom, 12) }}
            >
              <View className="flex-row items-center justify-between px-5 pt-3">
                {avatar(44)}
                <CalmButton label="Done" accessibilityLabel="Dismiss Sheet" onPress={dismiss} />
              </View>
              <ScrollView
                automaticallyAdjustKeyboardInsets
                keyboardShouldPersistTaps="handled"
                contentContainerClassName="gap-3 px-5 pb-3 pt-2"
              >
                <Text accessibilityRole="header" className="text-2xl font-bold text-foreground">
                  {props.title}
                </Text>
                {panel === "menu" ? (
                  <View>
                    {props.onNotNow && (
                      <CalmButton
                        label="Not Now (3 Days)"
                        disabled={!!props.disabled}
                        onPress={() => {
                          dismiss();
                          props.onNotNow?.();
                        }}
                      />
                    )}
                    {props.onCloseItem && (
                      <CalmButton
                        label="Close"
                        disabled={!!props.disabled}
                        onPress={() => {
                          dismiss();
                          props.onCloseItem?.();
                        }}
                      />
                    )}
                    <CalmButton label="See Details" onPress={details} />
                  </View>
                ) : (
                  <>
                    <Text className="text-base text-foreground-muted">{props.ask}</Text>
                    <ThreadContextSnippet
                      threadTitle={props.threadTitle}
                      latestAssistantPreview={props.latestAssistantPreview}
                      calm
                      dedupeAgainst={props.ask}
                    />
                    {props.children?.(dismiss)}
                    {props.evidence && (
                      <DetailList
                        label="Evidence"
                        lines={props.evidence}
                        empty="No evidence recorded yet."
                      />
                    )}
                    {props.history && (
                      <DetailList
                        label="History"
                        lines={props.history}
                        empty="No recent history for this item."
                      />
                    )}
                    {props.technical && (
                      <>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityState={{ expanded: technicalOpen }}
                          onPress={() => setTechnicalOpen(!technicalOpen)}
                          className="min-h-11 flex-row items-center justify-between"
                        >
                          <Text className="text-base font-semibold text-foreground">
                            Technical Details
                          </Text>
                          <Text className="text-foreground-muted">{technicalOpen ? "−" : "+"}</Text>
                        </Pressable>
                        {technicalOpen && (
                          <Text selectable className="font-mono text-sm text-foreground-muted">
                            {props.technical}
                          </Text>
                        )}
                      </>
                    )}
                  </>
                )}
              </ScrollView>
            </View>
          </View>
        </Modal>
      )}
    </View>
  );
}

function DetailList(props: { label: string; lines: readonly string[]; empty: string }) {
  return (
    <View className="gap-1">
      <Text accessibilityRole="header" className="text-sm font-semibold text-foreground">
        {props.label}
      </Text>
      <Text selectable className="text-sm text-foreground-muted">
        {props.lines.length ? props.lines.join("\n") : props.empty}
      </Text>
    </View>
  );
}
