import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { HomeHeader } from "./HomeHeader";

const navigation = vi.hoisted(() => ({ setOptions: vi.fn() }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => navigation }));
vi.mock("../../lib/useUniwindTheme", () => ({
  useUniwindTheme: () => ({ "--color-icon": "black" }),
}));
describe("iOS Home header", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    navigation.setOptions.mockReset();
  });
  it("keeps the dock clear when setup gives way to the phone workspace", async () => {
    // Native stack merges options on the same route. Hiding the navigation
    // bar skips UIKit toolbar updates, leaving any installed items visible.
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let bottomItems: readonly unknown[] = [];
    navigation.setOptions.mockImplementation((options) => {
      if (options.headerShown !== false)
        bottomItems = options.unstable_headerToolbarItems?.() ?? [];
    });
    let screen!: ReactTestRenderer;
    await act(async () => {
      screen = create(<HomeHeader onOpenSettings={vi.fn()} onOpenEnvironments={vi.fn()} />);
    });
    expect(navigation.setOptions).toHaveBeenCalledWith(
      expect.objectContaining({ unstable_headerRightItems: expect.any(Function) }),
    );
    await act(async () => {
      screen.update(<NativeStackScreenOptions options={{ headerShown: false }} />);
    });
    await act(async () => screen.unmount());
    expect(bottomItems).toHaveLength(0);
  });
});
