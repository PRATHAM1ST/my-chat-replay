/// <reference lib="webworker" />
import { ExportArchive } from "./archive";
import { parseChat } from "./parse";
import {
  LINK_RE,
  SCOPE_KINDS,
  mimeFromFileName,
  type Msg,
  type MsgKind,
  type SearchScope,
} from "./types";

let archive: ExportArchive | null = null;
let messages: Msg[] = [];
let haystack: string[] = [];
/** message indices that contain at least one URL — precomputed once */
let linkFlags: Uint8Array = new Uint8Array(0);

/**
 * Extracted attachments are cached in the worker so scrolling back over media
 * never re-inflates it. Blobs are structured-cloned to the main thread without
 * copying their bytes, and the cache stays bounded by total size, not entries.
 */
const MEDIA_CACHE_BYTES = 48 * 1024 * 1024;
const mediaCache = new Map<string, Blob>();
let mediaCacheBytes = 0;

function post(msg: unknown, transfer?: Transferable[]) {
  (self as unknown as DedicatedWorkerGlobalScope).postMessage(msg, transfer ?? []);
}

function chatNameFromTxt(name: string) {
  const base = (name.split("/").pop() ?? name).replace(/\.txt$/i, "");
  const m = /WhatsApp Chat (?:with|-)\s*(.+)/i.exec(base);
  return m?.[1] ? m[1].trim() : base === "_chat" ? "Chat" : base;
}

async function reset() {
  mediaCache.clear();
  mediaCacheBytes = 0;
  // The previous chat's archive has to go with it. Leaving it behind lets a
  // bare .txt opened afterwards resolve attachments out of the chat before it
  // — the same file names recur across exports, so it would even find some.
  const previous = archive;
  archive = null;
  await previous?.close().catch(() => undefined);
}

async function load(file: File) {
  await reset();
  post({ type: "progress", phase: "Reading file", pct: 0.05 });

  let text = "";
  let names: string[] = [];
  let chatName = file.name.replace(/\.(zip|txt)$/i, "");

  if (/\.txt$/i.test(file.name)) {
    text = await file.text();
    chatName = chatNameFromTxt(file.name);
  } else {
    post({ type: "progress", phase: "Reading archive", pct: 0.12 });
    // Only the ZIP directory is read here. The 5+ GB of attachments remain in
    // the File on disk until an individual bubble actually needs one.
    archive = await ExportArchive.open(file);
    names = archive.names;
    const best = archive.largestTextEntry();
    if (!best) throw new Error("No chat .txt file found inside the zip.");
    text = await archive.readText(best, (read, total) => {
      post({
        type: "progress",
        phase: "Reading transcript",
        pct: 0.12 + (read / Math.max(1, total)) * 0.23,
      });
    });
    chatName = chatNameFromTxt(best);
  }

  post({ type: "progress", phase: "Parsing messages", pct: 0.4 });
  const parsed = parseChat(text, {
    fileNames: names,
    chatName,
    onProgress: (p) => post({ type: "progress", phase: "Parsing messages", pct: 0.4 + p * 0.45 }),
  });

  // Read every referenced picture's dimensions from its file header now, so
  // the transcript is laid out right the first time — no bubble ever resizes
  // when an image finishes decoding. One file is inflated at a time (WhatsApp
  // stores JPEGs uncompressed, so this is close to a memcpy) and the bytes are
  // dropped immediately; a huge archive caps the pass rather than stalling.
  post({ type: "progress", phase: "Measuring pictures", pct: 0.88 });
  const ratios: Record<string, { w: number; h: number }> = {};
  if (archive) {
    const wanted: string[] = [];
    for (const m of parsed.messages) {
      if (m.file && m.kind === "image" && /\.(jpe?g|png|gif)$/i.test(m.file)) wanted.push(m.file);
      if (wanted.length >= 500) break;
    }
    for (const name of wanted) {
      try {
        const one = await archive.readBytes(name);
        const dim = one && imageSize(one);
        if (dim) ratios[name] = dim;
      } catch {
        /* an unreadable picture just measures on decode, as before */
      }
    }
  }

  post({ type: "progress", phase: "Indexing", pct: 0.9 });
  messages = parsed.messages;
  haystack = new Array(messages.length);
  linkFlags = new Uint8Array(messages.length);
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m) continue;
    haystack[i] = m.text.toLowerCase();
    LINK_RE.lastIndex = 0;
    if (m.text.length > 3 && LINK_RE.test(m.text)) linkFlags[i] = 1;
  }

  post({ type: "loaded", chat: parsed, ratios, hasArchive: !!archive });
}

