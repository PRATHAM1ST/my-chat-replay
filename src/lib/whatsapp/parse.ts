import { parseCallLine } from "./richtext";
import { hydrateChat, makePackedChat, MessageBuilder } from "./store";
import { kindFromFileName, type MsgKind, type PackedChat, type ParsedChat } from "./types";

// iOS "[12/03/2024, 14:22:01] Name: text" and Android
// "12/03/24, 2:22 pm - Name: text" line headers.
const HEAD =
  /^\[?(\d{1,4})[./-](\d{1,2})[./-](\d{2,4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*([APap])\.?\s?[Mm]\.?)?\]?(?:\s*-)?\s*([\s\S]*)$/;
const QUOTES = /["'“”„«»]/;
const ATTACHED_IOS = /<attached:\s*([^>]+)>/i;
const ATTACHED_ANDROID = /^(.+?)\s*\((?:file attached|attached)\)$/i;
const OMITTED =
  /\b(image|photo|video|audio|voice message|sticker|GIF|document|Contact card)\b\s+omitted/i;
const DIRECTION_MARKS = /[\u200e\u200f\u202a-\u202e\ufeff]/g;

function clean(s: string) {
  return s.replace(DIRECTION_MARKS, "");
}

function nameLike(candidate: string): boolean {
  // Saved contact names run long: "Rahul Bhai Gym owner (The Big Biceps)".
  if (candidate.length > 60 || QUOTES.test(candidate)) return false;
  return candidate.split(/\s+/).length <= 8;
}

function tidyLines(lines: string[]) {
  return lines
    .map((line) => line.trim())
    .join("\n")
    .trim();
}

function omittedKind(text: string): MsgKind | null {
  const m = OMITTED.exec(text);
  if (!m) return null;
  const w = (m[1] ?? "").toLowerCase();
  if (w === "sticker") return "sticker";
  if (w === "video") return "video";
  if (w === "audio" || w === "voice message") return "audio";
  if (w === "image" || w === "photo" || w === "gif") return "image";
  return "document";
}

export interface ParseOptions {
  fileNames?: string[];
  chatName?: string;
  onProgress?: (pct: number) => void;
}

function fileKey(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  return base.normalize("NFC").toLowerCase();
}

interface DateParts {
  n1: number;
  n2: number;
  n3: number;
  isoish: boolean;
  hour: number;
  minute: number;
  second: number;
}

interface AmbiguousDate extends DateParts {
  index: number;
}

function timestamp(parts: DateParts, dayFirst: boolean) {
  const { n1, n2, n3, isoish } = parts;
  let year = isoish ? n1 : n3;
  if (year < 100) year += 2000;
  const day = isoish ? n3 : dayFirst ? n1 : n2;
  const month = isoish ? n2 : dayFirst ? n2 : n1;
  return new Date(year, month - 1, day, parts.hour, parts.minute, parts.second).getTime();
}

/**
 * One-pass incremental parser. It retains only the current message, the sender
 * dictionary and compact output columns — never the source transcript or an
 * array of source lines. Ambiguous dates are provisionally read day-first and
 * cheaply retimestamped if a later header proves the export is month-first.
 */
export class IncrementalChatParser {
  private builder = new MessageBuilder();
  private lookup = new Map<string, string>();
  private senders: string[] = [];
  private counts: number[] = [];
  private senderIdx = new Map<string, number>();
  private mediaCount = 0;
  private missingCount = 0;
  private carry = "";
  private curTs = 0;
  private curSender = -1;
  private curText: string[] = [];
  private has = false;
  private sawMeridiem = false;
  private dayFirst: boolean | null = null;
  private ambiguous: AmbiguousDate[] = [];
  private options: ParseOptions;

  constructor(options: ParseOptions = {}) {
    this.options = options;
    for (const name of options.fileNames ?? []) this.lookup.set(fileKey(name), name);
  }

  private pushMessage(text: string, ts: number, sender: number) {
    let body = text;
    let file: string | undefined;
    let label: string | undefined;
    let edited = false;
    let kind: MsgKind = sender < 0 ? "system" : "text";

    const editedMark = /\s*<this message was edited>\s*$/i;
    if (editedMark.test(body)) {
      edited = true;
      body = body.replace(editedMark, "");
    }

    if (sender >= 0 && !body.includes("\n") && parseCallLine(body)) {
      this.builder.push({ ts, sender, text: body.trim(), kind: "call" });
      return;
    }

    const ios = ATTACHED_IOS.exec(body);
    const firstBreak = body.indexOf("\n");
    const headLine = (firstBreak === -1 ? body : body.slice(0, firstBreak)).trim();
    const android = ios ? null : ATTACHED_ANDROID.exec(headLine);
    const rawName = ios?.[1] ?? android?.[1];

    if (rawName) {
      const name = rawName.trim();
      // Android writes extensionless files as "DOC-…-WA0018." — the archive
      // entry has no trailing dot.
      const resolved =
        this.lookup.get(fileKey(name)) ?? this.lookup.get(fileKey(name.replace(/\.+$/, "")));
      file = resolved;
      kind = kindFromFileName(name);
      body = ios
        ? body.replace(ATTACHED_IOS, "").trim()
        : firstBreak === -1
          ? ""
          : body.slice(firstBreak + 1).trim();
      if (!resolved) {
        label = name;
        this.missingCount++;
      }
      this.mediaCount++;
    } else if (sender >= 0) {
      const nl = body.indexOf("\n");
      const first = (nl === -1 ? body : body.slice(0, nl)).trim();
      if (/omitted/i.test(first)) {
        const rest = nl === -1 ? "" : body.slice(nl + 1).trim();
        const named = rest && rest.length <= 120 && !rest.includes("\n") ? rest : undefined;
        const resolved = named ? this.lookup.get(fileKey(named)) : undefined;
        kind = omittedKind(first) ?? (named ? kindFromFileName(named) : "document");
        if (resolved) file = resolved;
        else label = named ?? first.replace(/[<>]/g, "");
        body = named ? "" : rest;
        this.mediaCount++;
      }
    }

    this.builder.push({
      ts,
      sender,
      text: body,
      kind,
      ...(file ? { file } : {}),
      ...(label ? { label } : {}),
      ...(edited ? { edited: true } : {}),
    });
  }

  private flush() {
    if (!this.has) return;
    this.pushMessage(tidyLines(this.curText), this.curTs, this.curSender);
    this.has = false;
    this.curText = [];
  }

  private decideDayFirst(dayFirst: boolean) {
    if (this.dayFirst !== null) return;
    this.dayFirst = dayFirst;
    for (const date of this.ambiguous) {
      this.builder.retimestamp(date.index, timestamp(date, dayFirst));
    }
    this.ambiguous = [];
  }

  private addLine(rawLine: string) {
    const line = clean(rawLine);
    const match = HEAD.exec(line);
    if (!match) {
      if (this.has) this.curText.push(line);
      return;
    }

    this.flush();
    const n1 = Number(match[1]);
    const n2 = Number(match[2]);
    const n3 = Number(match[3]);
    const isoish = (match[1] ?? "").length === 4;
    let hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = match[6] ? Number(match[6]) : 0;
    const ap = match[7]?.toLowerCase();
    if (ap) this.sawMeridiem = true;
    if (ap === "p" && hour < 12) hour += 12;
    if (ap === "a" && hour === 12) hour = 0;
    const parts: DateParts = { n1, n2, n3, isoish, hour, minute, second };

    if (!isoish && this.dayFirst === null) {
      if (n1 > 12) this.decideDayFirst(true);
      else if (n2 > 12) this.decideDayFirst(false);
    }
    if (!isoish && this.dayFirst === null && n1 <= 12 && n2 <= 12) {
      this.ambiguous.push({ ...parts, index: this.builder.length });
    }
    this.curTs = timestamp(parts, this.dayFirst ?? true);

    const rest = match[8] ?? "";
    const sm = /^([^:\n]{1,80}?):(?:\s([\s\S]*))?$/.exec(rest);
    const candidate = sm ? (sm[1] ?? "").trim() : "";
    if (
      sm &&
      (this.senderIdx.has(candidate) || candidate === this.options.chatName?.trim() || nameLike(candidate))
    ) {
      let idx = this.senderIdx.get(candidate);
      if (idx === undefined) {
        idx = this.senders.length;
        this.senderIdx.set(candidate, idx);
        this.senders.push(candidate);
        this.counts.push(0);
      }
      this.counts[idx] = (this.counts[idx] ?? 0) + 1;
      this.curSender = idx;
      this.curText = [sm[2] ?? ""];
    } else {
      this.curSender = -1;
      this.curText = [rest];
    }
    this.has = true;
  }

  /** Feed arbitrary decoded chunks; line boundaries may cross chunks. */
  push(chunk: string) {
    this.carry += chunk;
    let start = 0;
    for (;;) {
      const newline = this.carry.indexOf("\n", start);
      if (newline === -1) break;
      let line = this.carry.slice(start, newline);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      this.addLine(line);
      start = newline + 1;
    }
    this.carry = this.carry.slice(start);
  }

  finish(): PackedChat {
    if (this.carry) {
      let line = this.carry;
      if (line.endsWith("\r")) line = line.slice(0, -1);
      this.addLine(line);
      this.carry = "";
    }
    this.flush();

    const named =
      this.options.chatName !== undefined
        ? this.senderIdx.get(this.options.chatName.trim())
        : undefined;
    let meIndex = -1;
    for (let i = 0; i < this.counts.length; i++) {
      if (i === named && this.senders.length > 1) continue;
      if (meIndex < 0 || (this.counts[i] ?? 0) > (this.counts[meIndex] ?? 0)) meIndex = i;
    }
    if (meIndex < 0) meIndex = 0;
    const other = this.senders.find((_, i) => i !== meIndex);

    return makePackedChat(this.builder.finish(), {
      senders: this.senders,
      counts: this.counts,
      chatName: this.options.chatName ?? (this.senders.length === 2 && other ? other : "Chat"),
      mediaCount: this.mediaCount,
      missingCount: this.missingCount,
      meIndex,
      hour12: this.sawMeridiem,
    });
  }
}

/** Compatibility wrapper for tests and small in-memory transcripts. */
export function parseChat(raw: string, opts: ParseOptions = {}): ParsedChat {
  const parser = new IncrementalChatParser(opts);
  const lines = raw.split(/\r?\n/);
  const step = Math.max(1, Math.floor(lines.length / 50));
  for (let i = 0; i < lines.length; i++) {
    if (opts.onProgress && i % step === 0) opts.onProgress(i / Math.max(1, lines.length));
    parser.push(`${lines[i] ?? ""}\n`);
  }
  return hydrateChat(parser.finish());
}
