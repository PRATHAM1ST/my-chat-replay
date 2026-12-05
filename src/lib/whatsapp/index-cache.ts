import type { PackedChat } from "./types";

const DB = "wa-chat-index";
const STORE = "indexes";
const MAX_INDEXES = 6;
const MAX_APPROX_BYTES = 256 * 1024 * 1024;

interface CacheRecord {
  id: string;
  savedAt: number;
  approxBytes: number;
  parser?: number;
  chat: PackedChat;
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) {
        req.result.createObjectStore(STORE, { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function run<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await open();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = action(tx.objectStore(STORE));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    tx.oncomplete = () => db.close();
    tx.onerror = () => reject(tx.error);
  });
}

function approximateBytes(chat: PackedChat) {
  let bytes = chat.messages.text.length * 2;
  const arrays: ArrayBufferView[] = [
    chat.messages.timestamps,
    chat.messages.dayKeys,
    chat.messages.senders,
    chat.messages.kinds,
    chat.messages.flags,
    chat.messages.fileIds,
    chat.messages.labelIds,
    chat.messages.offsets,
    chat.messages.estimatedHeights,
    chat.mediaIndices,
    chat.documentIndices,
    chat.audioIndices,
    chat.search.bloom,
    chat.search.links,
  ];
  for (const array of arrays) bytes += array.byteLength;
  return bytes;
}

/** SHA-256 over size and eight evenly spaced 64 KiB samples (at most 512 KiB). */
export async function fingerprintFile(file: Blob): Promise<string> {
  const width = 64 * 1024;
  const sampleCount = 8;
  const maxStart = Math.max(0, file.size - width);
  const positions = new Set<number>();
  for (let i = 0; i < sampleCount; i++) {
    positions.add(Math.floor((maxStart * i) / Math.max(1, sampleCount - 1)));
  }
  const samples = await Promise.all(
    [...positions].map(async (start) => ({
      start,
      bytes: await file.slice(start, Math.min(file.size, start + width)).arrayBuffer(),
    })),
  );
  const input = new Uint8Array(
    8 + samples.reduce((total, sample) => total + 8 + sample.bytes.byteLength, 0),
  );
  const view = new DataView(input.buffer);
  view.setBigUint64(0, BigInt(file.size), true);
  let offset = 8;
  for (const sample of samples) {
    view.setBigUint64(offset, BigInt(sample.start), true);
    input.set(new Uint8Array(sample.bytes), offset + 8);
    offset += 8 + sample.bytes.byteLength;
  }
  const digest = await crypto.subtle.digest("SHA-256", input);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Bump when parsing rules change so saved indexes are rebuilt once. */
const PARSER_REVISION = 2;

export async function getCachedChat(id: string): Promise<PackedChat | null> {
  if (typeof indexedDB === "undefined") return null;
  try {
    const record = await run<CacheRecord | undefined>(
      "readonly",
      (store) => store.get(id) as IDBRequest<CacheRecord | undefined>,
    );
    if (record?.chat.version !== 1 || record.parser !== PARSER_REVISION) return null;
    if (record.chat.messages.offsets.length !== record.chat.messages.timestamps.length + 1)
      return null;
    if (record.chat.messages.estimatedHeights?.length !== record.chat.messages.timestamps.length)
      return null;
    return record.chat;
  } catch {
    return null;
  }
}

export async function putCachedChat(id: string, chat: PackedChat): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  try {
    const record: CacheRecord = {
      id,
      savedAt: Date.now(),
      parser: PARSER_REVISION,
      approxBytes: approximateBytes(chat),
      chat,
    };
    await run("readwrite", (store) => store.put(record) as IDBRequest<IDBValidKey>);
    const all = await run<CacheRecord[]>(
      "readonly",
      (store) => store.getAll() as IDBRequest<CacheRecord[]>,
    );
    all.sort((a, b) => b.savedAt - a.savedAt);
    let bytes = 0;
    for (let i = 0; i < all.length; i++) {
      const entry = all[i];
      if (!entry) continue;
      bytes += entry.approxBytes;
      if (i >= MAX_INDEXES || bytes > MAX_APPROX_BYTES) {
        await run(
          "readwrite",
          (store) => store.delete(entry.id) as unknown as IDBRequest<undefined>,
        );
      }
    }
  } catch {
    // An index is only a speed-up. Quota and privacy-mode failures never block opening.
  }
}

export async function deleteCachedChat(id: string | undefined) {
  if (!id || typeof indexedDB === "undefined") return;
  try {
    await run("readwrite", (store) => store.delete(id) as unknown as IDBRequest<undefined>);
  } catch {
    /* ignore */
  }
}

export async function clearCachedChats() {
  if (typeof indexedDB === "undefined") return;
  try {
    await run("readwrite", (store) => store.clear() as unknown as IDBRequest<undefined>);
  } catch {
    /* ignore */
  }
}
