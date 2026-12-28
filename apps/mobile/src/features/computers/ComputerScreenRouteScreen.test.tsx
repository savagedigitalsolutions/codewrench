import { createElement, useImperativeHandle, type ReactNode, type Ref } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  type: vi.fn(),
  connect: vi.fn(),
  onStatus: (_status: "connected" | "disconnected", _code?: number) => {},
  serverConfigs: new Map<string, unknown>(),
  onClicked: () => {},
  command: vi.fn(async ({ input }: { input: { _tag: string } }) => ({
    _tag: "Success",
    value:
      input._tag === "list"
        ? {
            enabled: true,
            setupNeeded: null,
            computers: [{ agentId: "shared-browser", state: "running" }],
          }
        : null,
  })),
}));

vi.mock("react-native", () => {
  const draw =
    (name: string) => (props: Record<string, unknown> & { readonly children?: ReactNode }) =>
      createElement(name, props, props.children);
  return {
    ActivityIndicator: draw("spinner"),
    AppState: { currentState: "active", addEventListener: () => ({ remove: () => {} }) },
    Platform: { OS: "ios" },
    Pressable: draw("button"),
    View: draw("div"),
  };
});
vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => true,
  useNavigation: () => ({ goBack: () => {} }),
}));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardAvoidingView: (props: { readonly children?: ReactNode }) => props.children,
  useKeyboardState: () => false,
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 47, bottom: 34, left: 0, right: 0 }),
}));
vi.mock("../../components/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/AppText", () => ({
  AppText: (props: { readonly children?: ReactNode }) =>
    createElement("span", props, props.children),
  AppTextInput: (props: Record<string, unknown>) => createElement("input", props),
}));
vi.mock("../../state/computers", () => ({
  computersEnvironment: { command: "command" },
  computerLiveViewUrl: "url",
}));
vi.mock("../../state/entities", () => ({ useServerConfigs: () => mocks.serverConfigs }));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "this-phone" }));
vi.mock("../../state/session", () => ({ useIsEnvironmentOwner: () => true }));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (atom: string) => (atom === "command" ? mocks.command : liveViewUrl),
}));
vi.mock("../voice/mobileDirectorCallContext", () => ({
  useMobileDirectorCall: () => ({ active: false, minimized: false }),
}));
vi.mock("./ComputerScreenWebView", () => ({
  ComputerScreenWebView: (props: {
    readonly ref: Ref<unknown>;
    readonly onStatus: typeof mocks.onStatus;
    readonly onClicked: () => void;
  }) => {
    mocks.onStatus = props.onStatus;
    mocks.onClicked = props.onClicked;
    useImperativeHandle(props.ref, () => ({
      connect: mocks.connect,
      disconnect: () => {},
      zoom: () => {},
      type: mocks.type,
    }));
    return null;
  },
}));

const liveViewUrl = async () => ({ _tag: "Success", value: "wss://server.example/screen" });

import { ComputerScreenRouteScreen } from "./ComputerScreenRouteScreen";

let renderer: ReactTestRenderer | null = null;
afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = null;
  mocks.type.mockClear();
  mocks.connect.mockClear();
  mocks.serverConfigs = new Map();
  vi.unstubAllGlobals();
});

const field = () => renderer!.root.findByType("input" as never).props;
const text = () =>
  renderer!.root
    .findAllByType("span" as never)
    .map((each) => each.children.join(""))
    .join("\n");

async function connected(control: boolean) {
  await act(() =>
    vi.waitFor(() =>
      expect(mocks.connect).toHaveBeenLastCalledWith(expect.objectContaining({ control })),
    ),
  );
  await act(async () => mocks.onStatus("connected"));
}

/** Opens the shared browser and takes control, so there is a field to type in. */
async function takeControl() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const params = { environmentId: "env-1", computerId: "shared-browser" };
  await act(async () => {
    renderer = create(<ComputerScreenRouteScreen route={{ params } as never} />);
  });
  await connected(false);
  const button = renderer!.root
    .findAllByType("button" as never)
    .find((each) =>
      each.findAllByType("span" as never).some((s) => s.children[0] === "Take Control"),
    );
  await act(async () => button!.props.onPress());
  await connected(true);
}

