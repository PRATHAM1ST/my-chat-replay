export type MsgKind =
  "text" | "image" | "video" | "audio" | "sticker" | "document" | "call" | "system";

export interface Msg {
  /** index in the full message array */
  i: number;
  /** epoch ms */
  ts: number;
  /** index into `senders`, -1 for system messages */
  s: number;
  text: string;
  /** attachment file name inside the zip, when resolvable */
  file?: string;
  /** file name mentioned in the transcript but not present in the archive */
  label?: string;
  /** WhatsApp appended "<This message was edited>" */
  edited?: boolean;
  kind: MsgKind;
}

export const KINDS: MsgKind[] = [
  "text",
  "image",
  "video",
  "audio",
  "sticker",
  "document",
  "call",
  "system",
];

export const KIND_ID: Record<MsgKind, number> = {
  text: 0,
  image: 1,
  video: 2,
  audio: 3,
  sticker: 4,
  document: 5,
  call: 6,
  system: 7,
};

export const FLAG_EDITED = 1;

/**
 * Columnar transcript storage. Text lives once in a single arena; every other
 * field is a typed numeric column. Unlike an array of message objects this has
 * no per-message object header and can be cloned or persisted without a graph
 * walk through hundreds of thousands of objects.
 */
export interface PackedMessages {
  timestamps: Float64Array;
  /** Local YYYYMMDD keys, precomputed so virtual sizing never creates Dates. */
  dayKeys: Int32Array;
  senders: Int16Array;
  kinds: Uint8Array;
  flags: Uint8Array;
  fileIds: Int32Array;
  labelIds: Int32Array;
  /** UTF-16 start offsets into `text`, with one final end offset */
  offsets: Uint32Array;
  /** Initial virtual row heights, calculated off the main thread. */
  estimatedHeights: Float32Array;
  text: string;
  fileTable: string[];
  labelTable: string[];
}

/** Lazy, bounded object view over the packed columns. */
export interface MessageStore {
  /** Lazy numeric access retained for small utilities and tests. */
  readonly [index: number]: Msg | undefined;
  readonly length: number;
  readonly pack: PackedMessages;
  get(index: number): Msg | undefined;
  /** Reused synchronous view for size estimation; never retained by callers. */
  peek(index: number): Msg | undefined;
  senderAt(index: number): number;
  kindAt(index: number): MsgKind;
  textAt(index: number): string;
  timestampAt(index: number): number;
  dayKeyAt(index: number): number;
  estimatedHeightAt(index: number): number;
  map<T>(callback: (message: Msg, index: number) => T): T[];
  [Symbol.iterator](): Iterator<Msg>;
}

export interface SearchData {
  /** Four 32-bit Bloom-filter words per message. */
  bloom: Uint32Array;
  links: Uint8Array;
}

export interface ChatMetadata {
  senders: string[];
  counts: number[];
  chatName: string;
  mediaCount: number;
  missingCount: number;
  meIndex: number;
  hour12: boolean;
  mediaIndices: Int32Array;
  documentIndices: Int32Array;
  audioIndices: Int32Array;
}

export interface PackedChat extends ChatMetadata {
  version: 1;
  messages: PackedMessages;
  search: SearchData;
}

export interface ParsedChat extends ChatMetadata {
  messages: MessageStore;
  search: SearchData;
  /** Content fingerprint used by the persistent local index. */
  sourceKey?: string;
  /**
   * Attachments the transcript names by file but the archive does not carry.
   * WhatsApp's "include media" export stops adding files at its size ceiling.
   */
}

/** The chips in the search drawer, mirroring WhatsApp's own filter row. */
export type SearchScope = "all" | "photos" | "videos" | "links" | "docs" | "audio";

export interface QueryFilters {
  text: string;
  sender: number | null;
  scope: SearchScope;
}

export const MEDIA_KINDS: MsgKind[] = ["image", "video", "audio", "sticker", "document"];

export const SCOPE_KINDS: Record<Exclude<SearchScope, "all" | "links">, MsgKind[]> = {
  photos: ["image", "sticker"],
  videos: ["video"],
  docs: ["document"],
  audio: ["audio"],
};

export const LINK_RE = /(https?:\/\/[^\s<>()]+|www\.[^\s<>()]+)/gi;

export function packedTextAt(messages: PackedMessages, index: number): string {
  if (index < 0 || index >= messages.timestamps.length) return "";
  return messages.text.slice(messages.offsets[index] ?? 0, messages.offsets[index + 1] ?? 0);
}

export function kindFromFileName(name: string): MsgKind {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  if (ext === "webp") return "sticker";
  if (["jpg", "jpeg", "png", "gif", "bmp", "heic", "avif"].includes(ext)) return "image";
  if (["mp4", "mov", "3gp", "mkv", "webm", "avi"].includes(ext)) return "video";
  if (["opus", "mp3", "m4a", "ogg", "wav", "aac", "amr"].includes(ext)) return "audio";
  return "document";
}

export function mimeFromFileName(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    gif: "image/gif",
    webp: "image/webp",
    heic: "image/heic",
    avif: "image/avif",
    bmp: "image/bmp",
    mp4: "video/mp4",
    mov: "video/quicktime",
    "3gp": "video/3gpp",
    mkv: "video/x-matroska",
    webm: "video/webm",
    opus: "audio/ogg",
    ogg: "audio/ogg",
    mp3: "audio/mpeg",
    m4a: "audio/mp4",
    wav: "audio/wav",
    aac: "audio/aac",
    amr: "audio/amr",
    pdf: "application/pdf",
    bin: "application/octet-stream",
  };
  return map[ext] ?? "application/octet-stream";
}

/** WhatsApp sticker-pack shares: a nested ZIP of .webp stickers, sometimes named .enc. */
export function isStickerPack(name: string | undefined): boolean {
  if (!name) return false;
  const base = name.split("/").pop() ?? name;
  return /^STK_PK-.*\.(zip|enc)$/i.test(base) || /\.(wastickers|enc)$/i.test(base);
}

export function isVCard(name: string | undefined): boolean {
  return !!name && /\.vcf$/i.test(name);
}

export interface PackSticker {
  name: string;
  blob: Blob;
}
