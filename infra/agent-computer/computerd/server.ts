// @effect-diagnostics nodeBuiltinImport:off - computerd runs alone in the container image with only Node built-ins, no Effect.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";
import * as NodeStreamPromises from "node:stream/promises";

import type { Actions } from "./actions.ts";
import type { CdpMux } from "./cdpMux.ts";
import { type Clipboard, parseClipboardWriteInput } from "./clipboard.ts";
import { resolveInHome } from "./files.ts";
import { type ActionResult, type DisplaySize, parseAction } from "./protocol.ts";

/**
 * computerd's one socket. Plain HTTP over a unix socket in the container's /run/computer, which
 * is the host's ~/.codewrench/computers/<id>/run (mode 0700). There is no TCP listener.
 *
 *   GET  /health                  processes and display size
 *   GET  /screenshot              the whole screen as a Screenshot
 *   POST /actions                 one ComputerAction, answered with an ActionResult
 *   GET  /files?path=<rel>        a file under home
 *   PUT  /files?path=<rel>        writes a file under home
 *   Upgrade: computerd-rfb        raw RFB to Xvnc (the server bridges it to noVNC)
 *   Upgrade: computerd-cdp        NUL-framed Chrome DevTools Protocol, shared through CdpMux
 */

export const RFB_UPGRADE = "computerd-rfb";
export const CDP_UPGRADE = "computerd-cdp";

const MAX_ACTION_BYTES = 64 * 1024;
const MAX_FILE_BYTES = 100 * 1024 * 1024;
const MAX_CLIPBOARD_BODY_BYTES = 24 * 1024 * 1024;

export interface HealthReport {
  readonly ok: boolean;
  readonly display: DisplaySize;
  readonly processes: Readonly<Record<string, "running" | "starting" | "restarting">>;
  readonly cdpClients: number;
}

export interface ServerOptions {
  readonly socketPath: string;
  readonly home: string;
  readonly display: DisplaySize;
  readonly actions: Pick<Actions, "perform" | "screenshot">;
  readonly clipboard?: Clipboard;
  readonly cdp: CdpMux;
  /** Opens a connection to Xvnc's own unix socket inside the container. */
  readonly connectVnc: () => NodeNet.Socket;
  readonly health: () => HealthReport;
  readonly log: (message: string) => void;
}

const json = (response: NodeHttp.ServerResponse, status: number, body: unknown) => {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
  });
  response.end(text);
};

const readBody = async (request: NodeHttp.IncomingMessage, limit: number): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new Error("too_large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
};

const rejectUpgrade = (socket: NodeStream.Duplex, status: string) => {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
};

