import {
  BlobReader,
  BlobWriter,
  TextWriter,
  Uint8ArrayWriter,
  ZipReader,
  configure,
  type FileEntry,
} from "@zip.js/zip.js";

// Nested zip.js workers add overhead inside our parsing worker.
configure({ useWebWorkers: false });

export type ReadProgress = (read: number, total: number) => void;
export type TextChunk = (text: string) => void;

/** Random-access, ZIP64-compatible view of a WhatsApp export. */
export class ExportArchive {
  private reader: ZipReader<Blob>;
  private entries: Map<string, FileEntry>;
  readonly names: string[];

  private constructor(reader: ZipReader<Blob>, entries: Map<string, FileEntry>) {
    this.reader = reader;
    this.entries = entries;
    this.names = [...entries.keys()];
  }

  static async open(file: Blob): Promise<ExportArchive> {
    const reader = new ZipReader(new BlobReader(file));
    try {
      const entries = new Map<string, FileEntry>();
      for (const entry of await reader.getEntries()) {
        if (
          entry.directory ||
          entry.filename.startsWith("__MACOSX") ||
          entry.filename.endsWith("/")
        ) {
          continue;
        }
        if (!entries.has(entry.filename)) entries.set(entry.filename, entry);
      }
      return new ExportArchive(reader, entries);
    } catch (error) {
      await reader.close().catch(() => undefined);
      throw error;
    }
  }

  largestTextEntry(): string | null {
    let best: string | null = null;
    let bestSize = -1;
    for (const [name, entry] of this.entries) {
      if (/\.txt$/i.test(name) && entry.uncompressedSize > bestSize) {
        best = name;
        bestSize = entry.uncompressedSize;
      }
    }
    return best;
  }

  async readText(name: string, onprogress?: ReadProgress): Promise<string> {
    const entry = this.entries.get(name);
    if (!entry) throw new Error("The chat transcript is no longer available in this ZIP.");
    return entry.getData(new TextWriter(), { ...(onprogress ? { onprogress } : {}) });
  }

  /**
   * Decode a transcript incrementally. zip.js inflates into a WritableStream,
   * so neither the compressed entry nor its complete decoded string is ever
   * materialized. Multi-byte UTF-8 characters crossing chunks stay intact.
   */
  async streamText(name: string, onchunk: TextChunk, onprogress?: ReadProgress): Promise<void> {
    const entry = this.entries.get(name);
    if (!entry) throw new Error("The chat transcript is no longer available in this ZIP.");
    const decoder = new TextDecoder();
    const writable = new WritableStream<Uint8Array>({
      write: (chunk) => {
        const text = decoder.decode(chunk, { stream: true });
        if (text) onchunk(text);
      },
    });
    await entry.getData(writable, { ...(onprogress ? { onprogress } : {}) });
    const tail = decoder.decode();
    if (tail) onchunk(tail);
  }

  /** Uncompressed size of an entry, or -1 when it is not in the archive. */
  sizeOf(name: string): number {
    return this.entries.get(name)?.uncompressedSize ?? -1;
  }

  async readBytes(name: string): Promise<Uint8Array<ArrayBuffer> | null> {
    const entry = this.entries.get(name);
    if (!entry) return null;
    return entry.getData(new Uint8ArrayWriter());
  }

  async readBlob(name: string, mime: string): Promise<Blob | null> {
    const entry = this.entries.get(name);
    if (!entry) return null;
    return entry.getData(new BlobWriter(mime));
  }

  async close(): Promise<void> {
    await this.reader.close();
  }
}

/** Same incremental decoder for a bare .txt File or a Blob in tests. */
export async function streamBlobText(
  blob: Blob,
  onchunk: TextChunk,
  onprogress?: ReadProgress,
): Promise<void> {
  const reader = blob.stream().getReader();
  const decoder = new TextDecoder();
  let read = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      read += value.byteLength;
      const text = decoder.decode(value, { stream: true });
      if (text) onchunk(text);
      onprogress?.(read, blob.size);
    }
    const tail = decoder.decode();
    if (tail) onchunk(tail);
  } finally {
    reader.releaseLock();
  }
}
