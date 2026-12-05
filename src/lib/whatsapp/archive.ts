import {
  BlobReader,
  BlobWriter,
  TextWriter,
  Uint8ArrayWriter,
  ZipReader,
  configure,
  type FileEntry,
} from "@zip.js/zip.js";

// This module already runs inside our parsing worker. Nested zip.js workers add
// startup overhead and complicate bundling without moving work off another thread.
configure({ useWebWorkers: false });

export type ReadProgress = (read: number, total: number) => void;

/**
 * Random-access view of a WhatsApp export.
 *
 * BlobReader reads byte ranges from the File only when zip.js asks for them.
 * In particular, opening a multi-gigabyte ZIP reads its central directory, not
 * a File#arrayBuffer-sized copy of the whole archive. ZIP64 sizes and offsets
 * are handled by zip.js, so archives over the original 4 GB ZIP limit work too.
 */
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
        // A malformed archive can contain the same path twice. Keep the first,
        // matching how ZIP tools generally expose the archive to a reader.
        if (!entries.has(entry.filename)) entries.set(entry.filename, entry);
      }
      return new ExportArchive(reader, entries);
    } catch (error) {
      await reader.close().catch(() => undefined);
      throw error;
    }
  }

  /** Largest transcript by declared uncompressed size; no other .txt is read. */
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

  async readBytes(name: string): Promise<Uint8Array<ArrayBuffer> | null> {
    const entry = this.entries.get(name);
    if (!entry) return null;
    return entry.getData(new Uint8ArrayWriter());
  }

  /** Decompress one attachment into a Blob, without a whole-archive byte copy. */
  async readBlob(name: string, mime: string): Promise<Blob | null> {
    const entry = this.entries.get(name);
    if (!entry) return null;
    return entry.getData(new BlobWriter(mime));
  }

  async close(): Promise<void> {
    await this.reader.close();
  }
}
