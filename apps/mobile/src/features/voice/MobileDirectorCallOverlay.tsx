import type { VoiceDirectorAgendaItem, VoiceDirectorScreenAction } from "@t3tools/contracts";
import { type ComponentRef, useEffect, useRef, useState } from "react";
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { cn } from "../../lib/cn";
import { useMobileDirectorCall, type MobileDirectorCallPhase } from "./mobileDirectorCallContext";

function phaseCopy(phase: MobileDirectorCallPhase, handsFree: boolean): string {
  switch (phase) {
    case "connecting":
      return "Connecting to Director…";
    case "speaking":
      return "Speaking — tap mic to interrupt";
    case "listening":
      return handsFree ? "Listening — auto-sends when you pause" : "Listening — tap to send";
    case "transcribing":
      return "Transcribing…";
    case "thinking":
      return "Checking the board…";
    case "idle":
      return "Tap mic to talk";
  }
}

function phaseDotClassName(phase: MobileDirectorCallPhase): string {
  switch (phase) {
    case "listening":
      return "bg-emerald-500";
    case "speaking":
      return "bg-primary";
    case "connecting":
    case "transcribing":
    case "thinking":
      return "bg-amber-500";
    case "idle":
      return "bg-foreground-muted";
  }
}

function actionIcon(kind: VoiceDirectorScreenAction["kind"]) {
  switch (kind) {
    case "open_provider_auth":
      return "person.crop.circle" as const;
    case "open_sign_in":
      return "globe" as const;
    case "open_visual":
      return "eye" as const;
    case "open_thread":
      return "text.bubble" as const;
    case "open_url":
      return "arrow.triangle.pull" as const;
    case "open_item":
    case "open_today":
      return "bolt.circle" as const;
  }
}

function agendaBadge(kind: VoiceDirectorAgendaItem["kind"]): {
  readonly label: string;
  readonly bgClassName: string;
  readonly textClassName: string;
} {
  switch (kind) {
    case "sign_in":
      return {
        label: "Sign-In",
        bgClassName: "border border-warning-border bg-warning",
        textClassName: "text-warning-foreground",
      };
    case "approval":
      return {
        label: "Approval",
        bgClassName: "bg-primary/15",
        textClassName: "text-primary-text",
      };
    case "question":
      return {
        label: "Question",
        bgClassName: "bg-primary/15",
        textClassName: "text-primary-text",
      };
    case "externalInbox":
      return {
        label: "Client",
        bgClassName: "bg-adaptive-sky-500-a12-a16",
        textClassName: "text-adaptive-sky-700-300",
      };
    case "pr":
      return {
        label: "PR",
        bgClassName: "bg-adaptive-emerald-500-a12-a16",
        textClassName: "text-adaptive-emerald-700-300",
      };
    case "stopped":
      return {
        label: "Stopped",
        bgClassName: "border border-danger-border bg-danger",
        textClassName: "text-danger-foreground",
      };
  }
}

const QUICK_PROMPTS = [
  "Walk me through what's open",
  "Open sign-in",
  "Board status",
  "Open visual",
] as const;

