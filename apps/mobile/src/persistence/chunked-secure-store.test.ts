import * as SecureStore from "expo-secure-store";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const store = vi.hoisted(() => new Map<string, string>());

vi.mock("expo-secure-store", () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 2,
  getItemAsync: vi.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
  setItemAsync: vi.fn((key: string, value: string) => {
    store.set(key, value);
    return Promise.resolve();
  }),
  deleteItemAsync: vi.fn((key: string) => {
    store.delete(key);
    return Promise.resolve();
  }),
}));

import {
  SECURE_STORE_CHUNK_BYTE_LIMIT,
  deleteChunkedSecureItem,
  getChunkedSecureItem,
  setChunkedSecureItem,
  splitUtf8IntoChunks,
  utf8ByteLength,
} from "./chunked-secure-store";

beforeEach(() => {
  store.clear();
  vi.clearAllMocks();
});

describe("chunked-secure-store", () => {
  it("stores small payloads directly without extra chunk keys and sets AFTER_FIRST_UNLOCK", async () => {
    await setChunkedSecureItem("t3code.small", "hello-world");

    expect(store.size).toBe(1);
    expect(store.get("t3code.small")).toBe("hello-world");
    expect(SecureStore.setItemAsync).toHaveBeenCalledWith("t3code.small", "hello-world", {
      keychainAccessible: 2,
    });
    expect(await getChunkedSecureItem("t3code.small")).toBe("hello-world");
  });

  it("chunks payloads exceeding the 1800-byte threshold so every stored item stays under 2048 bytes", async () => {
    const tokenBundle = JSON.stringify({
      accessToken: "a".repeat(1400),
      refreshToken: "r".repeat(1200),
      idToken: "i".repeat(1100),
      expiresAtEpochMs: 1_800_000_000_000,
    });
    expect(utf8ByteLength(tokenBundle)).toBeGreaterThan(2048);

    await setChunkedSecureItem("t3code.cloud.account-tokens", tokenBundle);

    for (const [key, storedValue] of store.entries()) {
      expect(utf8ByteLength(storedValue), `key ${key} exceeded 2048 bytes`).toBeLessThanOrEqual(
        SECURE_STORE_CHUNK_BYTE_LIMIT,
      );
    }
    expect(store.size).toBeGreaterThan(2);
    expect(await getChunkedSecureItem("t3code.cloud.account-tokens")).toBe(tokenBundle);
  });

  it("handles multi-byte UTF-8 characters and surrogate pairs cleanly across chunk boundaries", async () => {
    const emojiPayload = "🔧🚀こんにちは世界".repeat(200);
    const chunks = splitUtf8IntoChunks(emojiPayload, SECURE_STORE_CHUNK_BYTE_LIMIT);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(utf8ByteLength(chunk)).toBeLessThanOrEqual(SECURE_STORE_CHUNK_BYTE_LIMIT);
    }
    expect(chunks.join("")).toBe(emojiPayload);

    await setChunkedSecureItem("t3code.unicode", emojiPayload);
    expect(await getChunkedSecureItem("t3code.unicode")).toBe(emojiPayload);
  });

  it("cleans up stale trailing chunks when a chunked value shrinks or becomes unchunked", async () => {
    const large = "x".repeat(5000);
    await setChunkedSecureItem("t3code.catalog", large);
    const initialSize = store.size;
    expect(initialSize).toBe(4); // manifest + 3 chunks

    const medium = "y".repeat(2500);
    await setChunkedSecureItem("t3code.catalog", medium);
    expect(store.size).toBe(3); // manifest + 2 chunks
    expect(await getChunkedSecureItem("t3code.catalog")).toBe(medium);

    await setChunkedSecureItem("t3code.catalog", "tiny");
    expect(store.size).toBe(1);
    expect(await getChunkedSecureItem("t3code.catalog")).toBe("tiny");
  });

  it("deletes both the manifest and all chunk entries", async () => {
    await setChunkedSecureItem("t3code.cloud.account-tokens", "z".repeat(4500));
    expect(store.size).toBeGreaterThan(2);

    await deleteChunkedSecureItem("t3code.cloud.account-tokens");
    expect(store.size).toBe(0);
    expect(await getChunkedSecureItem("t3code.cloud.account-tokens")).toBeNull();
  });

  it("reads legacy unchunked entries seamlessly", async () => {
    store.set("t3code.legacy", '{"version":1}');
    expect(await getChunkedSecureItem("t3code.legacy")).toBe('{"version":1}');
  });

  it("throws when a chunked entry is missing one of its chunks", async () => {
    await setChunkedSecureItem("t3code.broken", "w".repeat(4000));
    store.delete("t3code.broken.__chunk.1");

    await expect(getChunkedSecureItem("t3code.broken")).rejects.toThrow(
      /Incomplete chunked secure-store entry/,
    );
  });
});
