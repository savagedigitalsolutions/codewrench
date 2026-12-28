// @effect-diagnostics nodeBuiltinImport:off - computerd runs alone in the container image with only Node built-ins, no Effect.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { createCdpMux, createNulSplitter } from "./cdpMux.ts";
import { type ClipboardContent, hashClipboardText } from "./clipboard.ts";
import { resolveInHome } from "./files.ts";
import { CDP_UPGRADE, createComputerServer, RFB_UPGRADE } from "./server.ts";

const display = { width: 1280, height: 800 };

let dir: string;
let home: string;
let socketPath: string;
let vncPath: string;
let cleanup: Array<() => Promise<void> | void> = [];

beforeEach(async () => {
  dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "computerd-"));
  home = NodePath.join(dir, "home");
  await NodeFSP.mkdir(home);
  socketPath = NodePath.join(dir, "computerd.sock");
  vncPath = NodePath.join(dir, "vnc.sock");
});

afterEach(async () => {
  for (const step of cleanup.toReversed()) await step();
  cleanup = [];
  await NodeFSP.rm(dir, { recursive: true, force: true });
});

/** A browser stand-in: answers every request with its method, and can emit events. */
const fakeBrowser = () => {
  const toBrowser = new NodeStream.PassThrough();
  const fromBrowser = new NodeStream.PassThrough();
  const received: Array<Record<string, unknown>> = [];
  toBrowser.on(
    "data",
    createNulSplitter((text) => {
      const message = JSON.parse(text) as Record<string, unknown>;
      received.push(message);
      fromBrowser.write(
        `${JSON.stringify({ id: message.id, result: { method: message.method } })}\0`,
      );
    }),
  );
  return { toBrowser, fromBrowser, received };
};

const startServer = async (cdp = createCdpMux()) => {
  const performed: unknown[] = [];
  let clipboardState: ClipboardContent = { kind: "empty", hash: "" };
  const computer = createComputerServer({
    socketPath,
    home,
    display,
    cdp,
    clipboard: {
      read: async () => clipboardState,
      write: async (input) => {
        if (input.kind === "text") {
          const hash = hashClipboardText(input.text);
          clipboardState = { kind: "text", text: input.text, hash };
          return { hash };
        }
        const hash = "image:test";
        clipboardState = {
          kind: "image",
          mimeType: "image/png",
          imagePngBase64: input.imagePngBase64,
          hash,
        };
        return { hash };
      },
    },
    actions: {
      perform: async (action) => {
        performed.push(action);
        return { _tag: "done", cursor: { x: 1, y: 1 } };
      },
      screenshot: async () => ({ mimeType: "image/png", dataBase64: "", width: 1280, height: 800 }),
    },
    connectVnc: () => NodeNet.connect(vncPath),
    health: () => ({ ok: true, display, processes: {}, cdpClients: cdp.clientCount() }),
    log: () => {},
  });
  await computer.listen();
  cleanup.push(() => computer.close());
  return { performed, cdp };
};

const request = (
  method: string,
  path: string,
  body?: string | Buffer,
): Promise<{ status: number; body: Buffer }> =>
  new Promise((resolve, reject) => {
    const req = NodeHttp.request({ socketPath, method, path, agent: false }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () =>
        resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks) }),
      );
    });
    req.on("error", reject);
    req.end(body);
  });

const upgrade = (protocol: string): Promise<NodeNet.Socket> =>
  new Promise((resolve, reject) => {
    const req = NodeHttp.request({
      socketPath,
      path: "/",
      agent: false,
      headers: { connection: "Upgrade", upgrade: protocol },
    });
    req.on("upgrade", (_response, socket: NodeNet.Socket, head: Buffer) => {
      // Bytes that arrived with the 101 response belong to the stream.
      if (head.length > 0) socket.unshift(head);
      resolve(socket);
    });
    req.on("response", (response) => reject(new Error(`status ${response.statusCode}`)));
    req.on("error", reject);
    req.end();
  });

