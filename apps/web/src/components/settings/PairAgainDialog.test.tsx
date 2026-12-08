import { act, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const { passThrough } = vi.hoisted(() => ({
  passThrough: ({ children }: { children?: ReactNode }) => children ?? null,
}));
vi.mock("../ui/dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <>{children}</> : null,
  DialogPopup: passThrough,
  DialogHeader: passThrough,
  DialogTitle: passThrough,
  DialogDescription: passThrough,
  DialogPanel: passThrough,
  DialogFooter: passThrough,
  DialogClose: passThrough,
}));
vi.mock("../ui/button", () => ({
  Button: ({
    children,
    onClick,
    disabled,
  }: {
    children: ReactNode;
    onClick?: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" onClick={onClick} disabled={disabled}>
      {children}
    </button>
  ),
}));
vi.mock("../ui/input", () => ({
  Input: (props: { value: string; onChange: (event: { target: { value: string } }) => void }) => (
    <input value={props.value} onChange={props.onChange} />
  ),
}));

import { PairAgainDialog } from "./PairAgainDialog";

const onPair = vi.fn<(code: string) => Promise<string | null>>();
const onOpenChange = vi.fn<(open: boolean) => void>();
let renderer: ReactTestRenderer;

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await act(() => {
    renderer = create(
      <PairAgainDialog
        open
        label="Studio server"
        host="https://remote.example.test/"
        onOpenChange={onOpenChange}
        onPair={onPair}
      />,
    );
  });
});
afterEach(async () => {
  await act(() => renderer.unmount());
  vi.unstubAllGlobals();
});

const text = () => JSON.stringify(renderer.toJSON());
const type = async (value: string) => {
  await act(async () => {
    renderer.root.findByType("input").props.onChange({ target: { value } });
  });
};
const pressPair = async () => {
  await act(async () => {
    await renderer.root
      .findAllByType("button")
      .find((button) => JSON.stringify(button.props.children).includes("Pair Again"))!
      .props.onClick();
  });
};

it("names the machine and says what stays", () => {
  expect(text()).toContain("Studio server");
  expect(text()).toContain("https://remote.example.test/");
  expect(text()).toContain("Cloudflare Access token");
});

it("asks for a code before trying", async () => {
  await pressPair();
  expect(onPair).not.toHaveBeenCalled();
  expect(text()).toContain("Enter a pairing code.");
});

it("shows the machine's refusal and stays open", async () => {
  onPair.mockResolvedValue("This pairing code has expired. Create a new one on the server.");
  await type("OLD-CODE");
  await pressPair();
  expect(onPair).toHaveBeenCalledWith("OLD-CODE");
  expect(text()).toContain("has expired");
  expect(onOpenChange).not.toHaveBeenCalledWith(false);
});

it("closes once paired", async () => {
  onPair.mockResolvedValue(null);
  await type("NEW-CODE");
  await pressPair();
  expect(onPair).toHaveBeenCalledWith("NEW-CODE");
  expect(onOpenChange).toHaveBeenCalledWith(false);
});
