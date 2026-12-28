import { useIsFocused, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { computerFailureMessage } from "@t3tools/client-runtime/state/computers";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, SHARED_BROWSER_AGENT_ID } from "@t3tools/contracts";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ActivityIndicator, AppState, Platform, Pressable, View } from "react-native";
import { KeyboardAvoidingView, useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView, type AppSymbolName } from "../../components/AppSymbol";
import { AppText, AppTextInput } from "../../components/AppText";
import { computerLiveViewUrl, computersEnvironment } from "../../state/computers";
import { useServerConfigs } from "../../state/entities";
import { useIsEnvironmentOwner } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useMobileDirectorCall } from "../voice/mobileDirectorCallContext";
import { typingChange } from "./computer-screen-document";
import {
  createComputerScreenSession,
  INITIAL_COMPUTER_SCREEN,
  type ComputerScreenState,
} from "./computerScreenSession";
import { ComputerScreenWebView, type ComputerScreenRef } from "./ComputerScreenWebView";

/** Room for the call bar, which floats over the bottom of the picture during a call. */
const CALL_BAR_SPACE = 104;

const SWITCHED_OFF =
  "The shared browser is switched off. On your computer, turn on Agent Computers in Agents > Manage > Director Switches.";

type ComputerScreenRouteProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly computerId: string;
}>;

/** An agent computer's live screen, such as the shared browser. Watching first; the owner can take control. */
export function ComputerScreenRouteScreen({ route }: ComputerScreenRouteProps) {
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const { computerId } = route.params;
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const call = useMobileDirectorCall();
  const owner = useIsEnvironmentOwner(environmentId);
  const keyboardVisible = useKeyboardState((state) => state.isVisible);
  const focused = useIsFocused();
  const foreground = useForeground();
  const visible = focused && foreground;
  const capabilities = useServerConfigs().get(environmentId)?.environment.capabilities;
  // Kept while the server is away, which is when it matters.
  const returnsControl = useRef(false);
  useEffect(() => {
    if (capabilities) returnsControl.current = capabilities.computerControlReturn === true;
  }, [capabilities]);

  const command = useAtomCommand(computersEnvironment.command, { reportFailure: false });
  const liveViewUrl = useAtomCommand(computerLiveViewUrl, { reportFailure: false });
  const page = useRef<ComputerScreenRef>(null);
  const session = useRef<ReturnType<typeof createComputerScreenSession> | null>(null);
  const [screen, setScreen] = useState<ComputerScreenState>(INITIAL_COMPUTER_SCREEN);
  const [zoomed, setZoomed] = useState(false);
  const [typed, setTyped] = useState("");
  const [shown, setShown] = useState(false);

  const prepare = useCallback(async () => {
    const listed = await command({ environmentId, input: { _tag: "list" } });
    if (listed._tag === "Failure") return computerFailureMessage(squashAtomCommandFailure(listed));
    if (!listed.value.enabled) return SWITCHED_OFF;
    if (listed.value.setupNeeded !== null) return listed.value.setupNeeded;
    const state = listed.value.computers.find(({ agentId }) => agentId === computerId)?.state;
    if (state === "running" || state === "starting") return null;
    const started = await command({ environmentId, input: { _tag: "start", agentId: computerId } });
    return started._tag === "Failure"
      ? computerFailureMessage(squashAtomCommandFailure(started))
      : null;
  }, [command, computerId, environmentId]);

  const address = useCallback(
    async (control: boolean) => {
      const url = await liveViewUrl({ environmentId, agentId: computerId, control });
      if (url._tag === "Failure") throw squashAtomCommandFailure(url);
      if (url.value === null) throw new Error("The server is not connected.");
      return url.value;
    },
    [computerId, environmentId, liveViewUrl],
  );

  // Leaving the screen or the app hangs up, which gives control back to the agents. A layout effect,
  // because its cleanup still finds the page when the screen closes.
  useLayoutEffect(() => {
    if (!visible) return;
    const current = createComputerScreenSession({
      prepare,
      address,
      connect: (input) => page.current?.connect(input),
      disconnect: () => page.current?.disconnect(),
      returnsControl: () => returnsControl.current,
      onState: setScreen,
    });
    session.current = current;
    void current.open();
    return () => {
      session.current = null;
      current.close();
    };
  }, [address, prepare, visible]);

  const live = screen.phase === "live";
  const driving = live && screen.control;
  /** Starts the field again, empty and hidden. */
  const forget = () => {
    setTyped("");
    setShown(false);
  };
  const setControl = (control: boolean) => {
    forget();
    session.current?.setControl(control);
  };
  const typing = (next: string) => {
    page.current?.type(typingChange(typed, next));
    setTyped(next);
  };

  return (
    <View className="flex-1 bg-sheet" style={{ paddingTop: insets.top }}>
      <View className="flex-row items-center gap-2 px-3 pb-2 pt-1">
        <RoundButton label="Close" icon="xmark" onPress={() => navigation.goBack()} />
        <View className="flex-1 items-center">
          <AppText accessibilityRole="header" className="text-base font-medium" numberOfLines={1}>
            {computerId === SHARED_BROWSER_AGENT_ID ? "Shared Browser" : "Agent Computer"}
          </AppText>
          <AppText
            accessibilityLiveRegion="polite"
            className="text-xs text-foreground-muted"
            numberOfLines={1}
          >
            {statusLabel(screen)}
          </AppText>
        </View>
        <RoundButton
          label={zoomed ? "Zoom Out" : "Zoom In"}
          icon={zoomed ? "minus.magnifyingglass" : "plus.magnifyingglass"}
          disabled={!live}
          onPress={() => page.current?.zoom()}
        />
      </View>
      <KeyboardAvoidingView behavior="padding" className="flex-1" enabled={Platform.OS === "ios"}>
        <View
          className="flex-1 border-t border-border-subtle bg-screen"
          style={{
            paddingBottom: call.active && call.minimized && !keyboardVisible ? CALL_BAR_SPACE : 0,
          }}
        >
          <View className="flex-1">
            <ComputerScreenWebView
              ref={page}
              onStatus={(status, code) => session.current?.status(status, code)}
              onZoom={setZoomed}
              // The next field on the page may be the one for a password.
              onClicked={forget}
            />
            {live ? null : (
              <View className="absolute inset-0 items-center justify-center gap-4 bg-screen px-8">
                {screen.phase === "problem" ? (
                  <>
                    <AppText
                      accessibilityLiveRegion="polite"
                      className="text-center text-base text-foreground"
                    >
                      {screen.problem}
                    </AppText>
                    <PillButton label="Reconnect" onPress={() => void session.current?.open()} />
                  </>
                ) : (
                  <ActivityIndicator colorClassName="accent-icon" />
                )}
              </View>
            )}
          </View>
        </View>
        <View
          className="flex-row items-center gap-3 border-t border-border-subtle px-4 pt-2"
          style={{ paddingBottom: keyboardVisible ? 8 : Math.max(insets.bottom, 8) }}
        >
          {driving ? (
            <>
              <PillButton label="Give Back" onPress={() => setControl(false)} />
              <View className="min-w-0 flex-1">
                <AppTextInput
                  accessibilityLabel="Type on the Shared Screen"
                  autoCapitalize="none"
                  autoComplete="off"
                  autoCorrect={false}
                  className="h-11 min-h-11 w-full rounded-full py-0 pl-4 pr-11"
                  // iOS empties a hidden field when it is typed in again. That must erase nothing there.
                  onBlur={forget}
                  onChangeText={typing}
                  onKeyPress={(event) => {
                    if (event.nativeEvent.key === "Backspace" && typed === "") {
                      page.current?.type({ erase: 1, text: "" });
                    }
                  }}
                  onSubmitEditing={() => {
                    page.current?.type({ erase: 0, text: "\n" });
                    forget();
                  }}
                  placeholder="Tap a field, then type"
                  returnKeyType="go"
                  // The page is only a picture, so the app cannot tell when a password is typed. While
                  // hidden, iOS allows no dictation and no other alphabets, so it can be shown.
                  secureTextEntry={!shown}
                  spellCheck={false}
                  submitBehavior="submit"
                  value={typed}
                />
                <View className="absolute inset-y-0 right-0">
                  <RoundButton
                    label={shown ? "Hide What You Type" : "Show What You Type"}
                    icon={shown ? "eye.slash" : "eye"}
                    onPress={() => (shown ? forget() : setShown(true))}
                  />
                </View>
              </View>
            </>
          ) : (
            <>
              <AppText
                accessibilityLiveRegion="polite"
                className="flex-1 text-sm text-foreground-muted"
              >
                {!live
                  ? null
                  : screen.controlEnded
                    ? "You no longer have control. It ended while you were disconnected."
                    : "Double-tap or pinch to zoom."}
              </AppText>
              {owner ? (
                <PillButton
                  label="Take Control"
                  disabled={!live}
                  onPress={() => setControl(true)}
                />
              ) : null}
            </>
          )}
        </View>
      </KeyboardAvoidingView>
    </View>
  );
}

