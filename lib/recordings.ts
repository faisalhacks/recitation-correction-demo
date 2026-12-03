/**
 * Where recorded audio lives.
 *
 * Audio never goes in the event log, and this file exists to make that
 * impossible to get wrong by accident. `writeLog` in lib/eventLog.ts
 * JSON-stringifies the entire log on every single write and broadcasts it to
 * every open tab; one minute of base64 audio in there would blow the
 * localStorage quota and flood the channel on every subsequent mark. So the
 * log carries only a recording's id and its measurements, and the bytes live
 * here in IndexedDB, which is built for binary data and is not synced anywhere.
 *
 * Nothing in here leaves the device. There is no backend to send it to, and
 * the demo does not add one.
 *
 * A recording is stored as a run of chunks, one record per MediaRecorder
 * `dataavailable`, each written as it arrives. A crash or a closed tab then
 * costs the last timeslice instead of the whole clip. Chunks are plain
 * ArrayBuffers rather than Blobs because Safari has a long record of failing
 * to store Blobs in IndexedDB. Only the first chunk carries the container
 * header, so chunks are not playable on their own and must be joined in `seq`
 * order before anything can decode them.
 */

const DB_NAME = "iqra_demo_audio_v1";
const DB_VERSION = 1;
const STORE = "chunks";
const BY_RECORDING = "byRecording";

/** One MediaRecorder timeslice of one recording. */
type ChunkRecord = {
  recordingId: string;
  seq: number;
  data: ArrayBuffer;
  bytes: number;
  /** Epoch ms when the chunk arrived, so a recording's span can be rebuilt. */
  at: number;
};

/** Below this much free space we refuse to start another recording. */
const MIN_FREE_BYTES = 20 * 1024 * 1024;

const isBrowser = (): boolean =>
  typeof window !== "undefined" && typeof indexedDB !== "undefined";

let dbPromise: Promise<IDBDatabase> | null = null;

function openDB(): Promise<IDBDatabase> {
  if (!isBrowser()) return Promise.reject(new Error("no-indexeddb"));
  if (dbPromise) return dbPromise;

  const attempt = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, {
          keyPath: ["recordingId", "seq"],
        });
        // Reading, sizing and deleting a recording all select by its id.
        store.createIndex(BY_RECORDING, "recordingId", { unique: false });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      // Another tab asking to upgrade or delete the database must not hang
      // behind this connection, and a closed one must be reopened next time.
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      db.onclose = () => {
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => reject(req.error ?? new Error("indexeddb-open-failed"));
    req.onblocked = () => reject(new Error("indexeddb-open-blocked"));
  });

  dbPromise = attempt;
  // A failed open must not be cached, or every later call fails with it.
  attempt.catch(() => {
    if (dbPromise === attempt) dbPromise = null;
  });

  return attempt;
}

/**
 * Run `work` inside one transaction and resolve with its result once the
 * transaction has committed. Resolving on commit rather than on the request's
 * success matters for writes: a request can succeed and the transaction still
 * abort on quota.
 */
function withStore<T>(
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore, done: (value: T) => void) => void,
): Promise<T> {
  return openDB().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        let result: T;
        const t = db.transaction(STORE, mode);
        t.oncomplete = () => resolve(result);
        t.onerror = () => reject(t.error ?? new Error("indexeddb-failed"));
        t.onabort = () => reject(t.error ?? new Error("indexeddb-aborted"));
        work(t.objectStore(STORE), (value) => {
          result = value;
        });
      }),
  );
}

function errorName(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && "name" in err
    ? String((err as { name: unknown }).name)
    : undefined;
}

/**
 * Why a save failed, in terms the interface can actually say out loud.
 * `quota` is the one worth distinguishing: it is the user's problem to fix,
 * not a bug, and the screen tells them so.
 */
export type SaveFailure = "quota" | "unsupported" | "failed";

export class ClipSaveError extends Error {
  constructor(readonly kind: SaveFailure) {
    super(`clip-save-${kind}`);
    this.name = "ClipSaveError";
  }
}

/**
 * Store one chunk. A quota failure is thrown as its own kind so the recorder
 * can stop cleanly and keep every chunk it already saved, which is still a
 * playable prefix.
 */
export async function putChunk(
  recordingId: string,
  seq: number,
  data: ArrayBuffer,
  at: number,
): Promise<void> {
  if (!isBrowser()) throw new ClipSaveError("unsupported");
  const record: ChunkRecord = {
    recordingId,
    seq,
    data,
    bytes: data.byteLength,
    at,
  };
  try {
    await withStore<void>("readwrite", (store) => {
      store.put(record);
    });
  } catch (err) {
    // QuotaExceededError is what a full disk looks like here. Safari also
    // raises it well below its advertised limit, so this is not an edge case.
    throw new ClipSaveError(
      errorName(err) === "QuotaExceededError" ? "quota" : "failed",
    );
  }
}

/** Every chunk of one recording, in `seq` order. */
function chunksOf(store: IDBObjectStore, recordingId: string): IDBRequest<ChunkRecord[]> {
  // The compound primary key sorts by recordingId then seq, so a key range
  // over the first element returns the chunks already in playback order.
  const range = IDBKeyRange.bound([recordingId, -Infinity], [recordingId, Infinity]);
  return store.getAll(range) as IDBRequest<ChunkRecord[]>;
}

/**
 * Join a recording's chunks into one buffer for playback.
 *
 * Null means there is nothing to play: the browser evicted the audio, or the
 * id never had any. A gap in `seq` is not skipped silently or treated as
 * fatal; what exists is joined and `bytes` reports what was really found, so
 * the caller can compare it with what the log says was recorded.
 */