describe("the shared browser on the phone", () => {
  it("never shows what is typed, which may be a password", async () => {
    await takeControl();
    expect(field()).toMatchObject({ secureTextEntry: true, autoComplete: "off" });
    for (const typed of ["h", "hu", "hunter2"]) await act(async () => field().onChangeText(typed));
    expect(mocks.type.mock.calls.map(([change]) => change.text).join("")).toBe("hunter2");

    // Only the hidden field itself holds it: no text, label or hint on the screen repeats it.
    expect(field()).toMatchObject({ secureTextEntry: true, value: "hunter2" });
    expect(text()).not.toContain("hunter2");
    const holding = renderer!.root.findAll(
      (node) =>
        typeof node.type === "string" &&
        Object.values(node.props).some(
          (value) => typeof value === "string" && /hunter/.test(value),
        ),
    );
    expect(holding.map((node) => node.type)).toEqual(["input"]);

    await act(async () => field().onSubmitEditing());
    expect(field().value).toBe("");
  });

  it("erases nothing on the page when the hidden field empties itself", async () => {
    await takeControl();
    await act(async () => field().onChangeText("hunter2"));
    await act(async () => field().onBlur());
    expect(field().value).toBe("");
    mocks.type.mockClear();
    // iOS starts a hidden field again from nothing.
    await act(async () => field().onChangeText("x"));
    expect(mocks.type.mock.calls).toEqual([[{ erase: 0, text: "x" }]]);
  });

  const eye = (label: string) =>
    renderer!.root
      .findAllByType("button" as never)
      .find((each) => each.props.accessibilityLabel === label)!;
  const show = () => act(async () => eye("Show What You Type").props.onPress());

  it("shows what is typed when asked, so any keyboard or dictation works", async () => {
    await takeControl();
    expect(field().secureTextEntry).toBe(true);
    expect(eye("Show What You Type").props).toMatchObject({
      accessibilityRole: "button",
      className: expect.stringContaining("h-11 w-11"),
    });
    await show();
    expect(field().secureTextEntry).toBe(false);
    expect(eye("Show What You Type")).toBeUndefined();
    await act(async () => field().onChangeText("こんにちは"));
    expect(field()).toMatchObject({ secureTextEntry: false, value: "こんにちは" });
    expect(mocks.type.mock.calls).toEqual([[{ erase: 0, text: "こんにちは" }]]);
  });

  it.each([
    ["the field is left", () => field().onBlur()],
    ["it is sent", () => field().onSubmitEditing()],
    ["another place on the page is tapped", () => mocks.onClicked()],
    ["it is hidden again", () => eye("Hide What You Type").props.onPress()],
  ])("hides what is typed once %s, and erases nothing on the page", async (_when, end) => {
    await takeControl();
    await show();
    await act(async () => field().onChangeText("hello"));
    mocks.type.mockClear();
    await act(async () => end());
    expect(field()).toMatchObject({ secureTextEntry: true, value: "" });
    expect(eye("Show What You Type")).toBeDefined();
    await act(async () => field().onChangeText("x"));
    expect(mocks.type.mock.calls.every(([change]) => change.erase === 0)).toBe(true);
    expect(mocks.type).toHaveBeenLastCalledWith({ erase: 0, text: "x" });
  });

  it("is hidden again after control was given back", async () => {
    await takeControl();
    await show();
    const press = (label: string) =>
      act(async () =>
        renderer!.root
          .findAllByType("button" as never)
          .find((each) => each.findAllByType("span" as never).some((s) => s.children[0] === label))!
          .props.onPress(),
      );
    await press("Give Back");
    await connected(false);
    await press("Take Control");
    await connected(true);
    expect(field().secureTextEntry).toBe(true);
  });

  it("says why it only watches after control ended during a dropout", async () => {
    const capabilities = { computerControlReturn: true };
    mocks.serverConfigs = new Map([["env-1", { environment: { capabilities } }]]);
    await takeControl();
    await act(async () => mocks.onStatus("disconnected"));
    expect(text()).toContain("Reconnecting…");
    // The server is still away, so it is not known to be an older one.
    mocks.serverConfigs = new Map();
    await act(() =>
      vi.waitFor(() =>
        expect(mocks.connect).toHaveBeenLastCalledWith({
          url: "wss://server.example/screen?view=this-phone&back=1",
          control: true,
        }),
      ),
    );
    await act(async () => mocks.onStatus("disconnected", 4409));
    await connected(false);
    expect(text()).toContain("Watching live");
    expect(text()).toContain("You no longer have control. It ended while you were disconnected.");
    expect(text()).toContain("Take Control");
  });

  it("has one title", async () => {
    await takeControl();
    expect(text().match(/Shared Browser/g)).toHaveLength(1);
  });
});
