import { test } from "node:test";
import assert from "node:assert/strict";
import { BlobWriter, TextReader, Uint8ArrayReader, ZipWriter } from "@zip.js/zip.js";
import { ExportArchive } from "../src/lib/whatsapp/archive";

const CHAT = "12/03/2024, 14:22 - Ann: large export works";

test("reads the transcript and one attachment without extracting the archive", async () => {
  const writer = new ZipWriter(new BlobWriter("application/zip"));
  await writer.add("_chat.txt", new TextReader(CHAT));
  await writer.add("IMG-0001.jpg", new Uint8ArrayReader(new Uint8Array([1, 2, 3, 4])));
  const archive = await ExportArchive.open(await writer.close());
  try {
    assert.equal(archive.largestTextEntry(), "_chat.txt");
    assert.equal(await archive.readText("_chat.txt"), CHAT);
    let streamed = "";
    await archive.streamText("_chat.txt", (chunk) => (streamed += chunk));
    assert.equal(streamed, CHAT);
    const image = await archive.readBlob("IMG-0001.jpg", "image/jpeg");
    assert.equal(image?.size, 4);
    assert.deepEqual(new Uint8Array(await image!.arrayBuffer()), new Uint8Array([1, 2, 3, 4]));
  } finally {
    await archive.close();
  }
});

test("opens a sparse ZIP64 archive larger than 5 GB without buffering it", async () => {
  // This Blob serves only byte ranges the reader requests. Its 5.24 GB media
  // entry is a virtual hole, so the test needs no multi-gigabyte file on disk.
  const blob = makeSparseZip64(5_240_000_000);
  assert.ok(blob.size > 5_240_000_000);
  const archive = await ExportArchive.open(blob);
  try {
    assert.ok(archive.names.includes("huge-video.bin"));
    assert.equal(await archive.readText(archive.largestTextEntry()!), CHAT);
  } finally {
    await archive.close();
  }
});

type Segment = { start: number; bytes: Uint8Array<ArrayBuffer> };

/** A seekable Blob facade whose unwritten ranges contain zeroes. */
class SparseZipBlob {
  readonly size: number;
  private segments: Segment[];

  constructor(segments: Segment[]) {
    this.segments = segments;
    this.size = Math.max(...segments.map((s) => s.start + s.bytes.length));
  }

  slice(start = 0, end = this.size): Blob {
    const from = Math.max(0, start);
    const to = Math.min(this.size, end);
    // This guard makes a regression to whole-archive buffering fail instead of
    // attempting a multi-gigabyte allocation in the test process.
    if (to - from > 10_000_000) {
      throw new Error(`Reader attempted to buffer ${to - from} bytes at once`);
    }
    const parts: BlobPart[] = [];
    let cursor = from;
    for (const segment of this.segments) {
      const segmentEnd = segment.start + segment.bytes.length;
      if (segmentEnd <= from || segment.start >= to) continue;
      if (segment.start > cursor) parts.push(new Uint8Array(segment.start - cursor));
      const left = Math.max(from, segment.start);
      const right = Math.min(to, segmentEnd);
      parts.push(segment.bytes.subarray(left - segment.start, right - segment.start));
      cursor = Math.max(cursor, right);
    }
    if (cursor < to) parts.push(new Uint8Array(to - cursor));
    return new Blob(parts);
  }
}

function localHeader(name: string, size: number, zip64: boolean): Uint8Array<ArrayBuffer> {
  const filename = Buffer.from(name);
  const extra = zip64 ? Buffer.alloc(20) : Buffer.alloc(0);
  if (zip64) {
    extra.writeUInt16LE(1, 0);
    extra.writeUInt16LE(16, 2);
    extra.writeBigUInt64LE(BigInt(size), 4);
    extra.writeBigUInt64LE(BigInt(size), 12);
  }
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(zip64 ? 45 : 20, 4);
  header.writeUInt16LE(0x800, 6); // UTF-8 names
  header.writeUInt16LE(0, 8); // stored, not deflated
  header.writeUInt32LE(zip64 ? 0xffffffff : size, 18);
  header.writeUInt32LE(zip64 ? 0xffffffff : size, 22);
  header.writeUInt16LE(filename.length, 26);
  header.writeUInt16LE(extra.length, 28);
  return new Uint8Array(Buffer.concat([header, filename, extra]));
}

