import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveFileHostRoute } from "./fileHostRoute";

const server = EnvironmentId.make("env-server");
const mac = EnvironmentId.make("env-mac");
const macPath = "/Users/developer/knowledge-base/.secrets/credentials.env";

describe("resolveFileHostRoute", () => {
  it("reads a /Users path from the connected Mac when the thread is on a Linux server", () => {
    expect(
      resolveFileHostRoute({
        filePath: macPath,
        threadEnvironmentId: server,
        threadOs: "linux",
        environments: [
          { environmentId: server, label: "build-host", os: "linux", connected: true },
          { environmentId: mac, label: "Acme-Desktop", os: "darwin", connected: true },
        ],
        discovered: [],
      }),
    ).toEqual({ _tag: "Routed", environmentId: mac, label: "Acme-Desktop", cwd: "/" });
  });

  it("names the Mac CodeWrench Connect found but this client has not added", () => {
    const route = resolveFileHostRoute({
      filePath: macPath,
      threadEnvironmentId: server,
      threadOs: "linux",
      environments: [{ environmentId: server, label: "build-host", os: "linux", connected: true }],
      discovered: [{ label: "Acme-Desktop", os: "darwin", online: true }],
    });
    expect(route).toEqual({
      _tag: "Unreachable",
      message:
        "This file is on your Mac. Open CodeWrench on the Mac (or add Acme-Desktop in Settings → Connections) to view it.",
    });
  });

  it("says the saved Mac is not connected", () => {
    const route = resolveFileHostRoute({
      filePath: macPath,
      threadEnvironmentId: server,
      threadOs: "linux",
      environments: [{ environmentId: mac, label: "Acme-Desktop", os: "darwin", connected: false }],
      discovered: [],
    });
    expect(route._tag === "Unreachable" && route.message).toContain(
      "on your Mac (Acme-Desktop), which is not connected right now",
    );
  });

  it("keeps host paths and Mac threads on the thread's environment", () => {
    const environments = [
      { environmentId: mac, label: "Acme-Desktop", os: "darwin" as const, connected: true },
    ];
    expect(
      resolveFileHostRoute({
        filePath: "/home/developer/notes.md",
        threadEnvironmentId: server,
        threadOs: "linux",
        environments,
        discovered: [],
      }),
    ).toEqual({ _tag: "Thread" });
    expect(
      resolveFileHostRoute({
        filePath: macPath,
        threadEnvironmentId: mac,
        threadOs: "darwin",
        environments,
        discovered: [],
      }),
    ).toEqual({ _tag: "Thread" });
  });

  it("routes a drive-letter path to a connected Windows PC", () => {
    const pc = EnvironmentId.make("env-pc");
    expect(
      resolveFileHostRoute({
        filePath: "D:\\Projects\\notes.md",
        threadEnvironmentId: server,
        threadOs: "linux",
        environments: [{ environmentId: pc, label: "Studio-PC", os: "windows", connected: true }],
        discovered: [],
      }),
    ).toEqual({ _tag: "Routed", environmentId: pc, label: "Studio-PC", cwd: "D:\\" });
  });
});
