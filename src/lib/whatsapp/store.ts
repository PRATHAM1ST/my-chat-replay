import {
  FLAG_EDITED,
  KINDS,
  KIND_ID,
  packedTextAt,
  type ChatMetadata,
  type MessageStore,
  type Msg,
  type MsgKind,
  type PackedChat,
  type PackedMessages,
  type ParsedChat,
  type SearchData,
} from "./types";
import { buildSearchData } from "./search";
import { estimateRow } from "./layout";

/** Number of materialized rows retained for virtualized rendering. */
const ROW_CACHE = 768;

/**
 * Bounded lazy view of a packed transcript. Scrolling and search hydrate only
 * the rows they actually paint; old row objects are dropped instead of keeping
 * a second, object-shaped copy of the entire chat alive.
 */
export class PackedMessageStore implements MessageStore {
  readonly [index: number]: Msg | undefined;
  readonly pack: PackedMessages;
  private rows = new Map<number, Msg>();
  private scratch: Msg = { i: -1, ts: 0, s: -1, text: "", kind: "text" };

  constructor(pack: PackedMessages) {
    this.pack = pack;
    return new Proxy(this, {
      get: (target, property, receiver) => {
        if (typeof property === "string" && /^(0|[1-9]\d*)$/.test(property)) {
          return target.get(Number(property));
        }
        return Reflect.get(target, property, receiver);
      },
    });
  }

  get length() {
    return this.pack.timestamps.length;
  }

  /** Introspection for the cache-bound regression test; no row allocation. */
  rowsSizeForTest() {
    return this.rows.size;
  }

  textAt(index: number) {
    return packedTextAt(this.pack, index);
  }

  senderAt(index: number) {
    return this.pack.senders[index] ?? -1;
  }

  kindAt(index: number): MsgKind {
    return KINDS[this.pack.kinds[index] ?? 0] ?? "text";
  }

  peek(index: number): Msg | undefined {
    if (index < 0 || index >= this.length) return undefined;
    const row = this.scratch;
    const fileId = this.pack.fileIds[index] ?? -1;
    const labelId = this.pack.labelIds[index] ?? -1;
    row.i = index;
    row.ts = this.timestampAt(index);
    row.s = this.senderAt(index);
    row.text = this.textAt(index);
    row.kind = this.kindAt(index);
    const file = fileId >= 0 ? this.pack.fileTable[fileId] : undefined;
    const label = labelId >= 0 ? this.pack.labelTable[labelId] : undefined;
    if (file !== undefined) row.file = file;
    else delete row.file;
    if (label !== undefined) row.label = label;
    else delete row.label;
    if ((this.pack.flags[index] ?? 0) & FLAG_EDITED) row.edited = true;
    else delete row.edited;
    return row;
  }

  timestampAt(index: number) {
    return this.pack.timestamps[index] ?? 0;
  }

  dayKeyAt(index: number) {
    const known = this.pack.dayKeys?.[index];
    if (known) return known;
    const date = new Date(this.timestampAt(index));
    return date.getFullYear() * 10000 + (date.getMonth() + 1) * 100 + date.getDate();
  }

  estimatedHeightAt(index: number) {
    return this.pack.estimatedHeights[index] ?? 64;
  }

  map<T>(callback: (message: Msg, index: number) => T): T[] {
    const out: T[] = [];
    for (let i = 0; i < this.length; i++) out.push(callback(this.get(i)!, i));
    return out;
  }

  *[Symbol.iterator](): Iterator<Msg> {
    for (let i = 0; i < this.length; i++) yield this.get(i)!;
  }

