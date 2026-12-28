import { NOT_ANSWERED } from "@t3tools/client-runtime/voice-conversation/director-talk";
import type { VoiceMeter } from "@t3tools/client-runtime/voice-conversation/meter";
import { MenuView } from "@react-native-menu/menu";
import { type ComponentRef, useEffect, useMemo, useRef, useState } from "react";
import {
  Keyboard,
  KeyboardAvoidingView,
  Modal,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  TextInput,
  View,
  useWindowDimensions,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { ControlPillMenu } from "../../components/ControlPill";
import { GlassSurface } from "../../components/GlassSurface";
import { cn } from "../../lib/cn";
import { DirectorCallGlow } from "./DirectorCallGlow";
import {
  CallActionCard,
  CallAgenda,
  CallConfirmCard,
  CallErrorCard,
  CallIconButton,
  CallPanel,
  CallPrompts,
  CallScreenCard,
  CallTranscriptLine,
  CallWorkCard,
} from "./DirectorCallParts";
import { DirectorMiniEqualizer, DirectorVoiceOrb } from "./DirectorVoiceOrb";
import { DirectorVoiceSettings } from "./DirectorVoiceSettingsSheet";
import { useDirectorCallColors } from "./directorCallColors";
import {
  useMobileDirectorCall,
  type MobileDirectorCallPhase,
  type MobileDirectorCallStep,
} from "./mobileDirectorCallContext";
import { directorActionKey } from "./speechChunks";

// The shared Android menu draws in the app's own layer, which this full-screen window covers.
const CallMenu = Platform.OS === "android" ? MenuView : ControlPillMenu;

const STEP_COPY: Record<MobileDirectorCallStep, string> = {
  lookup: "Looking It Up…",
  confirm: "Confirming…",
  send: "Sending It to the Agent…",
  stop: "Stopping the Work…",
};

function phaseCopy(
  phase: MobileDirectorCallPhase,
  step: MobileDirectorCallStep | null,
  handsFree: boolean,
  isHoldingToTalk: boolean,
): string {
  switch (phase) {
    case "connecting":
      return "Connecting to Director…";
    case "speaking":
      return step === "lookup" ? "Looking It Up · Tap to interrupt" : "Speaking · Tap to interrupt";
    case "listening":
      if (isHoldingToTalk) return "Listening · Release to send";
      return handsFree ? "Listening · Pause to send" : "Listening · Tap to send";
    case "transcribing":
      return "Transcribing…";
    case "thinking":
      return step ? STEP_COPY[step] : "Thinking…";
    case "idle":
      return "Ready · Tap or hold to talk";
  }
}

const FALLBACK_PROMPTS = [
  "Walk me through what's open",
  "Board status",
  "Open sign-in",
  "Open visual",
] as const;

const END_CALL_RED = "#ff3b30";

export function MobileDirectorCallOverlay() {
  const call = useMobileDirectorCall();
  return call.active ? <ActiveDirectorCall key={call.environmentId} /> : null;
}

function ActiveDirectorCall() {
  const call = useMobileDirectorCall();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const colors = useDirectorCallColors();
  const [driving, setDriving] = useState(false);
  const previousHandsFree = useRef(false);
  const { setHandsFree } = call;
  useEffect(() => {
    if (driving) return () => setHandsFree(previousHandsFree.current);
  }, [driving, setHandsFree]);
  const [draft, setDraft] = useState("");
  const [typing, setTyping] = useState(false);
  const [panel, setPanel] = useState<"agenda" | "voice" | null>(null);
  const transcriptScrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const didLongPressHoldRef = useRef(false);
  const releaseHoldRef = useRef(call.releaseHoldToTalk);
  useEffect(() => {
    releaseHoldRef.current = call.releaseHoldToTalk;
  }, [call.releaseHoldToTalk]);
  // Android's Back button closes the keyboard but leaves the field focused.
  useEffect(() => {
    const hidden = Keyboard.addListener("keyboardDidHide", () => setTyping(false));
    return () => hidden.remove();
  }, []);

  const lineCount = call.lines.length;
  // The orb fills the screen until the owner asks for the conversation or starts typing.
  const showConversation = call.displayMode === "hybrid" || typing;
  useEffect(() => {
    if (!call.active || call.minimized || !showConversation || lineCount === 0) return;
    const timer = setTimeout(() => {
      transcriptScrollRef.current?.scrollToEnd({ animated: true });
    }, 60);
    return () => clearTimeout(timer);
  }, [call.active, call.minimized, lineCount, showConversation]);
  // The newest words are at the end, in both views.
  const liveWords = call.liveWords?.trim() || null;
  useEffect(() => {
    if (liveWords) transcriptScrollRef.current?.scrollToEnd({ animated: false });
  }, [liveWords]);

  useEffect(() => {
    if (!call.active || call.minimized || !call.environmentId) return;
    return () => {
      if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
      // The button goes away with the screen, so its release would never arrive.
      if (didLongPressHoldRef.current) void releaseHoldRef.current();
      didLongPressHoldRef.current = false;
    };
  }, [call.active, call.environmentId, call.minimized]);

  const swipeDownResponder = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_evt, gesture) =>
          gesture.dy > 14 && Math.abs(gesture.dy) > Math.abs(gesture.dx) * 1.4,
        onPanResponderRelease: (_evt, gesture) => {
          if (gesture.dy >= 56 || gesture.vy >= 0.7) {
            call.setMinimized(true);
          }
        },
      }),
    [call],
  );

  if (!call.active) return null;

  const voiceNote =
    call.error || !call.voiceNote
      ? null
      : call.voiceNote === "device"
        ? "Using this phone’s voice. The server’s voice can’t be reached."
        : call.voiceNote === "ignored"
          ? NOT_ANSWERED
          : "The voice stopped. The rest of the answer is here in text.";
  const canCancel =
    call.phase === "thinking" && call.canCancel === true && !(driving && call.pending);
  const callState = call.error
    ? "Call Interrupted"
    : call.phase === "idle" && (call.onHold || call.muted)
      ? call.onHold
        ? "On Hold"
        : "Muted"
      : call.reconnecting
        ? "Reconnecting…"
        : phaseCopy(call.phase, call.callStep ?? null, call.handsFree, call.isHoldingToTalk);
  const callStatus =
    canCancel && !call.error
      ? `${callState.replace(/…$/u, "")} · Tap the orb to cancel`
      : callState;
  const isListening = call.phase === "listening";
  const isSpeaking = call.phase === "speaking";
  const isBusy =
    call.phase === "connecting" || call.phase === "transcribing" || call.phase === "thinking";
  const canRetake = call.phase === "transcribing" && !call.pending && !call.screen;
  const openAgendaItems = call.agenda.filter((entry) => entry.kind !== "stopped");
  const rawSuggestions = call.workStatus
    ? []
    : call.error || call.pending || call.screen
      ? []
      : call.suggestions.length > 0
        ? call.suggestions
        : FALLBACK_PROMPTS;

  let latestDirectorLine: (typeof call.lines)[number] | undefined;
  let latestUserLine: (typeof call.lines)[number] | undefined;
  for (let i = call.lines.length - 1; i >= 0; i -= 1) {
    const entry = call.lines[i];
    if (!latestDirectorLine && entry?.who === "Director") {
      latestDirectorLine = entry;
    }
    if (!latestUserLine && entry?.who === "You") {
      latestUserLine = entry;
    }
    if (latestDirectorLine && latestUserLine) break;
  }

  const handlePrimaryMicPress = () => {
    if (didLongPressHoldRef.current) {
      didLongPressHoldRef.current = false;
      return;
    }
    if (call.error) {
      void call.retryCall();
      return;
    }
    if (driving && call.pending) return;
    if (isSpeaking || canRetake || canCancel) {
      void call.interruptAndListen();
      return;
    }
    if (isBusy) return;
    void call.toggleListening();
  };

  const silenceOnPressIn = () => {
    if (isSpeaking && !call.error && !(driving && call.pending)) call.stopSpeaking?.();
  };

  const handleMicPressIn = () => {
    didLongPressHoldRef.current = false;
    if (call.error || isBusy || isListening) return;
    // Silence immediately, but wait for a committed tap or hold to open the mic.
    silenceOnPressIn();
    if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
    holdTimerRef.current = setTimeout(() => {
      didLongPressHoldRef.current = true;
      void call.startHoldToTalk();
    }, 280);
  };

  const handleMicPressOut = () => {
    if (holdTimerRef.current) {
      clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
    if (didLongPressHoldRef.current || call.isHoldingToTalk) {
      void call.releaseHoldToTalk();
    }
  };

  const handleSendDraft = () => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    setDraft("");
    void call.sendText(trimmed);
  };

  // Minimized Liquid Glass floating capsule: stays live while the owner signs in,
  // inspects a visual preview, or reviews a thread. Positioned cleanly above the
  // iOS Liquid Glass toolbar.
  if (call.minimized) {
    const minimizedBottom =
      Platform.OS === "ios" ? Math.max(insets.bottom, 20) + 96 : Math.max(insets.bottom, 16) + 84;
    return (
      <View
        pointerEvents="box-none"
        style={{
          position: "absolute",
          left: 14,
          right: 14,
          bottom: minimizedBottom,
          zIndex: 80,
        }}
      >
        <GlassSurface
          className="rounded-full"
          fallbackClassName="bg-card"
          style={{ borderRadius: 999 }}
        >
          <View className="flex-row items-center gap-2.5 px-3 py-2">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                isListening
                  ? "Stop talking and send"
                  : canCancel
                    ? "Cancel This Request"
                    : "Talk to Director"
              }
              disabled={isBusy && !canRetake && !canCancel}
              onPress={handlePrimaryMicPress}
              onPressIn={silenceOnPressIn}
              hitSlop={4}
              className={cn(
                "h-10 w-10 shrink-0 items-center justify-center rounded-full",
                isBusy && "opacity-60",
              )}
            >
              <DirectorVoiceOrb
                status={call.error ? "offline" : call.pending ? "attention" : "ready"}
                phase={call.phase}
                size="mini"
              />
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Expand Director call"
              onPress={() => call.setMinimized(false)}
              className="min-w-0 flex-1 gap-0.5"
            >
              <View className="min-w-0 flex-row items-center gap-2">
                <Text
                  className="min-w-0 flex-1 font-t3-bold text-sm text-foreground"
                  numberOfLines={1}
                >
                  {call.workStatus ? call.environmentLabel : call.directorName} ·{" "}
                  {callStatus.split(" · ")[0]}
                </Text>
                {/* Nobody is talking while it works, and the words need the room. */}
                {isBusy ? null : (
                  <DirectorMiniEqualizer phase={call.phase} meter={call.meter} height={12} />
                )}
              </View>
              {liveWords || latestDirectorLine ? (
                <Text
                  className="text-xs text-foreground-muted"
                  numberOfLines={1}
                  ellipsizeMode={liveWords ? "head" : "tail"}
                >
                  {liveWords ? `“${liveWords}”` : latestDirectorLine?.text}
                </Text>
              ) : null}
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Expand call controls"
              onPress={() => call.setMinimized(false)}
              className="h-[44px] w-[44px] shrink-0 items-center justify-center rounded-full active:opacity-60"
            >
              <SymbolView
                name="chevron.up"
                size={15}
                tintColorClassName="accent-icon"
                type="monochrome"
                weight="semibold"
              />
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Hang up Director call"
              onPress={() => void call.hangUp()}
              className="h-[44px] w-[44px] shrink-0 items-center justify-center rounded-full active:opacity-70"
              style={{ backgroundColor: END_CALL_RED }}
            >
              <SymbolView
                name="phone.down.fill"
                size={18}
                tintColor="#ffffff"
                type="monochrome"
                weight="semibold"
              />
            </Pressable>
          </View>
        </GlassSurface>
      </View>
    );
  }

  const orbLabel = call.error
    ? "Try the call again"
    : canCancel
      ? "Cancel This Request"
      : isSpeaking || canRetake
        ? "Interrupt Director and talk"
        : isListening
          ? "Stop talking and send"
          : call.muted
            ? "Unmute and talk"
            : "Tap or hold orb to talk";
  const orbDisabled = isBusy && !canRetake && !canCancel && !call.error;
  const quiet = Boolean(call.error || call.muted || call.onHold);
  // The size is picked once from the screen, so nothing in a call can make the orb grow or shrink.
  const orbSize = Math.round(Math.max(112, Math.min(260, height * 0.5 - 164)));
  const status = (
    <CallStatus
      text={callStatus}
      large={driving}
      phase={call.phase}
      meter={call.meter}
      quiet={quiet}
    />
  );

  if (driving) {
    const exit = () => {
      setDriving(false);
    };
    return (
      <Modal visible animationType="fade" presentationStyle="fullScreen" onRequestClose={exit}>
        <View className="flex-1 bg-screen">
          <DirectorCallGlow phase={call.phase} meter={call.meter} quiet={quiet} />
          <View
            className="flex-1 justify-between gap-4 px-6"
            style={{ paddingTop: insets.top + 12, paddingBottom: insets.bottom + 16 }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Exit Driving Mode"
              onPress={exit}
              className="min-h-14 items-center justify-center active:opacity-60"
            >
              <Text className="font-t3-medium text-lg text-foreground">Exit Driving Mode</Text>
            </Pressable>
            <View className="min-h-0 flex-1 items-center justify-center gap-6">
              <View style={{ opacity: call.muted ? 0.45 : 1 }}>
                <DirectorVoiceOrb
                  phase={call.phase}
                  status={call.error ? "offline" : "ready"}
                  dimension={orbSize}
                  onPress={handlePrimaryMicPress}
                  onPressIn={silenceOnPressIn}
                  accessibilityLabel={canCancel ? "Cancel This Request" : "Director Microphone"}
                />
              </View>
              {call.pending && !call.error ? (
                <Text
                  accessibilityLiveRegion="polite"
                  className="text-center font-t3-bold text-2xl text-foreground"
                >
                  Review When Parked
                </Text>
              ) : (
                status
              )}
            </View>
            {call.phoneCall ? (
              <GlassSurface chrome="none" fallbackClassName="bg-card" style={{ borderRadius: 36 }}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => call.toggleMute?.()}
                  className="min-h-[72px] items-center justify-center active:opacity-60"
                >
                  <Text className="font-t3-bold text-xl text-foreground">
                    {call.muted ? "Unmute" : "Mute"}
                  </Text>
                </Pressable>
              </GlassSurface>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="End Director call"
              onPress={() => void call.hangUp()}
              className="min-h-[72px] flex-row items-center justify-center gap-3 rounded-full active:opacity-80"
              style={{ backgroundColor: END_CALL_RED }}
            >
              <SymbolView
                name="phone.down.fill"
                size={26}
                tintColor="#ffffff"
                type="monochrome"
                weight="semibold"
              />
              <Text className="font-t3-bold text-xl text-white">End Call</Text>
            </Pressable>
          </View>
        </View>
      </Modal>
    );
  }

  const spotlightAction = call.actions[0] ?? latestDirectorLine?.actions?.[0] ?? null;
  const currentCards = new Set(latestDirectorLine?.actions?.map(directorActionKey));
  const normalizedSpotlightLabel = spotlightAction?.label.trim().toLowerCase() ?? null;
  const visibleSuggestions = rawSuggestions.filter((prompt) => {
    if (!normalizedSpotlightLabel || call.error) return true;
    return prompt.trim().toLowerCase() !== normalizedSpotlightLabel;
  });

  const startDriving = () => {
    previousHandsFree.current = call.handsFree;
    call.setHandsFree(true);
    setPanel(null);
    setDriving(true);
    if (call.phase === "idle" && !call.pending && !call.error && !call.muted) {
      void call.toggleListening();
    }
  };
  // In a hands-free phone call the microphone is already open, so its button mutes. Otherwise it
  // is the button to talk.
  const mutes = call.phoneCall === true && (call.handsFree || call.muted === true);
  const hasDraft = draft.trim().length > 0;
  const menuActions = [
    // Mute stays one tap further away whenever the bar shows another button in its place.
    ...(call.phoneCall && (!mutes || hasDraft)
      ? [{ id: "mute", title: call.muted ? "Unmute" : "Mute" }]
      : []),
    { id: "voice", title: call.workStatus ? "Voice and Speed" : "Speed" },
    ...(call.error ? [] : [{ id: "driving", title: "Driving Mode" }]),
    {
      id: "conversation",
      title: call.displayMode === "hybrid" ? "Hide Conversation" : "Show Conversation",
    },
    ...(call.environmentLabel && !call.workStatus
      ? [
          {
            id: "server",
            title: `Connected to ${call.environmentLabel}`,
            attributes: { disabled: true },
          },
        ]
      : []),
  ];
  const handleMenuAction = (id: string) => {
    if (id === "mute") call.toggleMute?.();
    else if (id === "voice") setPanel("voice");
    else if (id === "driving") startDriving();
    else if (id === "conversation") {
      call.setDisplayMode(call.displayMode === "hybrid" ? "ambient" : "hybrid");
    }
  };

  const intro = call.workStatus
    ? "Try “Catch me up” or “Show preview.” Say “Stop work” to interrupt the agent. Your computer asks before sharing an app."
    : call.phase === "connecting"
      ? "Waking up your Director…"
      : "What would you like to talk about?";
  const lastLine = call.lines.at(-1);
  // While it thinks, show what it heard instead of the last answer.
  const heard = isBusy && lastLine?.who === "You" ? lastLine : null;
  const words = liveWords ?? heard?.text;
  const caption = words ? `“${words}”` : (latestDirectorLine?.text ?? intro);

  return (
    <Modal
      visible={call.active}
      animationType="slide"
      presentationStyle="fullScreen"
      onRequestClose={() => call.setMinimized(true)}
    >
      <View className="flex-1 bg-screen">
        <DirectorCallGlow phase={call.phase} meter={call.meter} quiet={quiet} />
        <View
          className="flex-1"
          style={{ paddingTop: insets.top, paddingBottom: Math.max(insets.bottom, 12) }}
        >
          <KeyboardAvoidingView
            className="flex-1"
            behavior={Platform.OS === "ios" ? "padding" : undefined}
          >
            {/* Pull the header down to shrink the call into its floating bar. */}
            <View
              {...swipeDownResponder.panHandlers}
              className="min-h-[60px] flex-row items-center justify-between px-4 py-2"
            >
              <View
                pointerEvents="box-none"
                className="absolute inset-0 items-center justify-center"
              >
                {showConversation ? (
                  <View style={{ opacity: call.muted ? 0.45 : 1 }}>
                    <DirectorVoiceOrb
                      phase={call.phase}
                      status={call.error ? "offline" : "ready"}
                      size="compact"
                      dimension={56}
                      onPress={handlePrimaryMicPress}
                      onPressIn={handleMicPressIn}
                      onPressOut={handleMicPressOut}
                      accessibilityLabel={orbLabel}
                      accessibilityDisabled={orbDisabled}
                    />
                  </View>
                ) : (
                  <Text className="font-t3-bold text-lg text-foreground" numberOfLines={1}>
                    {call.directorName}
                  </Text>
                )}
              </View>
              <CallIconButton
                icon="chevron.down"
                accessibilityLabel="Minimize call to floating pill"
                onPress={() => call.setMinimized(true)}
              />
              <GlassSurface chrome="none" fallbackClassName="bg-card" style={{ borderRadius: 22 }}>
                <View className="flex-row items-center">
                  {!call.workStatus ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={
                        panel === "agenda" ? "Hide open agenda" : "Show open agenda"
                      }
                      onPress={() => setPanel(panel === "agenda" ? null : "agenda")}
                      className="h-[44px] min-w-[44px] flex-row items-center justify-center gap-1.5 pl-3.5 pr-1.5 active:opacity-60"
                    >
                      <SymbolView
                        name="list.bullet"
                        size={17}
                        tintColorClassName="accent-icon"
                        type="monochrome"
                        weight="semibold"
                      />
                      {openAgendaItems.length > 0 ? (
                        <Text className="font-t3-bold text-sm text-foreground">
                          {openAgendaItems.length > 99 ? "99+" : openAgendaItems.length}
                        </Text>
                      ) : null}
                    </Pressable>
                  ) : null}
                  <CallMenu
                    title=""
                    actions={menuActions}
                    onPressAction={({ nativeEvent }) => handleMenuAction(nativeEvent.event)}
                  >
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Call options"
                      className="h-[44px] w-[44px] items-center justify-center active:opacity-60"
                    >
                      <SymbolView
                        name="ellipsis"
                        size={18}
                        tintColorClassName="accent-icon"
                        type="monochrome"
                        weight="semibold"
                      />
                    </Pressable>
                  </CallMenu>
                </View>
              </GlassSurface>
            </View>

            {showConversation ? (
              <>
                {/* An open panel ends mid-screen and would cut this line in half. */}
                <View style={{ opacity: panel ? 0 : 1 }}>{status}</View>
                <ScrollView
                  ref={transcriptScrollRef}
                  className="min-h-0 flex-1"
                  contentContainerClassName="gap-5 px-5 py-4"
                  keyboardShouldPersistTaps="handled"
                >
                  {call.lines.length === 0 && !liveWords && !call.error ? (
                    <Text className="text-lg leading-7 text-foreground-muted">{intro}</Text>
                  ) : (
                    call.lines.map((line) => (
                      <CallTranscriptLine
                        key={line.id}
                        line={line}
                        cards={(line.actions ?? []).filter(
                          (action) =>
                            line === latestDirectorLine ||
                            !currentCards.has(directorActionKey(action)),
                        )}
                      />
                    ))
                  )}
                  {liveWords ? (
                    <CallTranscriptLine
                      line={{ id: "live", who: "You", text: liveWords, createdAt: 0 }}
                      cards={[]}
                    />
                  ) : null}
                </ScrollView>
              </>
            ) : (
              <>
                <View
                  className="items-center pt-2"
                  style={{ opacity: call.muted && !call.error ? 0.45 : 1 }}
                >
                  <DirectorVoiceOrb
                    phase={call.phase}
                    status={call.error ? "offline" : "ready"}
                    dimension={orbSize}
                    onPress={handlePrimaryMicPress}
                    onPressIn={handleMicPressIn}
                    onPressOut={handleMicPressOut}
                    accessibilityLabel={orbLabel}
                    accessibilityDisabled={orbDisabled}
                  />
                </View>
                {/* An open panel ends mid-screen and would cut this line in half. */}
                <View style={{ opacity: panel ? 0 : 1 }}>{status}</View>
                <ScrollView
                  key={liveWords ? "live" : lineCount}
                  ref={transcriptScrollRef}
                  className="min-h-0 flex-1"
                  contentContainerClassName="grow px-6 pb-4 pt-2"
                >
                  {call.error && lineCount === 0 && !liveWords ? null : (
                    <Text
                      className={cn(
                        "text-center font-t3-medium",
                        caption.length < 90
                          ? "text-2xl leading-8"
                          : caption.length < 220
                            ? "text-xl leading-7"
                            : "text-lg leading-7",
                        isBusy || call.error ? "text-foreground-muted" : "text-foreground",
                      )}
                    >
                      {caption}
                    </Text>
                  )}
                </ScrollView>
              </>
            )}

            <View className="shrink-0 gap-2.5 px-4 pt-1">
              {voiceNote ? (
                <Text
                  accessibilityRole="alert"
                  className="px-2 text-center text-sm leading-5 text-foreground-muted"
                >
                  {voiceNote}
                </Text>
              ) : null}
              <CallWorkCard busy={isBusy} />
              {call.error ? (
                <CallErrorCard />
              ) : call.pending ? (
                <CallConfirmCard screen={showConversation ? null : call.screen} />
              ) : showConversation ? null : (
                <>
                  {call.screen ? <CallScreenCard screen={call.screen} /> : null}
                  {spotlightAction ? (
                    <CallActionCard action={spotlightAction} spoken={caption} />
                  ) : null}
                </>
              )}
              {typing ? null : <CallPrompts prompts={visibleSuggestions} busy={isBusy} />}

              <View className="flex-row items-center gap-2.5">
                <GlassSurface
                  chrome="none"
                  fallbackClassName="bg-card"
                  className="min-w-0 flex-1"
                  style={{ borderRadius: 28 }}
                >
                  <View className="h-14 flex-row items-center pl-5 pr-[5px]">
                    <TextInput
                      value={draft}
                      onChangeText={setDraft}
                      onSubmitEditing={handleSendDraft}
                      onFocus={() => setTyping(true)}
                      onBlur={() => setTyping(false)}
                      placeholder={call.muted ? "Type, or unmute" : "Ask or just talk"}
                      placeholderTextColor={colors.hint}
                      accessibilityLabel={`Message ${call.directorName}`}
                      returnKeyType="send"
                      editable={!isBusy}
                      className="h-14 min-w-0 flex-1 text-base text-foreground"
                    />
                    {hasDraft ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="Send message to Director"
                        disabled={isBusy}
                        onPress={handleSendDraft}
                        className="h-[46px] w-[46px] shrink-0 items-center justify-center rounded-full active:opacity-70"
                        style={{ backgroundColor: colors.tint }}
                      >
                        <SymbolView
                          name="arrow.up"
                          size={19}
                          tintColor={colors.onTint}
                          type="monochrome"
                          weight="bold"
                        />
                      </Pressable>
                    ) : mutes ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={call.muted ? "Unmute" : "Mute"}
                        accessibilityState={{ selected: call.muted === true }}
                        onPress={() => call.toggleMute?.()}
                        className={cn(
                          "h-[46px] w-[46px] shrink-0 items-center justify-center rounded-full active:opacity-70",
                          call.muted && "bg-foreground",
                        )}
                      >
                        <SymbolView
                          name={call.muted ? "mic.slash" : "mic"}
                          size={21}
                          tintColorClassName={call.muted ? "accent-screen" : "accent-icon"}
                          type="monochrome"
                          weight="semibold"
                        />
                      </Pressable>
                    ) : (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={
                          isListening || isSpeaking || canRetake || canCancel
                            ? orbLabel
                            : "Tap or hold to talk"
                        }
                        disabled={isBusy && !canRetake && !canCancel}
                        onPress={handlePrimaryMicPress}
                        onPressIn={handleMicPressIn}
                        onPressOut={handleMicPressOut}
                        className={cn(
                          "h-[46px] w-[46px] shrink-0 items-center justify-center rounded-full active:opacity-70",
                          isBusy && "opacity-60",
                        )}
                        style={{ backgroundColor: isSpeaking ? colors.bubble : colors.tint }}
                      >
                        <SymbolView
                          name={isListening ? "stop.fill" : "mic"}
                          size={isListening ? 18 : 21}
                          tintColor={isSpeaking ? colors.tint : colors.onTint}
                          type="monochrome"
                          weight="semibold"
                        />
                      </Pressable>
                    )}
                  </View>
                </GlassSurface>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="End Director call"
                  onPress={() => void call.hangUp()}
                  className="h-14 w-14 shrink-0 items-center justify-center rounded-full active:opacity-80"
                  style={{ backgroundColor: END_CALL_RED }}
                >
                  <SymbolView
                    name="phone.down.fill"
                    size={24}
                    tintColor="#ffffff"
                    type="monochrome"
                    weight="semibold"
                  />
                </Pressable>
              </View>
            </View>
          </KeyboardAvoidingView>
        </View>

        {panel === "voice" || (panel === "agenda" && !call.workStatus) ? (
          <CallPanel top={insets.top + 60} onClose={() => setPanel(null)}>
            {panel === "voice" ? (
              <DirectorVoiceSettings onClose={() => setPanel(null)} />
            ) : (
              <CallAgenda
                openCount={openAgendaItems.length}
                busy={isBusy}
                onClose={() => setPanel(null)}
              />
            )}
          </CallPanel>
        ) : null}
      </View>
    </Modal>
  );
}