describe("computerd socket", () => {
  it("is a private unix socket", async () => {
    await startServer();
    const stat = await NodeFSP.stat(socketPath);
    expect(stat.isSocket()).toBe(true);
    expect(stat.mode & 0o777).toBe(0o600);
  });

  it("runs a valid action and refuses an invalid one before acting", async () => {
    const { performed } = await startServer();
    const ok = await request("POST", "/actions", JSON.stringify({ _tag: "cursor_position" }));
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body.toString())).toEqual({ _tag: "done", cursor: { x: 1, y: 1 } });

    const bad = await request("POST", "/actions", JSON.stringify({ _tag: "key", combo: "--help" }));
    expect(bad.status).toBe(400);
    expect(JSON.parse(bad.body.toString())).toMatchObject({
      _tag: "refused",
      reason: "invalid_action",
    });
    expect(performed).toHaveLength(1);
  });

  it("writes and reads files under home only", async () => {
    await startServer();
    const put = await request("PUT", "/files?path=Downloads%2Freport.txt", "hello");
    expect(put.status).toBe(200);
    expect(await NodeFSP.readFile(NodePath.join(home, "Downloads/report.txt"), "utf8")).toBe(
      "hello",
    );
    expect((await request("GET", "/files?path=Downloads%2Freport.txt")).body.toString()).toBe(
      "hello",
    );

    expect((await request("PUT", "/files?path=..%2Fescape.txt", "x")).status).toBe(400);
    expect((await request("GET", "/files?path=%2Fetc%2Fpasswd")).status).toBe(404);
  });

  it("bridges an RFB upgrade to the VNC socket both ways", async () => {
    const vnc = NodeNet.createServer((socket) => {
      socket.write("RFB 003.008\n");
      socket.on("data", (chunk) => socket.write(Buffer.concat([Buffer.from("echo:"), chunk])));
    });
    await new Promise<void>((resolve) => vnc.listen(vncPath, resolve));
    cleanup.push(() => new Promise<void>((resolve) => vnc.close(() => resolve())));
    await startServer();

    const socket = await upgrade(RFB_UPGRADE);
    cleanup.push(() => void socket.destroy());
    const received: Buffer[] = [];
    const seen = (text: string) =>
      new Promise<void>((resolve) => {
        const check = () => {
          if (Buffer.concat(received).toString().includes(text)) resolve();
        };
        socket.on("data", (chunk: Buffer) => {
          received.push(chunk);
          check();
        });
        check();
      });
    await seen("RFB 003.008");
    socket.write("RFB 003.008\n");
    await seen("echo:RFB 003.008");
  });

  it("reads and writes the clipboard over HTTP and supports knownHash 304", async () => {
    await startServer();
    const initial = await request("GET", "/clipboard");
    expect(initial.status).toBe(200);
    expect(JSON.parse(initial.body.toString())).toEqual({ kind: "empty", hash: "" });

    const written = await request(
      "POST",
      "/clipboard",
      JSON.stringify({ kind: "text", text: "from mac" }),
    );
    expect(written.status).toBe(200);
    const { hash } = JSON.parse(written.body.toString()) as { hash: string };
    expect(hash).toBe(hashClipboardText("from mac"));

    const unchanged = await request("GET", `/clipboard?knownHash=${encodeURIComponent(hash)}`);
    expect(unchanged.status).toBe(304);

    const read = await request("GET", "/clipboard");
    expect(read.status).toBe(200);
    expect(JSON.parse(read.body.toString())).toEqual({ kind: "text", text: "from mac", hash });
  });

  it("refuses an RFB upgrade when the display is down", async () => {
    await startServer();
    await expect(upgrade(RFB_UPGRADE)).rejects.toThrow("status 503");
  });

  it("shares the browser pipe between clients and routes each reply home", async () => {
    const cdp = createCdpMux();
    const browser = fakeBrowser();
    cdp.attachBrowser(browser.toBrowser, browser.fromBrowser);
    await startServer(cdp);

    const read = (socket: NodeNet.Socket) => {
      const messages: Array<Record<string, unknown>> = [];
      const waiters: Array<() => void> = [];
      socket.on(
        "data",
        createNulSplitter((text) => {
          messages.push(JSON.parse(text) as Record<string, unknown>);
          for (const wake of waiters.splice(0)) wake();
        }),
      );
      return {
        messages,
        next: async (count: number) => {
          while (messages.length < count)
            await new Promise<void>((resolve) => waiters.push(resolve));
          return messages;
        },
      };
    };

    const first = await upgrade(CDP_UPGRADE);
    const second = await upgrade(CDP_UPGRADE);
    cleanup.push(
      () => void first.destroy(),
      () => void second.destroy(),
    );
    const firstReader = read(first);
    const secondReader = read(second);

    first.write(`${JSON.stringify({ id: 1, method: "Page.navigate" })}\0`);
    second.write(`${JSON.stringify({ id: 1, method: "Runtime.evaluate" })}\0`);
    expect((await firstReader.next(1))[0]).toEqual({ id: 1, result: { method: "Page.navigate" } });
    expect((await secondReader.next(1))[0]).toEqual({
      id: 1,
      result: { method: "Runtime.evaluate" },
    });
    // The browser saw distinct ids, so the replies could not cross.
    expect(new Set(browser.received.map((message) => message.id)).size).toBe(2);

    browser.fromBrowser.write(`${JSON.stringify({ method: "Page.loadEventFired", params: {} })}\0`);
    expect((await firstReader.next(2))[1]).toMatchObject({ method: "Page.loadEventFired" });
    expect((await secondReader.next(2))[1]).toMatchObject({ method: "Page.loadEventFired" });
  });
});

describe("cdp mux", () => {
  it("fails waiting requests when the browser exits", async () => {
    const cdp = createCdpMux();
    const toBrowser = new NodeStream.PassThrough();
    const fromBrowser = new NodeStream.PassThrough();
    cdp.attachBrowser(toBrowser, fromBrowser);
    const [client, peer] = duplexPair();
    cdp.addClient(client);
    const replies: string[] = [];
    peer.on(
      "data",
      createNulSplitter((text) => replies.push(text)),
    );
    peer.write(`${JSON.stringify({ id: 4, method: "Page.reload" })}\0`);
    await new Promise((resolve) => setImmediate(resolve));
    fromBrowser.destroy();
    await new Promise((resolve) => setImmediate(resolve));
    expect(replies.map((text) => JSON.parse(text))).toEqual([
      { id: 4, error: { code: -32000, message: "The browser exited." } },
    ]);
  });
});

const duplexPair = (): [NodeStream.Duplex, NodeStream.Duplex] => {
  const [left, right] = NodeStream.duplexPair();
  return [left, right];
};

describe("resolveInHome", () => {
  it("refuses a symlink that leads out of home", async () => {
    const outside = NodePath.join(dir, "outside");
    await NodeFSP.mkdir(outside);
    await NodeFSP.symlink(outside, NodePath.join(home, "link"));
    expect(await resolveInHome(home, "link/secret.txt", "write")).toBeUndefined();
    expect(await resolveInHome(home, "link/new/deeper.txt", "write")).toBeUndefined();
    await expect(NodeFSP.stat(NodePath.join(outside, "new"))).rejects.toThrow();
  });
});