  get(index: number): Msg | undefined {
    if (index < 0 || index >= this.length) return undefined;
    const hit = this.rows.get(index);
    if (hit) {
      // Map insertion order is the LRU order.
      this.rows.delete(index);
      this.rows.set(index, hit);
      return hit;
    }
    const kind = KINDS[this.pack.kinds[index] ?? 0] ?? "text";
    const fileId = this.pack.fileIds[index] ?? -1;
    const labelId = this.pack.labelIds[index] ?? -1;
    const file = fileId >= 0 ? this.pack.fileTable[fileId] : undefined;
    const label = labelId >= 0 ? this.pack.labelTable[labelId] : undefined;
    const row: Msg = {
      i: index,
      ts: this.pack.timestamps[index] ?? 0,
      s: this.pack.senders[index] ?? -1,
      text: this.textAt(index),
      kind,
      ...(file !== undefined ? { file } : {}),
      ...(label !== undefined ? { label } : {}),
      ...((this.pack.flags[index] ?? 0) & FLAG_EDITED ? { edited: true } : {}),
    };
    this.rows.set(index, row);
    if (this.rows.size > ROW_CACHE) {
      const oldest = this.rows.keys().next().value as number | undefined;
      if (oldest !== undefined) this.rows.delete(oldest);
    }
    return row;
  }
}

/** Amortized typed columns used by the streaming parser. */
export class MessageBuilder {
  private count = 0;
  private capacity = 1024;
  private timestamps = new Float64Array(this.capacity);
  private dayKeys = new Int32Array(this.capacity);
  private senders = new Int16Array(this.capacity);
  private kinds = new Uint8Array(this.capacity);
  private flags = new Uint8Array(this.capacity);
  private fileIds = new Int32Array(this.capacity).fill(-1);
  private labelIds = new Int32Array(this.capacity).fill(-1);
  private offsets = new Uint32Array(this.capacity + 1);
  private text = "";
  private fileTable: string[] = [];
  private labelTable: string[] = [];
  private fileLookup = new Map<string, number>();
  private labelLookup = new Map<string, number>();

  get length() {
    return this.count;
  }

  private grow() {
    const capacity = this.capacity * 2;
    const timestamps = new Float64Array(capacity);
    timestamps.set(this.timestamps);
    this.timestamps = timestamps;
    const dayKeys = new Int32Array(capacity);
    dayKeys.set(this.dayKeys);
    this.dayKeys = dayKeys;
    const senders = new Int16Array(capacity);
    senders.set(this.senders);
    this.senders = senders;
    const kinds = new Uint8Array(capacity);
    kinds.set(this.kinds);
    this.kinds = kinds;
    const flags = new Uint8Array(capacity);
    flags.set(this.flags);
    this.flags = flags;
    const fileIds = new Int32Array(capacity).fill(-1);
    fileIds.set(this.fileIds);
    this.fileIds = fileIds;
    const labelIds = new Int32Array(capacity).fill(-1);
    labelIds.set(this.labelIds);
    this.labelIds = labelIds;
    const offsets = new Uint32Array(capacity + 1);
    offsets.set(this.offsets);
    this.offsets = offsets;
    this.capacity = capacity;
  }

  private intern(value: string | undefined, table: string[], lookup: Map<string, number>) {
    if (!value) return -1;
    const hit = lookup.get(value);
    if (hit !== undefined) return hit;
    const id = table.length;
    table.push(value);
    lookup.set(value, id);
    return id;
  }

  push(input: {
    ts: number;
    sender: number;
    text: string;
    kind: MsgKind;
    file?: string;
    label?: string;
    edited?: boolean;
  }) {
    if (this.count === this.capacity) this.grow();
    const i = this.count++;
    this.timestamps[i] = input.ts;
    const date = new Date(input.ts);
    this.dayKeys[i] = date.getFullYear() * 10000 + (date.getMonth() + 1) * 100 + date.getDate();
    this.senders[i] = input.sender;
    this.kinds[i] = KIND_ID[input.kind];
    this.flags[i] = input.edited ? FLAG_EDITED : 0;
    this.fileIds[i] = this.intern(input.file, this.fileTable, this.fileLookup);
    this.labelIds[i] = this.intern(input.label, this.labelTable, this.labelLookup);
    this.text += input.text;
    if (this.text.length > 0xffffffff) throw new Error("This transcript is too large to index.");
    this.offsets[i + 1] = this.text.length;
  }

  retimestamp(index: number, ts: number) {
    if (index < 0 || index >= this.count) return;
    this.timestamps[index] = ts;
    const date = new Date(ts);
    this.dayKeys[index] = date.getFullYear() * 10000 + (date.getMonth() + 1) * 100 + date.getDate();
  }