function centralHeader(
  name: string,
  size: number,
  offset: number,
  zip64: boolean,
): Uint8Array<ArrayBuffer> {
  const filename = Buffer.from(name);
  const extra = zip64 ? Buffer.alloc(20) : Buffer.alloc(0);
  if (zip64) {
    extra.writeUInt16LE(1, 0);
    extra.writeUInt16LE(16, 2);
    extra.writeBigUInt64LE(BigInt(size), 4);
    extra.writeBigUInt64LE(BigInt(size), 12);
  }
  const header = Buffer.alloc(46);
  header.writeUInt32LE(0x02014b50, 0);
  header.writeUInt16LE(45, 4);
  header.writeUInt16LE(zip64 ? 45 : 20, 6);
  header.writeUInt16LE(0x800, 8);
  header.writeUInt16LE(0, 10);
  header.writeUInt32LE(zip64 ? 0xffffffff : size, 20);
  header.writeUInt32LE(zip64 ? 0xffffffff : size, 24);
  header.writeUInt16LE(filename.length, 28);
  header.writeUInt16LE(extra.length, 30);
  header.writeUInt32LE(offset, 42);
  return new Uint8Array(Buffer.concat([header, filename, extra]));
}

function makeSparseZip64(mediaSize: number): Blob {
  const text = Buffer.from(CHAT);
  const chatLocal = new Uint8Array(
    Buffer.concat([localHeader("_chat.txt", text.length, false), text]),
  );
  const mediaOffset = chatLocal.length;
  const mediaLocal = localHeader("huge-video.bin", mediaSize, true);
  const directoryOffset = mediaOffset + mediaLocal.length + mediaSize;
  const directory = new Uint8Array(
    Buffer.concat([
      centralHeader("_chat.txt", text.length, 0, false),
      centralHeader("huge-video.bin", mediaSize, mediaOffset, true),
    ]),
  );

  const zip64EndOffset = directoryOffset + directory.length;
  const zip64End = Buffer.alloc(56);
  zip64End.writeUInt32LE(0x06064b50, 0);
  zip64End.writeBigUInt64LE(44n, 4);
  zip64End.writeUInt16LE(45, 12);
  zip64End.writeUInt16LE(45, 14);
  zip64End.writeBigUInt64LE(2n, 24);
  zip64End.writeBigUInt64LE(2n, 32);
  zip64End.writeBigUInt64LE(BigInt(directory.length), 40);
  zip64End.writeBigUInt64LE(BigInt(directoryOffset), 48);

  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50, 0);
  locator.writeBigUInt64LE(BigInt(zip64EndOffset), 8);
  locator.writeUInt32LE(1, 16);

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0xffff, 8);
  end.writeUInt16LE(0xffff, 10);
  end.writeUInt32LE(0xffffffff, 12);
  end.writeUInt32LE(0xffffffff, 16);
  const trailer = new Uint8Array(Buffer.concat([zip64End, locator, end]));

  return new SparseZipBlob([
    { start: 0, bytes: chatLocal },
    { start: mediaOffset, bytes: mediaLocal },
    { start: directoryOffset, bytes: directory },
    { start: zip64EndOffset, bytes: trailer },
  ]) as unknown as Blob;
}

test("direct extraction returns identical bytes for deflated and stored attachments", async () => {
  const bytes = new Uint8Array(200_000).map((_, i) => (i * 31) % 7);
  const writer = new ZipWriter(new BlobWriter("application/zip"));
  await writer.add("_chat.txt", new TextReader(CHAT));
  await writer.add("STK-0001.webp", new Uint8ArrayReader(bytes), { level: 9 });
  await writer.add("VID-0001.mp4", new Uint8ArrayReader(bytes), { level: 0 });
  const archive = await ExportArchive.open(await writer.close());
  try {
    for (const name of ["STK-0001.webp", "VID-0001.mp4"]) {
      const blob = await archive.readBlob(name, "image/webp");
      assert.equal(blob?.type, "image/webp");
      assert.deepEqual(new Uint8Array(await blob!.arrayBuffer()), bytes);
    }
  } finally {
    await archive.close();
  }
});
