/// <reference lib="webworker" />
import { ExportArchive, streamBlobText } from "./archive";
import { fingerprintFile, getCachedChat, putCachedChat } from "./index-cache";
import { IncrementalChatParser } from "./parse";
import { ChatSearch } from "./search";
import { hydrateChat } from "./store";
import { mimeFromFileName, type PackSticker, type PackedChat, type SearchScope } from "./types";

let archive: ExportArchive | null = null;
let chat: PackedChat | null = null;
let search: ChatSearch | null = null;

function post(msg: unknown, transfer?: Transferable[]) {
  (self as unknown as DedicatedWorkerGlobalScope).postMessage(msg, transfer ?? []);
}

/** Uncompressed size of every attachment, so the UI can hold back huge videos. */
function attachmentSizes(): Record<string, number> {
  const out: Record<string, number> = {};
  if (!archive) return out;
  for (const n of archive.names) if (!/\.txt$/i.test(n)) out[n] = archive.sizeOf(n);
  return out;
}

function chatNameFromTxt(name: string) {
  const base = (name.split("/").pop() ?? name).replace(/\.txt$/i, "");
  const m = /WhatsApp Chat (?:with|-)\s*(.+)/i.exec(base);
  return m?.[1] ? m[1].trim() : base === "_chat" ? "Chat" : base;
}

async function reset() {
  for (const job of waiting) post({ type: "media", id: job.id, error: "no archive" });
  waiting = [];
  chat = null;
  search = null;
  const previous = archive;
  archive = null;
  await previous?.close().catch(() => undefined);
}

async function load(file: File) {
  await reset();
  post({ type: "progress", phase: "Checking saved index", pct: 0.04 });
  const sourceKey = await fingerprintFile(file);
  const cached = await getCachedChat(sourceKey);

  let names: string[] = [];
  let transcript: string | null = null;
  let chatName = file.name.replace(/\.(zip|txt)$/i, "");

  if (!/\.txt$/i.test(file.name)) {
    post({ type: "progress", phase: "Reading archive directory", pct: 0.1 });
    // Only the central directory is opened. Multi-gigabyte attachments stay in
    // the original File until a visible bubble asks for one.
    archive = await ExportArchive.open(file);
    names = archive.names;
    transcript = archive.largestTextEntry();
    if (!transcript) throw new Error("No chat .txt file found inside the zip.");
    chatName = chatNameFromTxt(transcript);
  } else {
    chatName = chatNameFromTxt(file.name);
  }

  if (cached) {
    chat = cached;
    search = new ChatSearch(cached);
    post({ type: "progress", phase: "Index restored", pct: 0.96 });
    post({ type: "loaded", chat: cached, sourceKey, ratios: {}, sizes: attachmentSizes(), hasArchive: !!archive });
    return;
  }

  const parser = new IncrementalChatParser({ fileNames: names, chatName });
  post({ type: "progress", phase: "Streaming transcript", pct: 0.14 });
  const consume = (chunk: string) => parser.push(chunk);
  const progress = (read: number, total: number) => {
    post({
      type: "progress",
      phase: "Parsing and indexing",
      pct: 0.14 + (read / Math.max(1, total)) * 0.78,
    });
  };
  if (transcript && archive) await archive.streamText(transcript, consume, progress);
  else await streamBlobText(file, consume, progress);

  chat = parser.finish();
  search = new ChatSearch(chat);
  post({ type: "progress", phase: "Index ready", pct: 0.96 });
  const packed = chat;
  post({ type: "loaded", chat: packed, sourceKey, ratios: {}, sizes: attachmentSizes(), hasArchive: !!archive });
  // Persist after the reader is already usable. Only the compact transcript
  // and typed indexes are stored, never another copy of a huge archive.
  void putCachedChat(sourceKey, packed);
}

function query(id: number, text: string, sender: number | null, scope: SearchScope) {
  const matches = search?.query(text, sender, scope) ?? new Int32Array(0);
  post({ type: "query", id, matches }, [matches.buffer]);
}

