import { describe, expect, it } from "vite-plus/test";

import { createRfbInputFilter } from "./rfbInputFilter.ts";

const handshake = Buffer.concat([Buffer.from("RFB 003.008\n", "latin1"), Buffer.from([1, 0])]);
const pointer = Buffer.from([5, 1, 0, 10, 0, 20]);
const key = Buffer.from([4, 1, 0, 0, 0, 0, 0xff, 0x0d]);
const updateRequest = Buffer.from([3, 1, 0, 0, 0, 0, 5, 0, 3, 32]);

const forwarded = (result: ReturnType<ReturnType<typeof createRfbInputFilter>>) => {
  expect(result._tag).toBe("forward");
  return result._tag === "forward" ? result.bytes : Buffer.alloc(0);
};

describe("createRfbInputFilter", () => {
  it("passes the handshake and forces a shared session", () => {
    const filter = createRfbInputFilter({ hasControl: () => false });
    expect([...forwarded(filter(handshake))]).toEqual([...handshake.subarray(0, 13), 1]);
  });

  it("drops a watcher's mouse and keys but keeps screen updates flowing", () => {
    const filter = createRfbInputFilter({ hasControl: () => false });
    filter(handshake);
    expect(forwarded(filter(Buffer.concat([pointer, key, updateRequest])))).toEqual(updateRequest);
  });

  it("forwards input from the viewer in control", () => {
    let control = false;
    const filter = createRfbInputFilter({ hasControl: () => control });
    filter(handshake);
    expect(forwarded(filter(pointer))).toHaveLength(0);
    control = true;
    expect(forwarded(filter(pointer))).toEqual(pointer);
  });

  it("reassembles messages split across chunks", () => {
    const filter = createRfbInputFilter({ hasControl: () => true });
    filter(handshake);
    const both = Buffer.concat([key, pointer]);
    expect(forwarded(filter(both.subarray(0, 3)))).toHaveLength(0);
    expect(forwarded(filter(both.subarray(3, 9)))).toEqual(key);
    expect(forwarded(filter(both.subarray(9)))).toEqual(pointer);
  });

  it("measures clipboard text, including the extended negative length", () => {
    const filter = createRfbInputFilter({ hasControl: () => false });
    filter(handshake);
    const clip = Buffer.alloc(8 + 4);
    clip.writeUInt8(6, 0);
    clip.writeInt32BE(-4, 4);
    expect(forwarded(filter(Buffer.concat([clip, updateRequest])))).toEqual(updateRequest);
  });

  it("never forwards a desktop resize or power request, even in control", () => {
    const filter = createRfbInputFilter({ hasControl: () => true });
    filter(handshake);
    const resize = Buffer.alloc(8 + 16);
    resize.writeUInt8(251, 0);
    resize.writeUInt8(1, 6);
    const xvp = Buffer.from([250, 0, 1, 4]);
    expect(forwarded(filter(Buffer.concat([resize, xvp, pointer])))).toEqual(pointer);
  });

  it("closes on a message it cannot measure", () => {
    const filter = createRfbInputFilter({ hasControl: () => true });
    filter(handshake);
    expect(filter(Buffer.from([99, 0, 0]))).toMatchObject({ _tag: "close" });
  });

  it("refuses a security type other than None", () => {
    const filter = createRfbInputFilter({ hasControl: () => true });
    expect(
      filter(Buffer.concat([Buffer.from("RFB 003.008\n", "latin1"), Buffer.from([2])])),
    ).toMatchObject({
      _tag: "close",
    });
  });
});