export async function readRecording(
  recordingId: string,
): Promise<{ data: Uint8Array; bytes: number } | null> {
  try {
    const chunks = await withStore<ChunkRecord[]>("readonly", (store, done) => {
      const req = chunksOf(store, recordingId);
      req.onsuccess = () => done(req.result);
    });
    if (chunks.length === 0) return null;

    // getAll already returns key order; sorting again costs nothing and keeps
    // correctness independent of that.
    const ordered = [...chunks].sort((a, b) => a.seq - b.seq);
    let bytes = 0;
    for (const c of ordered) bytes += c.data.byteLength;
    const data = new Uint8Array(bytes);
    let offset = 0;
    for (const c of ordered) {
      data.set(new Uint8Array(c.data), offset);
      offset += c.data.byteLength;
    }
    return { data, bytes };
  } catch {
    return null;
  }
}

/**
 * A recording's size and span without reading its audio. `firstAt` and
 * `lastAt` let any tab work out the duration of a recording whose end event
 * never got written.
 */
export async function recordingStats(recordingId: string): Promise<{
  bytes: number;
  chunkCount: number;
  firstAt: number | null;
  lastAt: number | null;
} | null> {
  try {
    const chunks = await withStore<ChunkRecord[]>("readonly", (store, done) => {
      const req = chunksOf(store, recordingId);
      req.onsuccess = () => done(req.result);
    });
    if (chunks.length === 0) return null;
    let bytes = 0;
    let firstAt: number | null = null;
    let lastAt: number | null = null;
    for (const c of chunks) {
      bytes += c.bytes;
      if (firstAt === null || c.at < firstAt) firstAt = c.at;
      if (lastAt === null || c.at > lastAt) lastAt = c.at;
    }
    return { bytes, chunkCount: chunks.length, firstAt, lastAt };
  } catch {
    return null;
  }
}

/** Ids of every recording that has at least one chunk stored. */
export async function listRecordingIds(): Promise<string[]> {
  try {
    const keys = await withStore<IDBValidKey[]>("readonly", (store, done) => {
      const req = store.index(BY_RECORDING).getAllKeys();
      req.onsuccess = () => done(req.result);
    });
    // The index key is the recordingId, repeated once per chunk.
    return [...new Set(keys.filter((k): k is string => typeof k === "string"))];
  } catch {
    return [];
  }
}

/** Remove every chunk of one recording. */
export async function deleteRecording(recordingId: string): Promise<void> {
  try {
    await withStore<void>("readwrite", (store) => {
      store.delete(
        IDBKeyRange.bound([recordingId, -Infinity], [recordingId, Infinity]),
      );
    });
  } catch {
    // Audio that cannot be deleted is not worth failing the caller over.
  }
}

/**
 * Delete audio the log no longer refers to and return how many recordings
 * that swept. A recording abandoned mid-way, or left behind by a reset in
 * another tab, would otherwise sit in IndexedDB invisibly and eat the quota.
 */
export async function deleteOrphans(
  knownIds: readonly string[],
): Promise<number> {
  const known = new Set(knownIds);
  const stored = await listRecordingIds();
  const orphans = stored.filter((id) => !known.has(id));
  for (const id of orphans) await deleteRecording(id);
  return orphans.length;
}

/**
 * Called by "Reset demo data" — the audio goes when the log does.
 * Clears the store instead of deleting the database: deleteDatabase blocks
 * for as long as any other tab holds a connection, and a reset must not hang.
 */
export async function clearClips(): Promise<void> {
  try {
    await withStore<void>("readwrite", (store) => {
      store.clear();
    });
  } catch {
    // Same reasoning as deleteRecording.
  }
}

/**
 * Roughly how much room is left, for the storage-full message.
 * `navigator.storage.estimate` is absent on older Safari, hence the null.
 */
export async function estimateQuota(): Promise<{
  usedBytes: number;
  quotaBytes: number;
} | null> {
  if (!isBrowser() || !navigator.storage?.estimate) return null;
  try {
    const { usage, quota } = await navigator.storage.estimate();
    if (usage === undefined || quota === undefined) return null;
    return { usedBytes: usage, quotaBytes: quota };
  } catch {
    return null;
  }
}

/**
 * Whether it is worth starting a recording. An unavailable estimate counts as
 * yes: refusing because we cannot measure would be worse than trying and
 * letting `putChunk` report a real quota failure.
 */
export async function hasRoomToRecord(): Promise<boolean> {
  const quota = await estimateQuota();
  if (quota === null) return true;
  return quota.quotaBytes - quota.usedBytes >= MIN_FREE_BYTES;
}

/* -------------------------------------------------------------------------- */
/* capture support                                                             */
/* -------------------------------------------------------------------------- */

/**
 * The first container this browser will actually record.
 *
 * Chrome and Firefox give webm/opus. Safari gives neither and needs mp4, and
 * it only grew `isTypeSupported` in 2022 — so an absent function means "try
 * the default and let MediaRecorder decide", not "unsupported".
 */
const PREFERRED_TYPES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4;codecs=mp4a.40.2",
  "audio/mp4",
  "audio/ogg;codecs=opus",
];

export function pickMimeType(): string | null {
  if (typeof MediaRecorder === "undefined") return null;
  if (typeof MediaRecorder.isTypeSupported !== "function") return null;
  for (const type of PREFERRED_TYPES) {
    if (MediaRecorder.isTypeSupported(type)) return type;
  }
  return null;
}

/** False when this browser cannot capture at all, so the UI can say why. */
export function canRecord(): boolean {
  return (
    isBrowser() &&
    typeof MediaRecorder !== "undefined" &&
    typeof navigator !== "undefined" &&
    Boolean(navigator.mediaDevices?.getUserMedia)
  );
}

/** A clip's size in the units a person reads. Western digits, as everywhere. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} ب`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} ك.ب`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} م.ب`;
}