/**
 * Attachment extraction is scheduled, not fired all at once. Every inflate
 * shares this one thread, so a few 100 MB videos started together used to
 * starve every photo and sticker on screen for minutes. Jobs run smallest
 * first, a few at a time, with only one large file in flight; jobs whose
 * bubble scrolled away are cancelled before they start.
 */
interface Job {
  id: number;
  name: string;
  size: number;
}
const LARGE = 8 * 1024 * 1024;
const SLOTS = 6;
let waiting: Job[] = [];
let running = 0;
let runningLarge = 0;

function media(id: number, name: string) {
  const source = archive;
  if (!source) {
    post({ type: "media", id, error: "no archive" });
    return;
  }
  const size = source.sizeOf(name);
  if (size < 0) {
    post({ type: "media", id, error: "not found" });
    return;
  }
  waiting.push({ id, name, size });
  pump();
}

function cancel(id: number) {
  const at = waiting.findIndex((j) => j.id === id);
  if (at === -1) return;
  waiting.splice(at, 1);
  post({ type: "media", id, error: "cancelled" });
}

function pump() {
  while (running < SLOTS && waiting.length) {
    let pick = -1;
    for (let i = 0; i < waiting.length; i++) {
      const job = waiting[i]!;
      if (job.size >= LARGE && runningLarge > 0) continue;
      if (pick === -1 || job.size < waiting[pick]!.size) pick = i;
    }
    if (pick === -1) return;
    const [job] = waiting.splice(pick, 1);
    if (!job) return;
    const large = job.size >= LARGE;
    running++;
    if (large) runningLarge++;
    void extract(job).finally(() => {
      running--;
      if (large) runningLarge--;
      pump();
    });
  }
}

async function extract({ id, name }: Job) {
  const source = archive;
  if (!source) {
    post({ type: "media", id, error: "no archive" });
    return;
  }
  try {
    const mime = mimeFromFileName(name);
    const blob = await source.readBlob(name, mime);
    if (!blob) post({ type: "media", id, error: "not found" });
    else post({ type: "media", id, blob, mime });
  } catch (e) {
    post({ type: "media", id, error: String(e) });
  }
}

/** Open a sticker pack (a ZIP nested inside the export) and list its stickers. */
async function pack(id: number, name: string) {
  const source = archive;
  if (!source) return post({ type: "pack", id, error: "no archive" });
  try {
    const blob = await source.readBlob(name, "application/zip");
    if (!blob) return post({ type: "pack", id, error: "not found" });
    const head = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
    if (head[0] !== 0x50 || head[1] !== 0x4b) return post({ type: "pack", id, error: "not a pack" });
    const inner = await ExportArchive.open(blob);
    try {
      const stickers: PackSticker[] = [];
      const names = inner.names
        .filter((n) => /\.(webp|png|gif)$/i.test(n))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      // tray/cover icons are PNGs named after the provider; stickers are webp
      const webp = names.filter((n) => /\.webp$/i.test(n));
      for (const n of (webp.length ? webp : names).slice(0, 60)) {
        const b = await inner.readBlob(n, mimeFromFileName(n));
        if (b) stickers.push({ name: n, blob: b });
      }
      post({ type: "pack", id, stickers });
    } finally {
      await inner.close().catch(() => undefined);
    }
  } catch (e) {
    post({ type: "pack", id, error: String(e) });
  }
}

self.onmessage = (e: MessageEvent) => {
  const d = e.data;
  if (d.type === "load") {
    load(d.file).catch((err) =>
      post({ type: "error", message: String(err?.message ?? err), name: err?.name }),
    );
  } else if (d.type === "query") {
    query(d.id, d.text, d.sender, d.scope);
  } else if (d.type === "media") {
    media(d.id, d.name);
  } else if (d.type === "cancel") {
    cancel(d.id);
  } else if (d.type === "pack") {
    void pack(d.id, d.name);
  }
};
