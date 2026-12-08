import { describe, expect, it } from "vite-plus/test";

import {
  claudeSignInCommand,
  effectiveClaudeConfigDir,
  findSharedClaudeConfigDir,
  normalizeClaudeConfigDirPath,
  suggestClaudeConfigDir,
} from "./claudeConfigDir.logic";

describe("claude config directory", () => {
  it("treats an empty setting as the default directory", () => {
    expect(effectiveClaudeConfigDir("", "win32")).toBe(
      normalizeClaudeConfigDirPath("~/.claude", "win32"),
    );
    expect(effectiveClaudeConfigDir("   ", "darwin")).toBe("~/.claude");
  });

  it("ignores separators and case differences on Windows", () => {
    expect(normalizeClaudeConfigDirPath("C:\\Users\\Owner\\.claude-second\\", "win32")).toBe(
      normalizeClaudeConfigDirPath("c:/users/owner/.claude-second", "win32"),
    );
  });

  it("keeps case differences on other platforms", () => {
    expect(normalizeClaudeConfigDirPath("/Users/owner/.claude-A", "darwin")).not.toBe(
      normalizeClaudeConfigDirPath("/Users/owner/.claude-a", "darwin"),
    );
  });
});

describe("findSharedClaudeConfigDir", () => {
  const instances = [
    {
      instanceId: "claude",
      displayName: "Claude",
      enabled: true,
      homePath: "C:\\Users\\Owner\\.claude",
    },
    {
      instanceId: "claude-2",
      displayName: "Claude 2",
      enabled: true,
      homePath: "C:\\Users\\Owner\\.claude",
    },
    {
      instanceId: "claude-3",
      displayName: "Claude 3",
      enabled: false,
      homePath: "C:\\Users\\Owner\\.claude",
    },
    {
      instanceId: "claude-4",
      displayName: "Claude 4",
      enabled: true,
      homePath: "C:\\Users\\Owner\\.claude-second",
    },
  ];

  it("names the other enabled instance on the same login", () => {
    expect(
      findSharedClaudeConfigDir({
        instanceId: "claude-2",
        homePath: "C:/Users/developer/.claude/",
        instances,
        platformOs: "win32",
      }),
    ).toBe("Claude");
  });

  it("is quiet for a separate directory, a disabled twin, or an unknown path", () => {
    expect(
      findSharedClaudeConfigDir({
        instanceId: "claude-4",
        homePath: "C:\\Users\\Owner\\.claude-second",
        instances,
        platformOs: "win32",
      }),
    ).toBeNull();
    expect(
      findSharedClaudeConfigDir({
        instanceId: "claude-3",
        homePath: "C:\\Users\\Owner\\.claude",
        instances: instances.filter((instance) => instance.instanceId !== "claude"),
        platformOs: "win32",
      }),
    ).toBe("Claude 2");
    expect(
      findSharedClaudeConfigDir({
        instanceId: "claude-2",
        homePath: null,
        instances,
        platformOs: "win32",
      }),
    ).toBeNull();
  });
});

describe("suggestClaudeConfigDir", () => {
  it("takes the next free numbered directory", () => {
    expect(suggestClaudeConfigDir({ existingDirs: [], platformOs: "win32" })).toBe("~/.claude-2");
    expect(suggestClaudeConfigDir({ existingDirs: ["", "~/.claude-2"], platformOs: "win32" })).toBe(
      "~/.claude-3",
    );
  });
});

describe("claude sign-in commands", () => {
  it("uses PowerShell syntax on Windows and expands the home shortcut", () => {
    expect(claudeSignInCommand({ configDir: "~/.claude-2", platformOs: "win32" })).toBe(
      '$env:CLAUDE_CONFIG_DIR="$HOME\\.claude-2"; claude auth login',
    );
  });

  it("uses a shell assignment elsewhere", () => {
    expect(claudeSignInCommand({ configDir: "~/.claude-2", platformOs: "darwin" })).toBe(
      "CLAUDE_CONFIG_DIR=~/.claude-2 claude auth login",
    );
  });

  it("falls back to the default directory when the setting is empty", () => {
    expect(claudeSignInCommand({ configDir: "  ", platformOs: "linux" })).toBe(
      "CLAUDE_CONFIG_DIR=~/.claude claude auth login",
    );
  });

  it("quotes a configured binary path so a CLI outside PATH still runs", () => {
    expect(
      claudeSignInCommand({
        configDir: "~/.claude-2",
        platformOs: "win32",
        binaryPath: "C:\\Users\\developer\\.local\\bin\\claude.exe",
      }),
    ).toBe(
      '$env:CLAUDE_CONFIG_DIR="$HOME\\.claude-2"; & "C:\\Users\\developer\\.local\\bin\\claude.exe" auth login',
    );
    expect(
      claudeSignInCommand({
        configDir: "~/.claude-2",
        platformOs: "darwin",
        binaryPath: "/opt/homebrew/bin/claude",
      }),
    ).toBe('CLAUDE_CONFIG_DIR=~/.claude-2 "/opt/homebrew/bin/claude" auth login');
  });
});
