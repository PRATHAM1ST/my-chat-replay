import { test } from "node:test";
import assert from "node:assert/strict";
import { parseChat } from "../src/lib/whatsapp/parse";
import { isStickerPack, isVCard } from "../src/lib/whatsapp/types";
import { parseVCard } from "../src/lib/whatsapp/vcard";

test("extensionless attachments with a trailing dot resolve to the archive file", () => {
  const chat = parseChat("07/02/2025, 23:08 - Pratham: DOC-20250207-WA0018. (file attached)\n", {
    fileNames: ["DOC-20250207-WA0018"],
  });
  assert.equal(chat.messages[0]?.file, "DOC-20250207-WA0018");
});

test("sticker packs are recognised whether shared as .zip or .enc", () => {
  assert.ok(isStickerPack("STK_PK-20250319-WA0154.zip"));
  assert.ok(isStickerPack("STK_PK-20250319-WA0153.enc"));
  assert.ok(!isStickerPack("Photos.zip"));
  assert.ok(!isStickerPack("STK-20240711-WA0006.webp"));
  assert.ok(isVCard("Mihir.vcf"));
});

test("contact cards read the name and every number", () => {
  const card = parseVCard(
    "BEGIN:VCARD\r\nVERSION:3.0\r\nN:;Mihir;;;\r\nFN:Mihir\r\nitem1.TEL;waid=919800000000:+91 98000 00000\r\nTEL;TYPE=CELL:+91 90000 00001\r\nEND:VCARD\r\n",
  );
  assert.equal(card.name, "Mihir");
  assert.deepEqual(card.phones, ["+91 98000 00000", "+91 90000 00001"]);
});

test("long saved contact names with brackets are senders, not system notes", () => {
  const chat = parseChat(
    "07/07/2026, 08:54 - Rahul Bhai Gym owner (The Big Biceps): ok\n07/07/2026, 08:55 - Rahul Bhai Gym owner (The Big Biceps):\n07/07/2026, 08:56 - Pratham: hi\n",
    {},
  );
  assert.deepEqual(chat.senders, ["Rahul Bhai Gym owner (The Big Biceps)", "Pratham"]);
  assert.equal(chat.messages[0]?.kind, "text");
  assert.equal(chat.messages[1]?.s, 0);
});
