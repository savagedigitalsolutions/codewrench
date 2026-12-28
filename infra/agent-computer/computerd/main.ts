// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off - computerd runs alone in the container image with only Node built-ins, no Effect.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";

import { createActions, type Runner } from "./actions.ts";
import { createCdpMux } from "./cdpMux.ts";
import { createClipboard, createSpawnClipboardWriter } from "./clipboard.ts";
import { createComputerServer } from "./server.ts";
import { supervise } from "./supervisor.ts";

/**
 * The container's entrypoint (run under podman --init). Starts the X display, the window manager
 * and Chromium, keeps them running, and serves the one socket the CodeWrench server talks to.
 */

const env = process.env;
const DISPLAY = ":1";
const display = {
  width: Number(env.COMPUTER_WIDTH ?? 1280),
  height: Number(env.COMPUTER_HEIGHT ?? 800),
};
const home = env.HOME ?? "/home/agent";
const socketPath = env.COMPUTERD_SOCKET ?? "/run/computer/computerd.sock";
const privateDir = "/tmp/computerd";
const vncSocket = `${privateDir}/vnc.sock`;

const log = (message: string) =>
  process.stderr.write(`${new Date().toISOString()} computerd ${message}\n`);

// Everything computerd creates (sockets included) is private to the container user.
process.umask(0o077);
await NodeFSP.mkdir(privateDir, { recursive: true, mode: 0o700 });

const childEnv = { ...env, DISPLAY, HOME: home };
const deps = {
  spawn: NodeChildProcess.spawn,
  env: childEnv,
  log,
  schedule: (run: () => void, ms: number) => void setTimeout(run, ms),
  now: () => Date.now(),
};

const xvnc = supervise(
  {
    name: "Xvnc",
    command: "Xvnc",
    args: [
      DISPLAY,
      "-geometry",
      `${display.width}x${display.height}`,
      "-depth",
      "24",
      // A unix socket instead of a TCP port (-rfbport -1; a unix path alone still opens 5901),
      // and X11 TCP off too. Nothing listens on the network.
      "-rfbunixpath",
      vncSocket,
      "-rfbunixmode",
      "0600",
      "-rfbport",
      "-1",
      "-nolisten",
      "tcp",
      // Only computerd can reach the socket; the CodeWrench server checks who is watching.
      "-SecurityTypes",
      "None",
      "-AlwaysShared",
      "-AcceptSetDesktopSize=0",
      "-desktop",
      "Agent computer",
    ],
  },
  deps,
);

const waitForDisplay = async () => {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (NodeFS.existsSync("/tmp/.X11-unix/X1")) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("The X display did not start within 10 seconds.");
};
await waitForDisplay();

const openbox = supervise({ name: "openbox", command: "openbox", args: [] }, deps);

const cdp = createCdpMux();
const chromium = supervise(
  {
    name: "chromium",
    command: "chromium",
    args: [
      "--remote-debugging-pipe",
      `--user-data-dir=${home}/.config/chromium`,
      // The container is the sandbox: rootless, no capabilities, its own user namespace.
      // Chromium's own sandbox needs namespace or setuid powers the container drops.
      "--no-sandbox",
      "--test-type",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-dev-shm-usage",
      "--password-store=basic",
      "--window-position=0,0",
      `--window-size=${display.width},${display.height}`,
      "--start-maximized",
    ],
    // The profile outlives the container, and the last run may have been cut off holding its lock.
    beforeStart: () => {
      for (const name of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
        NodeFS.rmSync(`${home}/.config/chromium/${name}`, { force: true });
      }
    },
    stdio: ["ignore", "inherit", "inherit", "pipe", "pipe"],
    onSpawn: (child) => {
      const input = child.stdio[3] as NodeStream.Writable | null;
      const output = child.stdio[4] as NodeStream.Readable | null;
      if (input !== null && output !== null) cdp.attachBrowser(input, output);
    },
  },
  deps,
);

const runner: Runner = {
  run: (command, args, timeoutMs) =>
    new Promise((resolve, reject) => {
      NodeChildProcess.execFile(
        command,
        [...args],
        { env: childEnv, encoding: "buffer", timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 },
        (error, stdout) => (error === null ? resolve(stdout) : reject(error)),
      );
    }),
};

const actions = createActions({
  runner,
  display,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  settleMs: Number(env.COMPUTERD_SETTLE_MS ?? 500),
});

const clipboard = createClipboard({
  runner,
  writer: createSpawnClipboardWriter(childEnv),
});

const supervised = { xvnc, openbox, chromium };
const server = createComputerServer({
  socketPath,
  home,
  display,
  actions,
  clipboard,
  cdp,
  connectVnc: () => NodeNet.connect(vncSocket),
  health: () => {
    const processes = Object.fromEntries(
      Object.entries(supervised).map(([name, entry]) => [name, entry.state()]),
    );
    return {
      ok: Object.values(processes).every((state) => state === "running"),
      display,
      processes,
      cdpClients: cdp.clientCount(),
    };
  },
  log,
});
await server.listen();
log(`listening on ${socketPath}`);

const shutdown = () => {
  log("stopping");
  // Chromium writes its cookies out on a clean exit, so it gets time to finish before the rest.
  void chromium
    .stop(8_000)
    .then(() => {
      xvnc.stop();
      openbox.stop();
      return server.close();
    })
    .then(() => process.exit(0));
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
