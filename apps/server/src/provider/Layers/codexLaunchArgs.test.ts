import * as NodeAssert from "node:assert/strict";

import { describe, it } from "vite-plus/test";

import {
  codexAppServerArgs,
  codexCallLaunchArgs,
  codexExecLaunchArgs,
  resolveCodexLaunchArgs,
} from "./codexLaunchArgs.ts";

describe("resolveCodexLaunchArgs", () => {
  it("uses T3CODE_CODEX_LAUNCH_ARGS before configured settings", () => {
    NodeAssert.equal(
      resolveCodexLaunchArgs(" --strict-config ", { T3CODE_CODEX_LAUNCH_ARGS: "--enable foo" }),
      "--enable foo",
    );
  });

  it("uses configured settings when T3CODE_CODEX_LAUNCH_ARGS is empty", () => {
    NodeAssert.equal(
      resolveCodexLaunchArgs(" --strict-config ", { T3CODE_CODEX_LAUNCH_ARGS: "   " }),
      "--strict-config",
    );
  });

  it("ignores whitespace-only environment values", () => {
    NodeAssert.equal(resolveCodexLaunchArgs("", { T3CODE_CODEX_LAUNCH_ARGS: "   " }), "");
  });
});

describe("codexAppServerArgs", () => {
  it("returns the app-server command for empty launch args", () => {
    NodeAssert.deepStrictEqual(codexAppServerArgs(""), ["app-server"]);
  });

  it("appends parsed launch args after app-server", () => {
    NodeAssert.deepStrictEqual(codexAppServerArgs("--strict-config --enable foo"), [
      "app-server",
      "--strict-config",
      "--enable",
      "foo",
    ]);
  });

  it("hoists --dangerously-bypass-hook-trust before app-server only when explicitly configured", () => {
    NodeAssert.deepStrictEqual(
      codexAppServerArgs("--strict-config --dangerously-bypass-hook-trust --enable foo"),
      ["--dangerously-bypass-hook-trust", "app-server", "--strict-config", "--enable", "foo"],
    );
  });
});

describe("codexExecLaunchArgs", () => {
  it("keeps shared codex flags and omits app-server-only flags", () => {
    NodeAssert.deepStrictEqual(
      codexExecLaunchArgs('--strict-config --enable foo --listen off --config model="gpt 5"'),
      ["--strict-config", "--enable", "foo", "--config", "model=gpt 5"],
    );
  });

  it("does not pair value-taking flags with adjacent flags", () => {
    NodeAssert.deepStrictEqual(codexExecLaunchArgs("--config --strict-config --enable --disable"), [
      "--strict-config",
    ]);
  });

  it("forwards --dangerously-bypass-hook-trust for codex exec when explicitly configured", () => {
    NodeAssert.deepStrictEqual(
      codexExecLaunchArgs("--dangerously-bypass-hook-trust --strict-config --listen off"),
      ["--dangerously-bypass-hook-trust", "--strict-config"],
    );
  });
});

describe("codexCallLaunchArgs", () => {
  it("keeps only where Codex sends its questions", () => {
    NodeAssert.deepEqual(
      codexCallLaunchArgs(
        "--enable apps -c model_provider=proxy --config=openai_base_url=https://proxy.example -c mcp_servers.mail.command=mail --config model_providers.proxy.name=proxy -c model_provider_extra=1",
      ),
      [
        "-c",
        "model_provider=proxy",
        "--config=openai_base_url=https://proxy.example",
        "--config",
        "model_providers.proxy.name=proxy",
      ],
    );
    NodeAssert.deepEqual(codexCallLaunchArgs(undefined), []);
  });
});
