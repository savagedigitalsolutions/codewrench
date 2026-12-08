import { transcriptReducer, type TranscriptState } from "./transcript.js";
export interface RecoveryNamespace {
  accountId: string;
  environmentId: string;
  conversationId: string;
}
export interface VoiceDraft {
  sessionId: string;
  transcript: TranscriptState;
  text: string;
  revision: number;
  updatedAt: number;
}
export interface RecordingChunk {
  sessionId: string;
  sequence: number;
  blob: Blob;
}
export class RecoveryError extends Error {
  readonly code: "quota" | "unavailable" | "storage";
  constructor(cause: unknown) {
    const name = cause instanceof Error || cause instanceof DOMException ? cause.name : "";
    super(
      name === "QuotaExceededError"
        ? "Voice recovery storage is full. Keep this draft open and free storage."
        : "Voice recovery storage is unavailable.",
      { cause },
    );
    this.name = "RecoveryError";
    this.code =
      name === "QuotaExceededError"
        ? "quota"
        : name === "NotSupportedError"
          ? "unavailable"
          : "storage";
  }
}
export function createVoiceRecovery(
  namespace: RecoveryNamespace,
  options: {
    indexedDB?: IDBFactory;
    keyRange?: typeof IDBKeyRange;
    onError?: (error: RecoveryError) => void;
  } = {},
) {
  const scope = JSON.stringify([
    namespace.accountId,
    namespace.environmentId,
    namespace.conversationId,
  ]);
  let database: Promise<IDBDatabase> | undefined;
  let closed = false;
  const report = (cause: unknown) => {
    const error = cause instanceof RecoveryError ? cause : new RecoveryError(cause);
    options.onError?.(error);
    return error;
  };
  const open = () => {
    if (closed) return Promise.reject(new Error("Recovery store is closed"));
    if (!database)
      database = new Promise<IDBDatabase>((resolve, reject) => {
        const factory = options.indexedDB ?? globalThis.indexedDB;
        if (!factory) {
          reject(new DOMException("IndexedDB unavailable", "NotSupportedError"));
          return;
        }
        const request = factory.open("portable-voice-recovery-v1", 1);
        request.onupgradeneeded = () => {
          const db = request.result;
          db.createObjectStore("drafts");
          db.createObjectStore("chunks", {
            keyPath: ["scope", "sessionId", "sequence"],
          }).createIndex("scope", "scope");
        };
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error("Recovery database is blocked by another tab"));
        request.onsuccess = () => {
          const db = request.result;
          if (closed) {
            db.close();
            reject(new Error("Recovery store is closed"));
            return;
          }
          db.onversionchange = () => db.close();
          resolve(db);
        };
      });
    return database;
  };
  async function transaction<T>(
    stores: string[],
    mode: IDBTransactionMode,
    run: (tx: IDBTransaction, result: (value: T) => void) => void,
  ): Promise<T> {
    try {
      const db = await open();
      return await new Promise<T>((resolve, reject) => {
        const tx = db.transaction(stores, mode);
        let value: T;
        tx.oncomplete = () => resolve(value);
        tx.onabort = () => reject(tx.error ?? new Error("Recovery write aborted"));
        tx.onerror = () => {
          /* onabort reports once, after the transaction rolls back */
        };
        try {
          run(tx, (result) => {
            value = result;
          });
        } catch (error) {
          tx.abort();
          reject(error);
        }
      });
    } catch (error) {
      throw report(error);
    }
  }
  return {
    readDraft: () =>
      transaction<VoiceDraft | undefined>(["drafts"], "readonly", (tx, done) => {
        const request = tx.objectStore("drafts").get(scope);
        request.onsuccess = () => done(request.result as VoiceDraft | undefined);
      }),
    saveDraft(draft: VoiceDraft) {
      return transaction<boolean>(["drafts"], "readwrite", (tx, done) => {
        if (
          draft.sessionId !== draft.transcript.sessionId ||
          !Number.isSafeInteger(draft.revision) ||
          draft.revision < 0
        )
          throw new Error("Invalid voice draft");
        const store = tx.objectStore("drafts");
        const request = store.get(scope);
        request.onsuccess = () => {
          const previous = request.result as VoiceDraft | undefined;
          // A different recording cannot overwrite recoverable data: clear explicitly first.
          if (
            previous &&
            (previous.sessionId !== draft.sessionId || previous.revision >= draft.revision)
          ) {
            done(false);
            return;
          }
          let transcript = previous?.transcript ?? draft.transcript;
          if (previous)
            for (const event of [...draft.transcript.committed, ...draft.transcript.active])
              transcript = transcriptReducer(transcript, event);
          store.put({ ...draft, transcript }, scope);
          done(true);
        };
      });
    },
    appendChunk(sessionId: string, sequence: number, blob: Blob) {
      return transaction<boolean>(["chunks"], "readwrite", (tx, done) => {
        if (!sessionId || !Number.isSafeInteger(sequence) || sequence < 0)
          throw new Error("Invalid recording chunk");
        const store = tx.objectStore("chunks");
        const request = store.get([scope, sessionId, sequence]);
        request.onsuccess = () => {
          if (request.result) {
            done(false);
            return;
          }
          store.add({ scope, sessionId, sequence, blob });
          done(true);
        };
      });
    },
    readChunks(sessionId: string, page: { afterSequence?: number; limit?: number } = {}) {
      return transaction<RecordingChunk[]>(["chunks"], "readonly", (tx, done) => {
        const after = page.afterSequence ?? -1;
        const requestedLimit = page.limit ?? 128;
        if (
          !Number.isSafeInteger(after) ||
          after < -1 ||
          !Number.isSafeInteger(requestedLimit) ||
          requestedLimit < 1
        )
          throw new Error("Invalid recovery page");
        const limit = Math.min(requestedLimit, 512);
        const range = options.keyRange ?? globalThis.IDBKeyRange;
        if (!range) throw new DOMException("IndexedDB key ranges unavailable", "NotSupportedError");
        const request = tx
          .objectStore("chunks")
          .openCursor(range.bound([scope, sessionId, after], [scope, sessionId, Infinity], true));
        const chunks: RecordingChunk[] = [];
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) {
            done(chunks);
            return;
          }
          const { sessionId: id, sequence, blob } = cursor.value as RecordingChunk;
          chunks.push({ sessionId: id, sequence, blob });
          if (chunks.length >= limit) done(chunks);
          else cursor.continue();
        };
      });
    },
    clear() {
      return transaction<void>(["drafts", "chunks"], "readwrite", (tx, done) => {
        tx.objectStore("drafts").delete(scope);
        const request = tx.objectStore("chunks").index("scope").openCursor(scope);
        request.onsuccess = () => {
          const cursor = request.result;
          if (cursor) {
            cursor.delete();
            cursor.continue();
          } else done();
        };
      });
    },
    close() {
      closed = true;
      void database?.then(
        (db) => db.close(),
        () => undefined,
      );
    },
  };
}
