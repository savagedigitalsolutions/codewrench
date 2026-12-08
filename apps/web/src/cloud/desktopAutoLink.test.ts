// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as Option from "effect/Option";
import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts";
import { cloudLinkTarget } from "./cloudLinkTarget";
import {
  hasDesktopLinkDecision,
  rememberDesktopLinkDecision,
  shouldAutoLinkDesktop,
} from "./desktopAutoLink";

const state = {
  linked: false,
  cloudUserId: null,
  relayUrl: null,
  relayIssuer: null,
  publishAgentActivity: false,
  managedTunnelActive: false,
};
afterEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
});
describe("desktop automatic link decisions", () => {
  it("links the first restored session once state is known", () => {
    expect(shouldAutoLinkDesktop({ userId: "alice", state: null, hasDecision: false })).toBe(false);
    expect(shouldAutoLinkDesktop({ userId: "alice", state, hasDecision: false })).toBe(true);
    expect(shouldAutoLinkDesktop({ userId: null, state, hasDecision: false })).toBe(false);
  });
  it("does not replace another account or change an existing link", () => {
    expect(
      shouldAutoLinkDesktop({
        userId: "alice",
        state: { ...state, cloudUserId: "bob" },
        hasDecision: false,
      }),
    ).toBe(false);
    expect(
      shouldAutoLinkDesktop({
        userId: "alice",
        state: { ...state, linked: true, cloudUserId: "alice" },
        hasDecision: false,
      }),
    ).toBe(false);
  });
  it("persists explicit decisions across sign-in, isolated by account and backend", () => {
    rememberDesktopLinkDecision("alice", "local-one");
    expect(hasDesktopLinkDecision("alice", "local-one")).toBe(true);
    expect(hasDesktopLinkDecision("bob", "local-one")).toBe(false);
    expect(hasDesktopLinkDecision("alice", "local-two")).toBe(false);
    expect(
      shouldAutoLinkDesktop({
        userId: "alice",
        state,
        hasDecision: hasDesktopLinkDecision("alice", "local-one"),
      }),
    ).toBe(false);
  });
});
describe("cloud link targets", () => {
  const base = { environmentId: EnvironmentId.make("env-one"), label: "Desktop" };
  const urls = { httpBaseUrl: "http://127.0.0.1:9000", wsBaseUrl: "ws://127.0.0.1:9000" };
  it("resolves primary and desktop local backends but excludes remote targets", () => {
    expect(
      cloudLinkTarget({
        target: new PrimaryConnectionTarget({ ...base, ...urls }),
        profile: Option.none(),
        enabled: true,
      }),
    ).toEqual({ ...base, ...urls });
    const local = new BearerConnectionTarget({ ...base, connectionId: "local:wsl:Ubuntu" });
    const profile = new BearerConnectionProfile({
      ...base,
      ...urls,
      connectionId: local.connectionId,
    });
    expect(
      cloudLinkTarget({ target: local, profile: Option.some(profile), enabled: true }),
    ).toEqual({ ...base, ...urls, connectionId: local.connectionId });
    expect(
      cloudLinkTarget({
        target: new BearerConnectionTarget({ ...base, connectionId: "remote" }),
        profile: Option.some(profile),
        enabled: true,
      }),
    ).toBeNull();
    expect(
      cloudLinkTarget({
        target: new RelayConnectionTarget(base),
        profile: Option.none(),
        enabled: true,
      }),
    ).toBeNull();
  });
});
