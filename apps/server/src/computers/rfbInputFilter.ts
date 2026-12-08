/**
 * Reads the viewer-to-desktop half of an RFB (VNC) stream and drops input from a viewer who has
 * not taken control. Several live views can watch one computer; only the one holding control
 * may move the mouse or type, and agent actions are refused meanwhile. Xvnc itself has no notion
 * of who is in control, so the server enforces it here, message by message.
 *
 * Any message this parser does not know ends the connection: an unknown length would let input
 * slip through unparsed.
 */

export type RfbFilterResult =
  | { readonly _tag: "forward"; readonly bytes: Buffer }
  | { readonly _tag: "close"; readonly reason: string };

type Stage = "version" | "security" | "clientInit" | "messages";

/** How many bytes a message needs, given what has arrived; undefined while the header is short. */
type Measure = (buffer: Buffer) => number | undefined;

interface MessageKind {
  readonly measure: Measure;
  /** Input from the viewer: forwarded only while it holds control. */
  readonly input: boolean;
  /** Never forwarded, whoever sends it. */
  readonly blocked?: boolean;
}

const fixed =
  (length: number): Measure =>
  (buffer) =>
    buffer.length >= 1 ? length : undefined;

const MESSAGES: ReadonlyMap<number, MessageKind> = new Map<number, MessageKind>([
  // SetPixelFormat
  [0, { measure: fixed(20), input: false }],
  // SetEncodings: u16 count of s32 encodings
  [2, { measure: (b) => (b.length >= 4 ? 4 + 4 * b.readUInt16BE(2) : undefined), input: false }],
  // FramebufferUpdateRequest
  [3, { measure: fixed(10), input: false }],
  // KeyEvent
  [4, { measure: fixed(8), input: true }],
  // PointerEvent
  [5, { measure: fixed(6), input: true }],
  // ClientCutText: s32 length, negative for the extended clipboard format
  [
    6,
    { measure: (b) => (b.length >= 8 ? 8 + Math.abs(b.readInt32BE(4)) : undefined), input: true },
  ],
  // EnableContinuousUpdates
  [150, { measure: fixed(10), input: false }],
  // ClientFence: u8 payload length after flags
  [248, { measure: (b) => (b.length >= 9 ? 9 + b.readUInt8(8) : undefined), input: false }],
  // xvp (shutdown, reboot): never from a viewer
  [250, { measure: fixed(4), input: false, blocked: true }],
  // SetDesktopSize: the desktop stays 1280x800, which the agent's coordinates assume
  [
    251,
    {
      measure: (b) => (b.length >= 8 ? 8 + 16 * b.readUInt8(6) : undefined),
      input: false,
      blocked: true,
    },
  ],
  // QEMU extended key event (subtype 0) is the only QEMU message noVNC sends
  [
    255,
    {
      measure: (b) => (b.length >= 2 ? (b.readUInt8(1) === 0 ? 12 : -1) : undefined),
      input: true,
    },
  ],
]);

const SECURITY_NONE = 1;

export const createRfbInputFilter = (options: { readonly hasControl: () => boolean }) => {
  let stage: Stage = "version";
  let pending: Buffer = Buffer.alloc(0);

  return (chunk: Buffer): RfbFilterResult => {
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
    const out: Buffer[] = [];
    while (pending.length > 0) {
      if (stage === "version") {
        if (pending.length < 12) break;
        const version = pending.subarray(0, 12).toString("latin1");
        if (!/^RFB 003\.00[378]\n$/u.test(version)) {
          return { _tag: "close", reason: "unsupported RFB version" };
        }
        out.push(pending.subarray(0, 12));
        pending = pending.subarray(12);
        // RFB 3.3 has the server pick the security type; later versions let the viewer choose.
        stage = version === "RFB 003.003\n" ? "clientInit" : "security";
        continue;
      }
      if (stage === "security") {
        if (pending[0] !== SECURITY_NONE) {
          return { _tag: "close", reason: "only the None security type reaches computerd" };
        }
        out.push(pending.subarray(0, 1));
        pending = pending.subarray(1);
        stage = "clientInit";
        continue;
      }
      if (stage === "clientInit") {
        // Always shared, so one viewer never disconnects another.
        out.push(Buffer.from([1]));
        pending = pending.subarray(1);
        stage = "messages";
        continue;
      }
      const kind = MESSAGES.get(pending[0] as number);
      if (kind === undefined) {
        return { _tag: "close", reason: `unknown RFB message ${pending[0]}` };
      }
      const length = kind.measure(pending);
      if (length === -1) return { _tag: "close", reason: "unsupported QEMU message" };
      if (length === undefined || pending.length < length) break;
      const message = pending.subarray(0, length);
      pending = pending.subarray(length);
      if (kind.blocked === true) continue;
      if (kind.input && !options.hasControl()) continue;
      out.push(message);
    }
    // Keep the unread tail in its own buffer so the caller's chunk can be released.
    pending = Buffer.from(pending);
    return { _tag: "forward", bytes: out.length === 1 ? (out[0] as Buffer) : Buffer.concat(out) };
  };
};