  finish(): PackedMessages {
    return {
      timestamps: this.timestamps.slice(0, this.count),
      dayKeys: this.dayKeys.slice(0, this.count),
      senders: this.senders.slice(0, this.count),
      kinds: this.kinds.slice(0, this.count),
      flags: this.flags.slice(0, this.count),
      fileIds: this.fileIds.slice(0, this.count),
      labelIds: this.labelIds.slice(0, this.count),
      offsets: this.offsets.slice(0, this.count + 1),
      estimatedHeights: new Float32Array(0),
      text: this.text,
      fileTable: this.fileTable,
      labelTable: this.labelTable,
    };
  }
}

function indicesOfKind(
  messages: PackedMessages,
  accepted: ReadonlySet<number>,
  requireFile: boolean,
) {
  const out: number[] = [];
  for (let i = 0; i < messages.timestamps.length; i++) {
    if (
      accepted.has(messages.kinds[i] ?? 0) &&
      (!requireFile || (messages.fileIds[i] ?? -1) >= 0)
    ) {
      out.push(i);
    }
  }
  return new Int32Array(out);
}

function buildEstimatedHeights(
  messages: PackedMessages,
  metadata: Omit<ChatMetadata, "mediaIndices" | "documentIndices" | "audioIndices">,
) {
  const count = messages.timestamps.length;
  const heights = new Float32Array(count);
  const group = metadata.senders.length > 2;
  const scratch = new PackedMessageStore(messages);
  for (let i = 0; i < count; i++) {
    const msg = scratch.peek(i)!;
    const newDay = i === 0 || scratch.dayKeyAt(i - 1) !== scratch.dayKeyAt(i);
    const sender = scratch.senderAt(i);
    const prevSender = i > 0 ? scratch.senderAt(i - 1) : -1;
    heights[i] = estimateRow(msg, {
      newDay,
      showName: group && sender >= 0 && (newDay || prevSender !== sender),
      cpl: 46,
      quoted: false,
      reacted: false,
      grouped: msg.kind !== "system" && (i === 0 || prevSender !== sender),
      outgoing: false,
      starred: false,
      time: undefined,
      pane: 0,
    });
  }
  return heights;
}

export function makePackedChat(
  messages: PackedMessages,
  metadata: Omit<ChatMetadata, "mediaIndices" | "documentIndices" | "audioIndices">,
  search?: SearchData,
): PackedChat {
  messages.estimatedHeights = buildEstimatedHeights(messages, metadata);
  return {
    version: 1,
    messages,
    ...metadata,
    mediaIndices: indicesOfKind(
      messages,
      new Set([KIND_ID.image, KIND_ID.video, KIND_ID.sticker]),
      true,
    ),
    documentIndices: indicesOfKind(messages, new Set([KIND_ID.document]), false),
    audioIndices: indicesOfKind(messages, new Set([KIND_ID.audio]), false),
    search: search ?? buildSearchData(messages),
  };
}

export function hydrateChat(packed: PackedChat): ParsedChat {
  return {
    senders: packed.senders,
    counts: packed.counts,
    chatName: packed.chatName,
    mediaCount: packed.mediaCount,
    missingCount: packed.missingCount,
    meIndex: packed.meIndex,
    hour12: packed.hour12,
    mediaIndices: packed.mediaIndices,
    documentIndices: packed.documentIndices,
    audioIndices: packed.audioIndices,
    messages: new PackedMessageStore(packed.messages),
    search: packed.search,
  };
}

export function packChat(chat: ParsedChat): PackedChat {
  return {
    version: 1,
    senders: chat.senders,
    counts: chat.counts,
    chatName: chat.chatName,
    mediaCount: chat.mediaCount,
    missingCount: chat.missingCount,
    meIndex: chat.meIndex,
    hour12: chat.hour12,
    mediaIndices: chat.mediaIndices,
    documentIndices: chat.documentIndices,
    audioIndices: chat.audioIndices,
    messages: chat.messages.pack,
    search: chat.search,
  };
}