function statusLabel({ phase, control }: ComputerScreenState) {
  if (phase === "starting") return "Starting…";
  if (phase === "connecting") return "Connecting…";
  if (phase === "reconnecting") return "Reconnecting…";
  if (phase === "problem") return "Not connected";
  return control ? "You have control" : "Watching live";
}

function useForeground() {
  const [foreground, setForeground] = useState(AppState.currentState !== "background");
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) =>
      setForeground(state !== "background"),
    );
    return () => subscription.remove();
  }, []);
  return foreground;
}

function RoundButton(props: {
  readonly label: string;
  readonly icon: AppSymbolName;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityLabel={props.label}
      accessibilityRole="button"
      className="h-11 w-11 items-center justify-center rounded-full active:bg-subtle disabled:opacity-40"
      disabled={props.disabled}
      onPress={props.onPress}
    >
      <SymbolView name={props.icon} size={18} tintColorClassName="accent-icon" type="monochrome" />
    </Pressable>
  );
}

function PillButton(props: {
  readonly label: string;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      className="h-11 items-center justify-center rounded-full border border-secondary-border bg-secondary px-5 active:opacity-70 disabled:opacity-40"
      disabled={props.disabled}
      onPress={props.onPress}
    >
      <AppText className="text-sm font-medium text-secondary-foreground">{props.label}</AppText>
    </Pressable>
  );
}
