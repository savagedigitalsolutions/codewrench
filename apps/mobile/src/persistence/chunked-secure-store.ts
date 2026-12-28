import * as SecureStore from "expo-secure-store";

/**
 * expo-secure-store enforces a 2048-byte limit per item on iOS/Android (warning or
 * failing on larger payloads). OIDC token bundles (access + refresh + id tokens),
 * saved connection catalogs, and relay token caches routinely exceed 2 KB.
 *
 * We chunk values at 1800 UTF-8 bytes so every individual SecureStore entry stays
 * safely below the 2048-byte threshold, while keeping values <= 1800 bytes stored
 * directly under `key` for zero-overhead backward compatibility.
 */
export const SECURE_STORE_CHUNK_BYTE_LIMIT = 1800;

const CHUNK_MANIFEST_MARKER = "__cwChunkedV1";
const CHUNK_KEY_SUFFIX = ".__chunk.";

interface ChunkManifest {
  readonly [CHUNK_MANIFEST_MARKER]: true;
  readonly count: number;
}

const textEncoder = new TextEncoder();

export function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).byteLength;
}

/**
 * Splits a string into chunks whose UTF-8 encoded size never exceeds `maxBytes`,
 * without ever splitting a UTF-16 surrogate pair.
 */
export function splitUtf8IntoChunks(value: string, maxBytes: number): Array<string> {
  if (maxBytes < 4) {
    throw new RangeError("maxBytes must be at least 4 to accommodate any UTF-8 code point.");
  }
  if (value.length === 0) {
    return [""];
  }
  const chunks: Array<string> = [];
  let current = "";
  let currentBytes = 0;

  for (const char of value) {
    const charBytes = utf8ByteLength(char);
    if (currentBytes + charBytes > maxBytes) {
      chunks.push(current);
      current = char;
      currentBytes = charBytes;
    } else {
      current += char;
      currentBytes += charBytes;
    }
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

function chunkKey(baseKey: string, index: number): string {
  return `${baseKey}${CHUNK_KEY_SUFFIX}${index}`;
}

function parseChunkManifest(raw: string): ChunkManifest | null {
  if (!raw.startsWith("{") || !raw.includes(CHUNK_MANIFEST_MARKER)) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null) {
      const record = parsed as Record<string, unknown>;
      const count = record.count;
      if (
        record[CHUNK_MANIFEST_MARKER] === true &&
        typeof count === "number" &&
        Number.isInteger(count) &&
        count > 0
      ) {
        return {
          [CHUNK_MANIFEST_MARKER]: true,
          count,
        };
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Use `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY` when supported by expo-secure-store so
 * background wakeups, push handlers, and lock-screen launches can still read auth
 * tokens and connection state once the device has been unlocked after reboot.
 *
 * Returns `undefined` when the constant is absent (e.g. minimal unit-test mocks).
 */
export function getSecureStoreOptions(): SecureStore.SecureStoreOptions | undefined {
  try {
    const accessible = SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY;
    return accessible !== undefined ? { keychainAccessible: accessible } : undefined;
  } catch {
    return undefined;
  }
}

function readRawItem(key: string): Promise<string | null> {
  const options = getSecureStoreOptions();
  return options === undefined
    ? SecureStore.getItemAsync(key)
    : SecureStore.getItemAsync(key, options);
}

function writeRawItem(key: string, value: string): Promise<void> {
  const options = getSecureStoreOptions();
  return options === undefined
    ? SecureStore.setItemAsync(key, value)
    : SecureStore.setItemAsync(key, value, options);
}

function deleteRawItem(key: string): Promise<void> {
  const options = getSecureStoreOptions();
  return options === undefined
    ? SecureStore.deleteItemAsync(key)
    : SecureStore.deleteItemAsync(key, options);
}

async function readPreviousChunkCount(key: string): Promise<number> {
  try {
    const existing = await readRawItem(key);
    if (existing === null) return 0;
    return parseChunkManifest(existing)?.count ?? 0;
  } catch {
    return 0;
  }
}

async function deleteChunkRange(
  key: string,
  startIndex: number,
  endExclusive: number,
): Promise<void> {
  for (let i = startIndex; i < endExclusive; i += 1) {
    await deleteRawItem(chunkKey(key, i)).catch(() => undefined);
  }
}

export async function getChunkedSecureItem(key: string): Promise<string | null> {
  const raw = await readRawItem(key);
  if (raw === null) {
    return null;
  }
  const manifest = parseChunkManifest(raw);
  if (manifest === null) {
    return raw;
  }
  const parts: Array<string> = [];
  for (let i = 0; i < manifest.count; i += 1) {
    const part = await readRawItem(chunkKey(key, i));
    if (part === null) {
      throw new Error(
        `Incomplete chunked secure-store entry for key "${key}" (missing chunk ${i + 1} of ${manifest.count}).`,
      );
    }
    parts.push(part);
  }
  return parts.join("");
}

export async function setChunkedSecureItem(key: string, value: string): Promise<void> {
  const previousCount = await readPreviousChunkCount(key);
  const needsChunking =
    utf8ByteLength(value) > SECURE_STORE_CHUNK_BYTE_LIMIT || parseChunkManifest(value) !== null;

  if (!needsChunking) {
    await writeRawItem(key, value);
    if (previousCount > 0) {
      await deleteChunkRange(key, 0, previousCount);
    }
    return;
  }

  const chunks = splitUtf8IntoChunks(value, SECURE_STORE_CHUNK_BYTE_LIMIT);
  // Write chunks first and commit the manifest last so a crash mid-write never
  // leaves a manifest pointing at unwritten chunks.
  for (let i = 0; i < chunks.length; i += 1) {
    await writeRawItem(chunkKey(key, i), chunks[i]!);
  }
  const manifest: ChunkManifest = {
    [CHUNK_MANIFEST_MARKER]: true,
    count: chunks.length,
  };
  await writeRawItem(key, JSON.stringify(manifest));

  if (previousCount > chunks.length) {
    await deleteChunkRange(key, chunks.length, previousCount);
  }
}

export async function deleteChunkedSecureItem(key: string): Promise<void> {
  const previousCount = await readPreviousChunkCount(key);
  await deleteRawItem(key);
  if (previousCount > 0) {
    await deleteChunkRange(key, 0, previousCount);
  }
}