/** Width and height straight from a JPEG/PNG/GIF header, no decode. */
function imageSize(b: Uint8Array): { w: number; h: number } | null {
  if (b.length > 24 && b[0] === 0x89 && b[1] === 0x50) {
    // PNG: IHDR is always the first chunk
    const dv = new DataView(b.buffer, b.byteOffset);
    return { w: dv.getUint32(16), h: dv.getUint32(20) };
  }
  if (b.length > 10 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) {
    // GIF: logical screen descriptor
    return { w: b[6]! | (b[7]! << 8), h: b[8]! | (b[9]! << 8) };
  }
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    // JPEG: walk the markers to the first start-of-frame
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) {
        i++;
        continue;
      }
      const m = b[i + 1]!;
      if (m === 0xff) {
        i++;
        continue;
      }
      if (m === 0xd8 || (m >= 0xd0 && m <= 0xd9) || m === 0x01) {
        i += 2;
        continue;
      }
      const isSOF = m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;
      if (isSOF) return { w: (b[i + 7]! << 8) | b[i + 8]!, h: (b[i + 5]! << 8) | b[i + 6]! };
      i += 2 + ((b[i + 2]! << 8) | b[i + 3]!);
    }
  }
  return null;
}

function scopeMatches(kind: MsgKind, index: number, scope: SearchScope) {
  if (scope === "all") return true;
  if (scope === "links") return linkFlags[index] === 1;
  return (SCOPE_KINDS[scope] ?? []).includes(kind);
}

/**
 * Search never filters the transcript — WhatsApp keeps the conversation intact
 * and lists hits in a side panel — so this only returns the matching indices.
 */
function query(id: number, text: string, sender: number | null, scope: SearchScope) {
  const q = text.trim().toLowerCase();
  const active = q.length > 0 || sender !== null || scope !== "all";
  if (!active) {
    const empty = new Int32Array(0);
    post({ type: "query", id, matches: empty }, [empty.buffer]);
    return;
  }

  const matches: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || m.kind === "system") continue;
    if (sender !== null && m.s !== sender) continue;
    if (!scopeMatches(m.kind, i, scope)) continue;
    if (q && !(haystack[i] ?? "").includes(q)) continue;
    matches.push(i);
  }
  const mt = new Int32Array(matches);
  post({ type: "query", id, matches: mt }, [mt.buffer]);
}

function remember(name: string, blob: Blob) {
  if (blob.size > MEDIA_CACHE_BYTES / 3) return;
  mediaCache.set(name, blob);
  mediaCacheBytes += blob.size;
  while (mediaCacheBytes > MEDIA_CACHE_BYTES) {
    const oldest = mediaCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    mediaCacheBytes -= mediaCache.get(oldest)?.size ?? 0;
    mediaCache.delete(oldest);
  }
}

async function media(id: number, name: string) {
  const cached = mediaCache.get(name);
  if (cached) {
    // Refresh recency. Blobs structured-clone by reference, so this does not
    // duplicate the attachment in the worker and on the main thread.
    mediaCache.delete(name);
    mediaCache.set(name, cached);
    post({ type: "media", id, blob: cached, mime: mimeFromFileName(name) });
    return;
  }
  const source = archive;
  if (!source) {
    post({ type: "media", id, error: "no archive" });
    return;
  }
  try {
    const mime = mimeFromFileName(name);
    const blob = await source.readBlob(name, mime);
    if (!blob) {
      post({ type: "media", id, error: "not found" });
      return;
    }
    // A newly opened chat replaces the archive. Never put its predecessor's
    // attachment into the new chat's cache if an old read settles late.
    if (source !== archive) return;
    remember(name, blob);
    post({ type: "media", id, blob, mime });
  } catch (e) {
    post({ type: "media", id, error: String(e) });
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
    void media(d.id, d.name);
  }
};