export const createComputerServer = (options: ServerOptions) => {
  // Actions run one at a time: two interleaved xdotool sequences would scramble input.
  let queue: Promise<unknown> = Promise.resolve();
  const serialized = <A>(task: () => Promise<A>): Promise<A> => {
    const next = queue.then(task, task);
    queue = next.catch(() => undefined);
    return next;
  };

  const handleAction = async (
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
  ) => {
    let body: unknown;
    try {
      body = JSON.parse((await readBody(request, MAX_ACTION_BYTES)).toString("utf8"));
    } catch {
      json(response, 400, {
        _tag: "refused",
        reason: "invalid_action",
        message: "The body must be one JSON action under 64 KB.",
      } satisfies ActionResult);
      return;
    }
    const parsed = parseAction(body, options.display);
    if (!parsed.ok) {
      json(response, 400, {
        _tag: "refused",
        reason: "invalid_action",
        message: parsed.message,
      } satisfies ActionResult);
      return;
    }
    try {
      json(response, 200, await serialized(() => options.actions.perform(parsed.action)));
    } catch (error) {
      options.log(`action ${parsed.action._tag} failed: ${String(error)}`);
      json(response, 503, {
        _tag: "refused",
        reason: "not_available",
        message: "The desktop did not respond to the action.",
      } satisfies ActionResult);
    }
  };

  const handleFiles = async (
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
    requested: string,
  ) => {
    if (request.method === "GET") {
      const path = await resolveInHome(options.home, requested, "read");
      const stat = path === undefined ? undefined : await NodeFSP.stat(path).catch(() => undefined);
      if (path === undefined || stat === undefined || !stat.isFile()) {
        json(response, 404, { error: "No such file under home." });
        return;
      }
      response.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": stat.size,
      });
      await NodeStreamPromises.pipeline(NodeFS.createReadStream(path), response);
      return;
    }
    if (request.method === "PUT") {
      const declared = Number(request.headers["content-length"] ?? Number.NaN);
      if (!Number.isFinite(declared) || declared > MAX_FILE_BYTES) {
        json(response, 413, { error: "Send a content-length of at most 100 MB." });
        return;
      }
      const path = await resolveInHome(options.home, requested, "write");
      if (path === undefined) {
        json(response, 400, { error: "The path must stay inside home." });
        return;
      }
      const body = await readBody(request, MAX_FILE_BYTES);
      await NodeFSP.writeFile(path, body, { mode: 0o600 });
      json(response, 200, { bytes: body.length });
      return;
    }
    json(response, 405, { error: "GET or PUT." });
  };

  const handleClipboard = async (
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
    knownHash: string | null,
  ) => {
    if (options.clipboard === undefined) {
      json(response, 501, { error: "Clipboard is not enabled." });
      return;
    }
    if (request.method === "GET") {
      const content = await options.clipboard.read();
      if (knownHash !== null && knownHash.length > 0 && content.hash === knownHash) {
        response.writeHead(304, { "content-length": 0 });
        response.end();
        return;
      }
      json(response, 200, content);
      return;
    }
    if (request.method === "POST") {
      let body: unknown;
      try {
        body = JSON.parse((await readBody(request, MAX_CLIPBOARD_BODY_BYTES)).toString("utf8"));
      } catch (error) {
        const tooLarge = error instanceof Error && error.message === "too_large";
        json(response, tooLarge ? 413 : 400, {
          error: tooLarge
            ? "Clipboard payload exceeds the maximum size."
            : "Clipboard body must be valid JSON.",
        });
        return;
      }
      const parsed = parseClipboardWriteInput(body);
      if (!parsed.ok) {
        json(response, parsed.status, { error: parsed.message });
        return;
      }
      const written = await options.clipboard.write(parsed.input);
      json(response, 200, written);
      return;
    }
    json(response, 405, { error: "GET or POST." });
  };

  const server = NodeHttp.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://computerd");
    const route = `${request.method} ${url.pathname}`;
    const run = async () => {
      if (route === "GET /health") return json(response, 200, options.health());
      if (route === "GET /screenshot") {
        return json(response, 200, await serialized(() => options.actions.screenshot()));
      }
      if (route === "POST /actions") return handleAction(request, response);
      if (url.pathname === "/files") {
        return handleFiles(request, response, url.searchParams.get("path") ?? "");
      }
      if (url.pathname === "/clipboard") {
        return handleClipboard(request, response, url.searchParams.get("knownHash"));
      }
      json(response, 404, { error: "Unknown route." });
    };
    run().catch((error: unknown) => {
      options.log(`${route} failed: ${String(error)}`);
      if (!response.headersSent) json(response, 500, { error: "computerd failed." });
      else response.destroy();
    });
  });

  // Upgraded streams leave the HTTP server's bookkeeping, so close() ends them itself.
  const upgraded = new Set<NodeStream.Duplex>();

  server.on(
    "upgrade",
    (request: NodeHttp.IncomingMessage, socket: NodeStream.Duplex, head: Buffer) => {
      upgraded.add(socket);
      socket.once("close", () => upgraded.delete(socket));
      const protocol = request.headers.upgrade?.toLowerCase();
      const accept = () =>
        socket.write(
          `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ${protocol}\r\n\r\n`,
        );
      if (protocol === CDP_UPGRADE) {
        accept();
        options.cdp.addClient(socket);
        if (head.length > 0) socket.emit("data", head);
        return;
      }
      if (protocol === RFB_UPGRADE) {
        const vnc = options.connectVnc();
        let connected = false;
        vnc.once("error", (error) => {
          options.log(`vnc connection failed: ${String(error)}`);
          if (connected) socket.destroy();
          else rejectUpgrade(socket, "503 Service Unavailable");
        });
        vnc.once("connect", () => {
          connected = true;
          accept();
          if (head.length > 0) vnc.write(head);
          socket.pipe(vnc);
          vnc.pipe(socket);
          socket.on("error", () => vnc.destroy());
          socket.on("close", () => vnc.destroy());
          vnc.on("close", () => socket.destroy());
        });
        return;
      }
      rejectUpgrade(socket, "400 Bad Request");
    },
  );

  return {
    server,
    listen: async () => {
      await NodeFSP.rm(options.socketPath, { force: true });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(options.socketPath, () => {
          server.off("error", reject);
          resolve();
        });
      });
      await NodeFSP.chmod(options.socketPath, 0o600);
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
        for (const socket of upgraded) socket.destroy();
      }),
  };
};