function CallStatus({
  text,
  phase,
  meter,
  quiet,
  large,
}: {
  readonly text: string;
  readonly phase: MobileDirectorCallPhase;
  readonly meter: VoiceMeter;
  readonly quiet: boolean;
  readonly large: boolean;
}) {
  const colors = useDirectorCallColors();
  const live = !quiet && phase !== "idle";
  const [state, hint] = text.split(" · ");
  return (
    <View
      accessibilityLiveRegion="polite"
      className={cn(
        "min-h-[40px] flex-row flex-wrap items-center justify-center px-6",
        large ? "gap-x-3" : "gap-x-2",
      )}
    >
      {live ? (
        <DirectorMiniEqualizer
          phase={phase}
          meter={meter}
          height={large ? 22 : 14}
          color={colors.tint}
        />
      ) : null}
      <Text
        className={cn(
          "font-t3-bold",
          large ? "text-2xl" : "text-base",
          !live && "text-foreground-muted",
        )}
        style={live ? { color: colors.tint } : undefined}
      >
        {state}
      </Text>
      {hint ? (
        <Text
          className={cn(
            // The light behind it is at its brightest while the Director talks.
            phase === "speaking" ? "text-foreground" : "text-foreground-muted",
            large ? "text-xl" : "text-base",
          )}
        >
          {hint}
        </Text>
      ) : null}
    </View>
  );
}
