import type * as NodeStream from "node:stream";

/**
 * Chromium's --remote-debugging-pipe speaks NUL-terminated JSON on two file descriptors and
 * allows one client. computerd owns that pipe and shares it: each client also speaks
 * NUL-terminated JSON on its own socket, request ids are rewritten so replies find their
 * client, and events go to every client. There is never a debugging port to reach.
 */

/** A client message larger than this is dropped with its connection, so a bad peer cannot grow memory. */
const MAX_CLIENT_MESSAGE_BYTES = 16 * 1024 * 1024;

/** Splits a byte stream on NUL. Returns false when the unfinished message passes `maxBytes`. */
export const createNulSplitter = (
  onMessage: (text: string) => void,
  maxBytes = Number.POSITIVE_INFINITY,
) => {
  let parts: Buffer[] = [];
  let size = 0;
  return (chunk: Buffer): boolean => {
    let start = 0;
    let end = chunk.indexOf(0, start);
    while (end !== -1) {
      parts.push(chunk.subarray(start, end));
      const text = Buffer.concat(parts).toString("utf8");
      parts = [];
      size = 0;
      onMessage(text);
      start = end + 1;
      end = chunk.indexOf(0, start);
    }
    if (start < chunk.length) {
      parts.push(chunk.subarray(start));
      size += chunk.length - start;
    }
    return size <= maxBytes;
  };
};

interface Pending {
  readonly client: Client;
  readonly id: number;
}

interface Client {
  readonly socket: NodeStream.Duplex;
}

const frame = (message: unknown) => `${JSON.stringify(message)}\0`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parse = (text: string): Record<string, unknown> | undefined => {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
};

export const createCdpMux = () => {
  const clients = new Set<Client>();
  const pending = new Map<number, Pending>();
  let browserInput: NodeStream.Writable | undefined;
  let nextId = 1;

  const send = (client: Client, message: unknown) => {
    if (!client.socket.destroyed) client.socket.write(frame(message));
  };

  const failPending = (message: string) => {
    for (const [, entry] of pending) {
      send(entry.client, { id: entry.id, error: { code: -32000, message } });
    }
    pending.clear();
  };

  const fromBrowser = (text: string) => {
    const message = parse(text);
    if (message === undefined) return;
    if (typeof message.id === "number") {
      const entry = pending.get(message.id);
      if (entry === undefined) return;
      pending.delete(message.id);
      send(entry.client, { ...message, id: entry.id });
      return;
    }
    for (const client of clients) send(client, message);
  };

  const fromClient = (client: Client, text: string) => {
    const message = parse(text);
    if (message === undefined || !Number.isSafeInteger(message.id)) {
      send(client, { error: { code: -32600, message: "Each message needs an integer id." } });
      return;
    }
    const id = message.id as number;
    if (browserInput === undefined || browserInput.destroyed) {
      send(client, { id, error: { code: -32000, message: "The browser is not running." } });
      return;
    }
    const globalId = nextId++;
    pending.set(globalId, { client, id });
    browserInput.write(frame({ ...message, id: globalId }));
  };

  return {
    /** Connects a (re)started browser. Requests still waiting on the previous one fail. */
    attachBrowser: (input: NodeStream.Writable, output: NodeStream.Readable) => {
      failPending("The browser restarted.");
      browserInput = input;
      const split = createNulSplitter(fromBrowser);
      output.on("data", (chunk: Buffer) => split(chunk));
      const detach = () => {
        if (browserInput !== input) return;
        browserInput = undefined;
        failPending("The browser exited.");
      };
      output.on("close", detach);
      input.on("error", detach);
    },
    addClient: (socket: NodeStream.Duplex) => {
      const client: Client = { socket };
      clients.add(client);
      const split = createNulSplitter((text) => fromClient(client, text), MAX_CLIENT_MESSAGE_BYTES);
      socket.on("data", (chunk: Buffer) => {
        if (!split(chunk)) socket.destroy();
      });
      const remove = () => {
        clients.delete(client);
        for (const [globalId, entry] of pending) {
          if (entry.client === client) pending.delete(globalId);
        }
      };
      socket.on("close", remove);
      socket.on("error", remove);
    },
    clientCount: () => clients.size,
  };
};

export type CdpMux = ReturnType<typeof createCdpMux>;
