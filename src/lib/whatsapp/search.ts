import {
  KINDS,
  KIND_ID,
  LINK_RE,
  SCOPE_KINDS,
  packedTextAt,
  type MsgKind,
  type PackedChat,
  type PackedMessages,
  type SearchData,
  type SearchScope,
} from "./types";

const WORDS = 4;
const BITS = WORDS * 32;

/** FNV-1a followed by an avalanche, over one UTF-16 trigram. */
function trigramHash(a: number, b: number, c: number) {
  let h = 0x811c9dc5;
  for (const code of [a, b, c]) {
    h ^= code & 0xff;
    h = Math.imul(h, 0x01000193);
    h ^= code >>> 8;
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d);
  h ^= h >>> 15;
  h = Math.imul(h, 0x846ca68b);
  return (h ^ (h >>> 16)) >>> 0;
}

function positions(a: number, b: number, c: number, target: Uint32Array) {
  const h = trigramHash(a, b, c);
  const first = h % BITS;
  const second = (Math.imul(h, 0x9e3779b1) >>> 0) % BITS;
  target[first >>> 5] = (target[first >>> 5] ?? 0) | (1 << (first & 31));
  target[second >>> 5] = (target[second >>> 5] ?? 0) | (1 << (second & 31));
}

function addText(bloom: Uint32Array, message: number, lower: string) {
  if (lower.length < 3) return;
  const masks = new Uint32Array(WORDS);
  for (let i = 0; i <= lower.length - 3; i++) {
    positions(lower.charCodeAt(i), lower.charCodeAt(i + 1), lower.charCodeAt(i + 2), masks);
  }
  const at = message * WORDS;
  for (let w = 0; w < WORDS; w++) bloom[at + w] = (bloom[at + w] ?? 0) | (masks[w] ?? 0);
}

export function buildSearchData(messages: PackedMessages): SearchData {
  const count = messages.timestamps.length;
  const bloom = new Uint32Array(count * WORDS);
  const links = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    const text = packedTextAt(messages, i);
    addText(bloom, i, text.toLowerCase());
    LINK_RE.lastIndex = 0;
    if (text.length > 3 && LINK_RE.test(text)) links[i] = 1;
  }
  return { bloom, links };
}

function queryMask(query: string): Uint32Array | null {
  if (query.length < 3) return null;
  const mask = new Uint32Array(WORDS);
  for (let i = 0; i <= query.length - 3; i++) {
    positions(query.charCodeAt(i), query.charCodeAt(i + 1), query.charCodeAt(i + 2), mask);
  }
  return mask;
}

function mayContain(bloom: Uint32Array, index: number, mask: Uint32Array) {
  const at = index * WORDS;
  for (let w = 0; w < WORDS; w++) {
    if (((bloom[at + w] ?? 0) & (mask[w] ?? 0)) !== (mask[w] ?? 0)) return false;
  }
  return true;
}

function scopeMatches(kind: MsgKind, hasLink: boolean, scope: SearchScope) {
  if (scope === "all") return true;
  if (scope === "links") return hasLink;
  return (SCOPE_KINDS[scope] ?? []).includes(kind);
}

/**
 * Typed inverted candidate lists plus per-message Bloom filters. Candidate
 * lists avoid scanning other participants/media types; the 128-bit filter
 * rejects nearly every non-match before any string is lowercased or searched.
 * It can produce false positives, never false negatives, so exact substring
 * matching still decides the final result.
 */
export class ChatSearch {
  private chat: PackedChat;
  private senderBuckets = new Map<number, Int32Array>();
  private kindBuckets = new Map<number, Int32Array>();
  private scopeCache = new Map<SearchScope, Int32Array>();
  private linkBucket: Int32Array;

  constructor(chat: PackedChat) {
    this.chat = chat;
    const senders = new Map<number, number[]>();
    const kinds = new Map<number, number[]>();
    const links: number[] = [];
    const { messages } = chat;
    for (let i = 0; i < messages.timestamps.length; i++) {
      const sender = messages.senders[i] ?? -1;
      const kind = messages.kinds[i] ?? KIND_ID.text;
      if (kind === KIND_ID.system) continue;
      const bySender = senders.get(sender) ?? [];
      bySender.push(i);
      senders.set(sender, bySender);
      const byKind = kinds.get(kind) ?? [];
      byKind.push(i);
      kinds.set(kind, byKind);
      if (chat.search.links[i]) links.push(i);
    }
    for (const [key, value] of senders) this.senderBuckets.set(key, new Int32Array(value));
    for (const [key, value] of kinds) this.kindBuckets.set(key, new Int32Array(value));
    this.linkBucket = new Int32Array(links);
  }

  private scopeBucket(scope: SearchScope): Int32Array | null {
    if (scope === "all") return null;
    const cached = this.scopeCache.get(scope);
    if (cached) return cached;
    let bucket: Int32Array;
    if (scope === "links") {
      bucket = this.linkBucket;
    } else {
      const kinds = SCOPE_KINDS[scope] ?? [];
      const only = kinds[0];
      if (kinds.length === 1 && only) {
        bucket = this.kindBuckets.get(KIND_ID[only]) ?? new Int32Array(0);
      } else {
        const merged: number[] = [];
        for (const kind of kinds) {
          const kindBucket = this.kindBuckets.get(KIND_ID[kind]);
          if (kindBucket) for (const i of kindBucket) merged.push(i);
        }
        merged.sort((a, b) => a - b);
        bucket = new Int32Array(merged);
      }
    }
    this.scopeCache.set(scope, bucket);
    return bucket;
  }

  query(text: string, sender: number | null, scope: SearchScope): Int32Array {
    const q = text.trim().toLowerCase();
    const active = q.length > 0 || sender !== null || scope !== "all";
    if (!active) return new Int32Array(0);

    const byScope = this.scopeBucket(scope);
    const bySender = sender === null ? null : (this.senderBuckets.get(sender) ?? new Int32Array(0));
    const candidates =
      byScope && bySender
        ? byScope.length <= bySender.length
          ? byScope
          : bySender
        : (byScope ?? bySender);
    // A single filter is already an exact ordered result column. Slice before
    // returning because the worker transfers the result buffer to the UI.
    if (!q && sender === null && scope !== "all") return (byScope ?? new Int32Array(0)).slice();
    if (!q && sender !== null && scope === "all") return (bySender ?? new Int32Array(0)).slice();

    const mask = queryMask(q);
    const { messages, search } = this.chat;
    const matches: number[] = [];

    const visit = (i: number) => {
      const kindId = messages.kinds[i] ?? KIND_ID.text;
      if (kindId === KIND_ID.system) return;
      if (sender !== null && messages.senders[i] !== sender) return;
      const kind = KINDS[kindId] ?? "text";
      if (!scopeMatches(kind, search.links[i] === 1, scope)) return;
      if (!q) {
        matches.push(i);
        return;
      }
      if (mask && !mayContain(search.bloom, i, mask)) return;
      if (packedTextAt(messages, i).toLowerCase().includes(q)) matches.push(i);
    };

    if (candidates) for (const i of candidates) visit(i);
    else for (let i = 0; i < messages.timestamps.length; i++) visit(i);
    return new Int32Array(matches);
  }
}