export function MobileDirectorCallOverlay() {
  const call = useMobileDirectorCall();
  const insets = useSafeAreaInsets();
  const [draft, setDraft] = useState("");
  const transcriptScrollRef = useRef<ComponentRef<typeof ScrollView>>(null);

  const lineCount = call.lines.length;
  useEffect(() => {
    if (!call.active || call.minimized || lineCount === 0) return;
    const timer = setTimeout(() => {
      transcriptScrollRef.current?.scrollToEnd({ animated: true });
    }, 60);
    return () => clearTimeout(timer);
  }, [call.active, call.minimized, lineCount]);

  if (!call.active) return null;

  const isListening = call.phase === "listening";
  const isSpeaking = call.phase === "speaking";
  const isBusy =
    call.phase === "connecting" || call.phase === "transcribing" || call.phase === "thinking";
  let latestDirectorLine: (typeof call.lines)[number] | undefined;
  for (let i = call.lines.length - 1; i >= 0; i -= 1) {
    if (call.lines[i]?.who === "Director") {
      latestDirectorLine = call.lines[i];
      break;
    }
  }

  const handlePrimaryMicPress = () => {
    if (isSpeaking) {
      void call.interruptAndListen();
      return;
    }
    if (isBusy) return;
    void call.toggleListening();
  };

  const handleSendDraft = () => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    setDraft("");
    void call.sendText(trimmed);
  };

  // Minimized persistent floating call bar: stays live while the owner signs in,
  // inspects a visual preview in the collaborative browser, or reviews a thread.
  // Positioned cleanly above the iOS Liquid Glass Home toolbar and bottom composers.
  if (call.minimized) {
    const minimizedBottom =
      Platform.OS === "ios" ? Math.max(insets.bottom, 20) + 96 : Math.max(insets.bottom, 16) + 84;
    return (
      <View
        pointerEvents="box-none"
        style={{
          position: "absolute",
          left: 12,
          right: 12,
          bottom: minimizedBottom,
          zIndex: 80,
        }}
      >
        <View className="flex-row items-center gap-2.5 overflow-hidden rounded-2xl border border-border bg-card px-3.5 py-2.5 shadow-lg">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={isListening ? "Stop talking and send" : "Talk to Director"}
            disabled={isBusy}
            onPress={handlePrimaryMicPress}
            className={cn(
              "h-10 w-10 shrink-0 items-center justify-center rounded-full",
              isListening
                ? "bg-emerald-600"
                : isSpeaking
                  ? "bg-primary"
                  : "border border-border bg-grouped-card",
              isBusy && "opacity-60",
            )}
          >
            <SymbolView
              name={isListening ? "stop.fill" : "mic"}
              size={18}
              tintColor={isListening ? "#ffffff" : undefined}
              tintColorClassName={
                isListening ? undefined : isSpeaking ? "accent-primary-foreground" : "accent-icon"
              }
              type="monochrome"
              weight="semibold"
            />
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Expand Director call"
            onPress={() => call.setMinimized(false)}
            className="min-w-0 flex-1 gap-0.5"
          >
            <View className="min-w-0 flex-row items-center gap-1.5">
              <View
                className={cn("h-2 w-2 shrink-0 rounded-full", phaseDotClassName(call.phase))}
              />
              <Text
                className="min-w-0 flex-1 font-t3-bold text-sm text-foreground"
                numberOfLines={1}
              >
                {call.directorName} · {phaseCopy(call.phase, call.handsFree)}
              </Text>
            </View>
            {latestDirectorLine ? (
              <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                {latestDirectorLine.text}
              </Text>
            ) : null}
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Expand call controls"
            onPress={() => call.setMinimized(false)}
            className="h-9 w-9 shrink-0 items-center justify-center rounded-full border border-border bg-grouped-card active:opacity-70"
          >
            <SymbolView
              name="chevron.up"
              size={16}
              tintColorClassName="accent-icon"
              type="monochrome"
              weight="semibold"
            />
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Hang up Director call"
            onPress={() => void call.hangUp()}
            className="h-9 w-9 shrink-0 items-center justify-center rounded-full border border-danger-border bg-danger active:opacity-70"
          >
            <SymbolView
              name="xmark"
              size={16}
              tintColorClassName="accent-danger-foreground"
              type="monochrome"
              weight="semibold"
            />
          </Pressable>
        </View>
      </View>
    );
  }

  // Full conversational Live Voice Director sheet inside a native full-screen Modal
  // so it never bleeds over the Home screen, native headers, or bottom glass toolbar.
  // Keep pulseScale bounded within the 64px mic slot (56 * 1.14 = 63.8px) so the halo
  // never overlaps adjacent buttons, quick prompts, or the text input.
  const pulseScale = isListening ? 1 + Math.min(0.14, call.audioLevel * 0.14) : 1;
  const emptyConversationCopy =
    call.phase === "connecting"
      ? "Connecting to Director…"
      : call.error
        ? "Tap Retry above once this machine finishes syncing."
        : "Tap the mic or pick a prompt below to start talking.";

  return (
    <Modal
      visible
      animationType="slide"
      presentationStyle="fullScreen"
      onRequestClose={() => call.setMinimized(true)}
    >
      <View className="flex-1 bg-screen" style={{ paddingTop: Math.max(insets.top, 14) }}>
        <KeyboardAvoidingView
          behavior={Platform.OS === "ios" ? "padding" : undefined}
          className="flex-1 bg-screen"
        >
          {/* Top Call Header: two-row layout so title, badge, and Hide/End actions never collide */}
          <View className="gap-1.5 border-b border-border bg-screen px-4 pb-3 pt-1">
            <View className="flex-row items-center justify-between gap-3">
              <View className="min-w-0 flex-1 flex-row items-center gap-2">
                <View
                  className={cn("h-2.5 w-2.5 shrink-0 rounded-full", phaseDotClassName(call.phase))}
                />
                <Text
                  className="min-w-0 flex-1 font-t3-bold text-lg text-foreground"
                  numberOfLines={1}
                >
                  {call.directorName}
                </Text>
              </View>

              <View className="shrink-0 flex-row items-center gap-2">
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Minimize call to floating bar"
                  onPress={() => call.setMinimized(true)}
                  className="h-9 flex-row items-center gap-1 rounded-full border border-border bg-grouped-card px-3 active:opacity-70"
                >
                  <SymbolView
                    name="chevron.down"
                    size={14}
                    tintColorClassName="accent-icon"
                    type="monochrome"
                    weight="semibold"
                  />
                  <Text className="font-t3-medium text-xs text-foreground">Hide</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="End Director call"
                  onPress={() => void call.hangUp()}
                  className="h-9 flex-row items-center gap-1 rounded-full bg-red-600 px-3.5 active:opacity-80"
                >
                  <SymbolView
                    name="xmark"
                    size={14}
                    tintColor="#ffffff"
                    type="monochrome"
                    weight="semibold"
                  />
                  <Text className="font-t3-bold text-xs text-white">End</Text>
                </Pressable>
              </View>
            </View>

            <View className="min-w-0 flex-row items-center gap-2">
              <View className="shrink-0 rounded-full border border-border bg-grouped-card px-2 py-0.5">
                <Text className="font-t3-medium text-2xs text-foreground-muted" numberOfLines={1}>
                  {call.usingLocalVoice ? "$0 Local GPU" : "Device Voice"}
                </Text>
              </View>
              <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
                {call.environmentLabel} · {phaseCopy(call.phase, call.handsFree)}
              </Text>
            </View>
          </View>

          {/* Scrollable Stage: Error, Confirmation, Actions, Agenda & Live Transcript */}
          <ScrollView
            ref={transcriptScrollRef}
            className="flex-1 bg-screen"
            contentContainerClassName="gap-4 px-4 py-4"
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            {call.error ? (
              <View className="flex-row items-center justify-between gap-3 rounded-2xl border border-danger-border bg-danger px-3.5 py-3">
                <Text
                  accessibilityRole="alert"
                  className="min-w-0 flex-1 font-t3-medium text-sm text-danger-foreground"
                >
                  {call.error}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Retry connecting to Director"
                  disabled={isBusy}
                  onPress={() => void call.retryCall()}
                  className={cn(
                    "shrink-0 rounded-xl border border-danger-border bg-card px-3 py-1.5 active:opacity-75",
                    isBusy && "opacity-60",
                  )}
                >
                  <Text className="font-t3-bold text-xs text-danger-foreground">Retry</Text>
                </Pressable>
              </View>
            ) : null}

            {call.pending ? (
              <View className="gap-2.5 rounded-2xl border border-primary/30 bg-card p-3.5">
                <Text className="font-t3-bold text-sm text-foreground">
                  Waiting for your confirmation
                </Text>
                <Text className="text-xs text-foreground-muted">
                  Say &ldquo;yes&rdquo; to run it, &ldquo;no&rdquo; to cancel, or tap below.
                </Text>
                <View className="flex-row gap-2">
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => void call.confirmPending()}
                    className="min-w-0 flex-1 flex-row items-center justify-center gap-1.5 rounded-xl bg-primary px-3 py-2.5 active:opacity-80"
                  >
                    <SymbolView
                      name="checkmark"
                      size={15}
                      tintColorClassName="accent-primary-foreground"
                      type="monochrome"
                      weight="semibold"
                    />
                    <Text
                      className="font-t3-bold text-sm text-primary-foreground"
                      numberOfLines={1}
                    >
                      Yes, confirm
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => void call.cancelPending()}
                    className="min-w-0 flex-1 items-center justify-center rounded-xl border border-border bg-grouped-card px-3 py-2.5 active:opacity-70"
                  >
                    <Text className="font-t3-medium text-sm text-foreground" numberOfLines={1}>
                      Cancel
                    </Text>
                  </Pressable>
                </View>
              </View>
            ) : null}

            {/* Direct Screen-Driving Actions from Latest Turn */}
            {call.actions.length > 0 ? (
              <View className="gap-2">
                <Text className="font-t3-bold text-xs uppercase tracking-wider text-foreground-muted">
                  Open on Screen (Call Stays Live)
                </Text>
                <View className="gap-2">
                  {call.actions.map((action) => (
                    <Pressable
                      key={`${action.kind}:${action.label}:${action.itemId ?? action.threadId ?? action.url ?? ""}`}
                      accessibilityRole="button"
                      onPress={() => void call.executeScreenAction(action, { minimize: true })}
                      className="flex-row items-center gap-3 rounded-2xl border border-border bg-card px-3.5 py-3 active:opacity-75"
                    >
                      <View className="h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary/15">
                        <SymbolView
                          name={actionIcon(action.kind)}
                          size={18}
                          tintColorClassName="accent-primary-text"
                          type="monochrome"
                          weight="medium"
                        />
                      </View>
                      <View className="min-w-0 flex-1 gap-0.5">
                        <Text className="font-t3-bold text-sm text-foreground" numberOfLines={1}>
                          {action.label}
                        </Text>
                        {action.detail ? (
                          <Text className="text-xs text-foreground-muted" numberOfLines={2}>
                            {action.detail}
                          </Text>
                        ) : null}
                      </View>
                      <View className="shrink-0">
                        <SymbolView
                          name="arrow.up.right"
                          size={15}
                          tintColorClassName="accent-chevron"
                          type="monochrome"
                          weight="semibold"
                        />
                      </View>
                    </Pressable>
                  ))}
                </View>
              </View>
            ) : null}

            {/* Screen-Only Fallback Detail Card */}
            {call.screen ? (
              <View className="gap-1.5 rounded-2xl border border-warning-border bg-warning p-3.5">
                <Text className="font-t3-bold text-sm text-warning-foreground">
                  {call.screen.title}
                </Text>
                <Text className="text-xs text-warning-foreground">{call.screen.detail}</Text>
              </View>
            ) : null}

            {/* Live Agenda of Open Items Needing Owner */}
            {call.agenda.length > 0 ? (
              <View className="gap-2">
                <Text className="font-t3-bold text-xs uppercase tracking-wider text-foreground-muted">
                  Open Agenda ({call.agenda.length})
                </Text>
                <View className="gap-2">
                  {call.agenda.slice(0, 6).map((item) => {
                    const badge = agendaBadge(item.kind);
                    return (
                      <View
                        key={item.id}
                        className="flex-row items-center gap-3 rounded-2xl border border-border bg-card px-3.5 py-2.5"
                      >
                        <View className="min-w-0 flex-1 gap-1">
                          <View className="min-w-0 flex-row items-center gap-2">
                            <View
                              className={cn("shrink-0 rounded-full px-2 py-0.5", badge.bgClassName)}
                            >
                              <Text
                                className={cn("font-t3-bold text-3xs", badge.textClassName)}
                                numberOfLines={1}
                              >
                                {badge.label}
                              </Text>
                            </View>
                            <Text
                              className="min-w-0 flex-1 font-t3-medium text-sm text-foreground"
                              numberOfLines={1}
                            >
                              {item.title}
                            </Text>
                          </View>
                          {item.detail ? (
                            <Text className="text-xs text-foreground-muted" numberOfLines={2}>
                              {item.detail}
                            </Text>
                          ) : null}
                        </View>
                        <Pressable
                          accessibilityRole="button"
                          onPress={() =>
                            void call.executeScreenAction(item.action, { minimize: true })
                          }
                          className="shrink-0 rounded-xl border border-border bg-grouped-card px-3 py-2 active:opacity-70"
                        >
                          <Text className="font-t3-bold text-xs text-foreground">Open</Text>
                        </Pressable>
                      </View>
                    );
                  })}
                </View>
              </View>
            ) : null}

            {/* Live Conversational Transcript */}
            <View className="gap-2">
              <Text className="font-t3-bold text-xs uppercase tracking-wider text-foreground-muted">
                Live Conversation
              </Text>
              {call.lines.length === 0 ? (
                <Text className="text-sm text-foreground-muted">{emptyConversationCopy}</Text>
              ) : (
                call.lines.map((line) => (
                  <View
                    key={line.id}
                    className={cn(
                      "max-w-[88%] rounded-2xl px-3.5 py-2.5",
                      line.who === "You"
                        ? "self-end bg-primary"
                        : "self-start border border-border bg-grouped-card",
                    )}
                  >
                    <Text
                      className={cn(
                        "text-sm leading-5",
                        line.who === "You" ? "text-primary-foreground" : "text-foreground",
                      )}
                    >
                      {line.text}
                    </Text>
                  </View>
                ))
              )}
            </View>
          </ScrollView>

          {/* Bottom Interactive Controls: Quick Prompts, Big Tactile Mic & Text Input */}
          <View
            className="gap-3 border-t border-border bg-screen px-4 pt-3"
            style={{ paddingBottom: Math.max(insets.bottom, 12) }}
          >
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              className="grow-0 shrink-0"
              contentContainerClassName="gap-2 py-0.5"
            >
              {QUICK_PROMPTS.map((prompt) => (
                <Pressable
                  key={prompt}
                  accessibilityRole="button"
                  disabled={isBusy}
                  onPress={() => void call.sendText(prompt)}
                  className={cn(
                    "shrink-0 rounded-full border border-border bg-card px-3 py-1.5 active:opacity-70",
                    isBusy && "opacity-50",
                  )}
                >
                  <Text className="font-t3-medium text-xs text-foreground" numberOfLines={1}>
                    {prompt}
                  </Text>
                </Pressable>
              ))}
            </ScrollView>

            <View className="flex-row items-center gap-3">
              <View className="min-w-0 flex-1 items-start">
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={
                    call.handsFree ? "Hands-Free mode enabled" : "Tap to Talk mode enabled"
                  }
                  onPress={() => call.setHandsFree(!call.handsFree)}
                  className={cn(
                    "max-w-full rounded-full border px-3 py-2",
                    call.handsFree
                      ? "border-primary/40 bg-primary/15"
                      : "border-border bg-grouped-card",
                  )}
                >
                  <Text
                    numberOfLines={1}
                    className={cn(
                      "font-t3-bold text-xs",
                      call.handsFree ? "text-primary-text" : "text-foreground-muted",
                    )}
                  >
                    {call.handsFree ? "Hands-Free" : "Tap to Talk"}
                  </Text>
                </Pressable>
              </View>

              <View className="relative h-16 w-16 shrink-0 items-center justify-center">
                <View
                  pointerEvents="none"
                  style={{
                    transform: [{ scale: pulseScale }],
                  }}
                  className={cn(
                    "absolute h-14 w-14 rounded-full",
                    isListening ? "bg-emerald-500/25" : "bg-transparent",
                  )}
                />
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={
                    isListening
                      ? "Stop listening and send"
                      : isSpeaking
                        ? "Interrupt Director and talk"
                        : "Tap to talk to Director"
                  }
                  disabled={isBusy}
                  onPress={handlePrimaryMicPress}
                  className={cn(
                    "h-14 w-14 items-center justify-center rounded-full shadow-md active:opacity-85",
                    isListening ? "bg-emerald-600" : "bg-primary",
                    isBusy && "opacity-60",
                  )}
                >
                  <SymbolView
                    name={isListening ? "stop.fill" : "mic"}
                    size={24}
                    tintColor={isListening ? "#ffffff" : undefined}
                    tintColorClassName={isListening ? undefined : "accent-primary-foreground"}
                    type="monochrome"
                    weight="semibold"
                  />
                </Pressable>
              </View>

              <View className="min-w-0 flex-1 items-end">
                <Text className="text-right text-xs text-foreground-muted" numberOfLines={2}>
                  {isListening ? "Tap to send" : isSpeaking ? "Tap to interrupt" : "Tap mic"}
                </Text>
              </View>
            </View>

            <View className="flex-row items-center gap-2">
              <TextInput
                accessibilityLabel="Type or dictate to the Director"
                className="min-h-10 min-w-0 flex-1 rounded-xl border border-input-border bg-input px-3 py-2 text-sm text-foreground"
                placeholder="Or type / ask anything…"
                placeholderTextColor="#71717b"
                value={draft}
                editable={!isBusy}
                returnKeyType="send"
                onChangeText={setDraft}
                onSubmitEditing={handleSendDraft}
              />
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Send message to Director"
                disabled={isBusy || !draft.trim()}
                onPress={handleSendDraft}
                className={cn(
                  "h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary",
                  (isBusy || !draft.trim()) && "opacity-40",
                )}
              >
                <SymbolView
                  name="arrow.up"
                  size={18}
                  tintColorClassName="accent-primary-foreground"
                  type="monochrome"
                  weight="semibold"
                />
              </Pressable>
            </View>
          </View>
        </KeyboardAvoidingView>
      </View>
    </Modal>
  );
}
