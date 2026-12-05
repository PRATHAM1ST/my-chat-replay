import { test } from "node:test";
import assert from "node:assert/strict";
import { IncrementalChatParser, parseChat } from "../src/lib/whatsapp/parse";
import { ChatSearch } from "../src/lib/whatsapp/search";
import { PackedMessageStore, packChat } from "../src/lib/whatsapp/store";
import { fingerprintFile } from "../src/lib/whatsapp/index-cache";

test("streaming across every possible byte boundary equals ordinary parsing", async () => {
  const raw = [
    "12/03/2024, 09:00 - Ann: first 😀 line",
    "continued with café and https://example.com",
    "03/25/2024, 10:01 - Ann: month first",
    "03/25/2024, 10:02 - Bob: IMG-1.jpg (file attached)",
    "caption",
  ].join("\r\n");
  const expected = parseChat(raw, { fileNames: ["IMG-1.jpg"] });

  for (let width = 1; width <= 17; width++) {
    const parser = new IncrementalChatParser({ fileNames: ["IMG-1.jpg"] });
    // Feed decoded chunks at awkward character boundaries; the archive tests
    // separately exercise UTF-8 characters split across byte chunks.
    for (let at = 0; at < raw.length; at += width) parser.push(raw.slice(at, at + width));
    const actual = parser.finish();
    assert.equal(actual.messages.text, expected.messages.pack.text);
    assert.deepEqual(actual.messages.timestamps, expected.messages.pack.timestamps);
    assert.deepEqual(actual.messages.senders, expected.messages.pack.senders);
    assert.deepEqual(actual.messages.kinds, expected.messages.pack.kinds);
    const hydrated = new PackedMessageStore(actual.messages);
    assert.equal(hydrated.get(1)?.text, "month first");
    assert.equal(hydrated.get(2)?.file, "IMG-1.jpg");
  }
});

test("ambiguous earlier dates are retimestamped when month-first proof arrives", () => {
  const parser = new IncrementalChatParser();
  parser.push("03/04/2024, 09:00 - Ann: ambiguous\n");
  parser.push("03/25/2024, 09:00 - Ann: proof\n");
  const chat = parser.finish();
  const store = new PackedMessageStore(chat.messages);
  assert.equal(new Date(store.timestampAt(0)).getDate(), 4);
  assert.equal(new Date(store.timestampAt(0)).getMonth(), 2);
  assert.equal(new Date(store.timestampAt(1)).getDate(), 25);
});

test("packed rows round-trip and the object cache stays bounded", () => {
  const count = 2_000;
  const raw = Array.from(
    { length: count },
    (_, i) => `13/03/2024, 09:${String(i % 60).padStart(2, "0")} - Ann: message ${i}`,
  ).join("\n");
  const chat = parseChat(raw);
  const store = new PackedMessageStore(chat.messages.pack);
  assert.equal(store.length, count);
  assert.equal(store.get(1_999)?.text, "message 1999");
  for (let i = 0; i < count; i++) assert.equal(store.get(i)?.i, i);
  assert.equal(store.rowsSizeForTest(), 768);
  assert.equal(store.get(1_999)?.text, "message 1999");
});

test("Bloom-filtered substring search has exact results and typed filters", () => {
  const raw = [
    "13/03/2024, 09:00 - Ann: The extraordinary railway photograph",
    "13/03/2024, 09:01 - Bob: ordinary talk",
    "13/03/2024, 09:02 - Ann: visit https://example.com/railway",
    "13/03/2024, 09:03 - Bob: IMG-1.jpg (file attached)",
    "13/03/2024, 09:04 - Ann: VOICE-1.opus (file attached)",
  ].join("\n");
  const parsed = parseChat(raw, { fileNames: ["IMG-1.jpg", "VOICE-1.opus"] });
  const packed = packChat(parsed);
  const search = new ChatSearch(packed);
  assert.deepEqual(Array.from(search.query("railway", null, "all")), [0, 2]);
  assert.deepEqual(Array.from(search.query("RAILWAY", 0, "all")), [0, 2]);
  assert.deepEqual(Array.from(search.query("ordinary", null, "all")), [0, 1]);
  assert.deepEqual(Array.from(search.query("missing", null, "all")), []);
  assert.deepEqual(Array.from(search.query("", null, "photos")), [3]);
  assert.deepEqual(Array.from(search.query("", null, "audio")), [4]);
  assert.deepEqual(Array.from(search.query("", null, "links")), [2]);
  assert.deepEqual(Array.from(search.query("", 1, "all")), [1, 3]);
  // Reusing a filter must not detach its cached worker-side bucket.
  assert.deepEqual(Array.from(search.query("", null, "photos")), [3]);
});

test("missing documents and audio remain listed while the carousel requires files", () => {
  const parsed = parseChat(
    [
      "13/03/2024, 09:00 - Ann: DOC-1.pdf (file attached)",
      "13/03/2024, 09:01 - Ann: VOICE-1.opus (file attached)",
      "13/03/2024, 09:02 - Ann: IMG-1.jpg (file attached)",
    ].join("\n"),
  );
  assert.deepEqual(Array.from(parsed.documentIndices), [0]);
  assert.deepEqual(Array.from(parsed.audioIndices), [1]);
  assert.deepEqual(Array.from(parsed.mediaIndices), []);
});

test("100k messages keep compact indexes and selective search usable", () => {
  const count = 100_000;
  const parser = new IncrementalChatParser();
  for (let i = 0; i < count; i++) {
    const text = i === 77_777 ? "a uniquely selective needle 😀" : `ordinary message ${i % 100}`;
    parser.push(`13/03/2024, 09:${String(i % 60).padStart(2, "0")} - Ann: ${text}\n`);
  }
  const chat = parser.finish();
  assert.equal(chat.messages.timestamps.length, count);
  assert.equal(chat.search.bloom.length, count * 4);
  assert.equal(chat.messages.offsets.length, count + 1);
  assert.equal(chat.messages.estimatedHeights.length, count);
  const search = new ChatSearch(chat);
  assert.deepEqual(Array.from(search.query("selective needle", null, "all")), [77_777]);
  assert.ok(chat.messages.text.length < count * 30);
});

test("content fingerprints read bounded samples and change with content", async () => {
  const body = new Uint8Array(200_000);
  body[0] = 1;
  body[body.length - 1] = 2;
  const file = new File([body], "large.zip");
  const originalSlices: number[] = [];
  const original = file.slice.bind(file);
  file.slice = ((start?: number, end?: number, contentType?: string) => {
    originalSlices.push((start ?? 0) - (end ?? file.size));
    return original(start, end, contentType);
  }) as typeof file.slice;
  const first = await fingerprintFile(file);
  assert.equal(first, await fingerprintFile(file));
  assert.ok(originalSlices.every((size) => Math.abs(size) <= 65_536));
  body[100_000] = 9; // same size, sampled middle content changes
  assert.notEqual(await fingerprintFile(new File([body], "large.zip")), first);
});
