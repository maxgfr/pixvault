// Where metadata lives in each container, and how to change it without
// touching the compressed image: JPEG segments, PNG chunks, WebP RIFF
// chunks are rebuilt; anywhere else (HEIC, AVIF, TIFF, RAW) EXIF is
// scrubbed in place, byte for byte, so every offset in the file stays valid.

import { unzlibSync } from "fflate";
import { type Format, sniff } from "../formats.ts";
import { DecodeError } from "../errors.ts";
import { parseTiff, reader, TAG, type TiffDoc, tiffOrder, TYPE_SIZE } from "./exif-write.ts";
import { blankIptcPlaces, blankPhotoshopPlaces } from "./iptc.ts";
import { allSegments, appSegment, bareSegment, isJpeg, jpegEnd, kindOf, rebuild, segments } from "./jpeg.ts";

const enc = new TextEncoder();
const latin1 = new TextDecoder("latin1");
const EXIF_HEADER = enc.encode("Exif\0\0");
const XMP_NS = "http://ns.adobe.com/xap/1.0/\0";

const concat = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

const ascii = (b: Uint8Array, at: number, s: string) => [...s].every((c, i) => b[at + i] === c.charCodeAt(0));

// ── PNG ──────────────────────────────────────────────────────────────────

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(b: Uint8Array, crc = 0xffffffff): number {
  for (let i = 0; i < b.length; i++) crc = CRC_TABLE[(crc ^ b[i]!) & 255]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export interface Chunk {
  type: string;
  /** Offset of the length field. */
  at: number;
  /** Data length. */
  len: number;
}

export function pngChunks(b: Uint8Array): Chunk[] {
  const out: Chunk[] = [];
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let p = 8;
  while (p + 12 <= b.length) {
    const len = v.getUint32(p);
    if (p + 12 + len > b.length) break;
    out.push({ type: latin1.decode(b.subarray(p + 4, p + 8)), at: p, len });
    p += 12 + len;
  }
  return out;
}

export function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  out.set(enc.encode(type), 4);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

const pngText = (b: Uint8Array, c: Chunk) => latin1.decode(b.subarray(c.at + 8, c.at + 8 + Math.min(c.len, 80)));
const isPngXmp = (b: Uint8Array, c: Chunk) => c.type === "iTXt" && pngText(b, c).startsWith("XML:com.adobe.xmp\0");
const isPngRawExif = (b: Uint8Array, c: Chunk) => (c.type === "tEXt" || c.type === "zTXt" || c.type === "iTXt") && /^Raw profile type (exif|APP1|xmp|iptc)\0/i.test(pngText(b, c));

const isPngText = (c: Chunk) => c.type === "tEXt" || c.type === "zTXt" || c.type === "iTXt";
/** A PNG text chunk's name and content; null when it is compressed and cannot be opened. */
function readPngText(b: Uint8Array, c: Chunk): { name: string; content: string } | null {
  const data = b.subarray(c.at + 8, c.at + 8 + c.len);
  const nul = data.indexOf(0);
  if (nul < 0) return { name: "", content: latin1.decode(data) };
  const name = latin1.decode(data.subarray(0, nul));
  let from = nul + 1;
  let packed = c.type === "zTXt";
  if (packed) from++;
  else if (c.type === "iTXt") {
    packed = data[from] === 1;
    // The compression flag and method, the language, the translated name.
    from = data.indexOf(0, data.indexOf(0, from + 2) + 1) + 1;
  }
  const content = data.subarray(from);
  if (!packed) return { name, content: (c.type === "iTXt" ? new TextDecoder() : latin1).decode(content) };
  try {
    return { name, content: new TextDecoder().decode(unzlibSync(content)) };
  } catch {
    return null;
  }
}

/** Rebuild a PNG keeping the chunks `keep` accepts, inserting `add` right after IHDR. */
function pngRebuild(b: Uint8Array, keep: (c: Chunk) => boolean, add: Uint8Array[] = []): Uint8Array {
  const parts: Uint8Array[] = [b.subarray(0, 8)];
  for (const c of pngChunks(b)) {
    if (c.type === "IHDR") {
      parts.push(b.subarray(c.at, c.at + 12 + c.len), ...add);
      continue;
    }
    if (keep(c)) parts.push(b.subarray(c.at, c.at + 12 + c.len));
    if (c.type === "IEND") return concat(parts);
  }
  // A file cut short: its last, incomplete chunk still holds part of the picture.
  const last = pngChunks(b).at(-1);
  const rest = last ? last.at + 12 + last.len : b.length;
  if (ascii(b, rest + 4, "IDAT")) parts.push(b.subarray(rest));
  return concat(parts);
}

const pngXmpChunk = (xml: string) => pngChunk("iTXt", concat([enc.encode("XML:com.adobe.xmp\0\0\0\0\0"), enc.encode(xml)]));

// ── WebP ─────────────────────────────────────────────────────────────────

export function webpChunks(b: Uint8Array, from = 12): Chunk[] {
  const out: Chunk[] = [];
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let p = from;
  while (p + 8 <= b.length) {
    const len = v.getUint32(p + 4, true);
    if (p + 8 + len > b.length) break;
    out.push({ type: latin1.decode(b.subarray(p, p + 4)), at: p, len });
    p += 8 + len + (len & 1);
  }
  return out;
}

/** The chunks inside one frame of an animation, which starts with 16 bytes of its own. */
const frameChunks = (b: Uint8Array, c: Chunk): Chunk[] => webpChunks(b.subarray(c.at + 8, c.at + 8 + c.len), 16);

/** A frame with only what draws it: a frame may carry chunks of any other kind. */
function bareFrame(b: Uint8Array, c: Chunk): Uint8Array {
  const d = b.subarray(c.at + 8, c.at + 8 + c.len);
  const drawn = frameChunks(b, c).filter((x) => WEBP_IMAGE.has(x.type));
  return webpChunk("ANMF", concat([d.subarray(0, 16), ...drawn.map((x) => d.subarray(x.at, x.at + 8 + x.len + (x.len & 1)))]));
}

function webpChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + data.length + (data.length & 1));
  out.set(enc.encode(type), 0);
  new DataView(out.buffer).setUint32(4, data.length, true);
  out.set(data, 8);
  return out;
}

/** Canvas size and alpha of a WebP, from its image chunk. */
function webpInfo(b: Uint8Array, chunks: Chunk[]): { w: number; h: number; alpha: boolean } | null {
  for (const c of chunks) {
    const d = c.at + 8;
    if (c.type === "VP8X") return { w: 1 + (b[d + 4]! | (b[d + 5]! << 8) | (b[d + 6]! << 16)), h: 1 + (b[d + 7]! | (b[d + 8]! << 8) | (b[d + 9]! << 16)), alpha: Boolean(b[d]! & 0x10) };
    if (c.type === "VP8 " && b[d + 3] === 0x9d && b[d + 4] === 0x01 && b[d + 5] === 0x2a) {
      return { w: (b[d + 6]! | (b[d + 7]! << 8)) & 0x3fff, h: (b[d + 8]! | (b[d + 9]! << 8)) & 0x3fff, alpha: false };
    }
    if (c.type === "VP8L" && b[d] === 0x2f) {
      const bits = b[d + 1]! | (b[d + 2]! << 8) | (b[d + 3]! << 16) | (b[d + 4]! << 24);
      return { w: (bits & 0x3fff) + 1, h: ((bits >>> 14) & 0x3fff) + 1, alpha: Boolean((bits >>> 28) & 1) };
    }
  }
  return null;
}

/** Rebuild a WebP: chunks `keep` accepts, plus EXIF/XMP at the end, with VP8X flags that match. `bare` also empties the frames of an animation. */
function webpRebuild(b: Uint8Array, keep: (c: Chunk) => boolean, exif?: Uint8Array, xmp?: Uint8Array, bare = false): Uint8Array {
  const chunks = webpChunks(b);
  const info = webpInfo(b, chunks);
  const kept = chunks.filter((c) => c.type !== "VP8X" && keep(c));
  const body = kept.map((c) => (bare && c.type === "ANMF" ? bareFrame(b, c) : b.subarray(c.at, c.at + 8 + c.len + (c.len & 1))));
  if (exif) body.push(webpChunk("EXIF", exif));
  if (xmp) body.push(webpChunk("XMP ", xmp));
  const types = new Set(kept.map((c) => c.type));
  if (exif) types.add("EXIF");
  if (xmp) types.add("XMP ");
  const needsX = types.has("EXIF") || types.has("XMP ") || types.has("ICCP") || types.has("ANIM") || types.has("ALPH");
  const parts: Uint8Array[] = [];
  if (needsX && info) {
    const x = new Uint8Array(10);
    x[0] = (types.has("ICCP") ? 0x20 : 0) | (info.alpha || types.has("ALPH") ? 0x10 : 0) | (types.has("EXIF") ? 0x08 : 0) | (types.has("XMP ") ? 0x04 : 0) | (types.has("ANIM") ? 0x02 : 0);
    const w = info.w - 1;
    const h = info.h - 1;
    x.set([w & 255, (w >> 8) & 255, (w >> 16) & 255, h & 255, (h >> 8) & 255, (h >> 16) & 255], 4);
    parts.push(webpChunk("VP8X", x));
  }
  parts.push(...body);
  const payload = concat(parts);
  const out = new Uint8Array(12 + payload.length);
  out.set(enc.encode("RIFF"), 0);
  new DataView(out.buffer).setUint32(4, payload.length + 4, true);
  out.set(enc.encode("WEBP"), 8);
  out.set(payload, 12);
  return out;
}

// ── Writing EXIF and XMP ─────────────────────────────────────────────────

/** Formats whose EXIF and XMP pixvault can rewrite losslessly. */
export const REWRITABLE = new Set<Format>(["jpeg", "png", "webp"]);

/** Largest EXIF payload a JPEG APP1 segment holds. */
export const MAX_JPEG_EXIF = 65533 - EXIF_HEADER.length;

/**
 * Replace the EXIF (when `exif` is given; null removes it) and the XMP
 * (when `xmp` is given; null removes it) of a JPEG, PNG or WebP. Anything
 * else is returned as is.
 */
export function setMeta(b: Uint8Array, change: { exif?: Uint8Array | null; xmp?: string | null }): Uint8Array {
  const format = sniff(b);
  const { exif, xmp } = change;
  if (format === "jpeg") {
    const insert: Uint8Array[] = [];
    if (exif) {
      if (exif.length > MAX_JPEG_EXIF) throw new DecodeError("these details are too long for a JPEG file (64 KB at most)", "bad-options");
      insert.push(appSegment(0xe1, concat([EXIF_HEADER, exif])));
    }
    if (xmp) {
      const payload = concat([enc.encode(XMP_NS), enc.encode(xmp)]);
      if (payload.length > 65533) throw new DecodeError("these details are too long for a JPEG file (64 KB at most)", "bad-options");
      insert.push(appSegment(0xe1, payload));
    }
    return rebuild(b, (kind) => !(kind === "exif" && exif !== undefined) && !(kind === "xmp" && xmp !== undefined), insert);
  }
  if (format === "png") {
    const add: Uint8Array[] = [];
    if (exif) add.push(pngChunk("eXIf", exif));
    if (xmp) add.push(pngXmpChunk(xmp));
    return pngRebuild(b, (c) => !(c.type === "eXIf" && exif !== undefined) && !(isPngXmp(b, c) && xmp !== undefined), add);
  }
  if (format === "webp") {
    const chunks = webpChunks(b);
    const keepExif = exif === undefined ? chunks.find((c) => c.type === "EXIF") : undefined;
    const keepXmp = xmp === undefined ? chunks.find((c) => c.type === "XMP ") : undefined;
    return webpRebuild(
      b,
      (c) => c.type !== "EXIF" && c.type !== "XMP ",
      exif ?? (keepExif ? b.slice(keepExif.at + 8, keepExif.at + 8 + keepExif.len) : undefined),
      xmp ? enc.encode(xmp) : keepXmp ? b.slice(keepXmp.at + 8, keepXmp.at + 8 + keepXmp.len) : undefined,
    );
  }
  return b;
}

// ── Finding EXIF and XMP ─────────────────────────────────────────────────

/** Where the EXIF TIFF payload of a file is (offset and length), whatever the container. */
export function locateExif(b: Uint8Array, format: Format | null = sniff(b)): { at: number; len: number } | null {
  if (format === "jpeg") {
    const s = segments(b).list.find((x) => kindOf(b, x) === "exif");
    return s ? { at: s.at + 10, len: s.len - 10 } : null;
  }
  if (format === "png") {
    const c = pngChunks(b).find((x) => x.type === "eXIf");
    if (!c) return null;
    const skip = ascii(b, c.at + 8, "Exif\0\0") ? 6 : 0;
    return { at: c.at + 8 + skip, len: c.len - skip };
  }
  if (format === "webp") {
    const c = webpChunks(b).find((x) => x.type === "EXIF");
    if (!c) return null;
    const skip = ascii(b, c.at + 8, "Exif\0\0") ? 6 : 0;
    return { at: c.at + 8 + skip, len: c.len - skip };
  }
  if ((format === "tiff" || format === "raw") && tiffOrder(b) !== null) return { at: 0, len: b.length };
  const at = embeddedTiffs(b)[0];
  return at === undefined ? null : { at, len: b.length - at };
}

/**
 * Every EXIF payload inside a container pixvault does not take apart: the
 * Exif item of a HEIC or AVIF (whose "Exif" header is optional), a JPEG XL
 * Exif box, the CMT boxes of a CR3, the previews inside a RAW file. A TIFF
 * header alone could be chance; one that leads to a directory of well-formed
 * entries is not.
 */
export function embeddedTiffs(b: Uint8Array, from = 0): number[] {
  const out: number[] = [];
  for (let i = from; i + 26 <= b.length; i++) {
    const c = b[i]!;
    if ((c !== 0x49 && c !== 0x4d) || b[i + 1] !== c) continue;
    const le = c === 0x49;
    if (b[i + (le ? 2 : 3)] !== 0x2a || b[i + (le ? 3 : 2)] !== 0) continue;
    const { u16, u32 } = reader(b, le);
    const ifd = i + u32(i + 4);
    if (ifd < i + 8 || ifd + 2 > b.length) continue;
    const n = u16(ifd);
    if (n < 1 || n > 512 || ifd + 2 + n * 12 > b.length) continue;
    let sound = true;
    for (let k = 0; k < n && sound; k++) sound = TYPE_SIZE[u16(ifd + 2 + k * 12 + 2)] !== undefined || u16(ifd + 2 + k * 12 + 2) === 13;
    if (sound) out.push(i);
  }
  return out;
}

/** The name of the box right before an EXIF payload: a CR3 keeps its directories in CMT1 to CMT4. */
const boxBefore = (b: Uint8Array, at: number) => (at < 4 ? "" : latin1.decode(b.subarray(at - 4, at)));

/** The EXIF of a file as directories; a CR3's, spread over several boxes, put back together. */
export function exifDoc(b: Uint8Array, format: Format | null = sniff(b)): TiffDoc | null {
  const loc = locateExif(b, format);
  if (!loc) return null;
  const doc = parseTiff(b.subarray(loc.at, loc.at + loc.len));
  if (doc && format === "raw" && boxBefore(b, loc.at) === "CMT1") {
    for (const at of embeddedTiffs(b, loc.at + 1)) {
      const box = boxBefore(b, at);
      if (box !== "CMT2" && box !== "CMT4") continue;
      const part = parseTiff(b.subarray(at))?.ifd0 ?? [];
      if (box === "CMT2") doc.exif = part;
      else doc.gps = part;
    }
  }
  return doc;
}

/** Byte ranges of XMP packets anywhere in the file. */
export function locateXmp(b: Uint8Array): { at: number; len: number }[] {
  const out: { at: number; len: number }[] = [];
  const text = latin1.decode(b);
  let from = 0;
  for (;;) {
    let start = text.indexOf("<?xpacket begin", from);
    let end: number;
    if (start >= 0) {
      const close = text.indexOf("<?xpacket end", start);
      if (close < 0) break;
      end = text.indexOf("?>", close);
      if (end < 0) break;
      end += 2;
    } else {
      start = text.indexOf("<x:xmpmeta", from);
      if (start < 0) break;
      end = text.indexOf("</x:xmpmeta>", start);
      if (end < 0) break;
      end += 12;
    }
    out.push({ at: start, len: end - start });
    from = end;
  }
  return out;
}

const XMP_GPS = /exif:GPS|GPSLatitude|GPSLongitude|photoshop:(?:City|State|Country)|Iptc4xmpCore:(?:Location|CountryCode)|LocationShown|LocationCreated/i;
export const xmpHasGps = (xml: string) => XMP_GPS.test(xml);
const XMP_PRIVATE = /SerialNumber|OwnerName/;

/** A field named after a place: "Location", "exif:GPSLatitude", "City"… */
const PLACE_NAME = /gps|(?:^|[^a-z])location|latitude|longitude|coordinate|\bgeo(?:tag|loc|\b)|\b(?:place|city|town|country|province|state|region|address|lieu|ville|pays)\b/i;
/** "Location: Paris", "city=Lyon", '"region": "PACA"' inside a comment. */
const PLACE_SAID = /(?:^|[^a-z])(?:location|gps\w*|geo\w*|latitude|longitude|coordinates?|place|city|town|country|province|state|region|address|lieu|ville|pays)["']?\s*[:=]/i;
/** A position written out: 43.2965, 5.3698; 43°17'47"N; 43.2965 N. */
const POSITION = /[+-]?\d{1,3}\.\d{4,}\s*°?\s*[NS]?\s*[,;/ ]\s*[+-]?\d{1,3}\.\d{4,}|\d{1,3}\s*°\s*\d{1,2}|\d{1,3}\.\d{3,}\s*°?\s*[NSEW]\b|[+-]\d{2}\.\d{2,}[+-]\d{3}\.\d{2,}/;
const PRIVATE_NAME = /serial|owner/i;
/** Whether a comment, or a named text, gives away a place (or, in private mode, whose camera it was). */
const textIsPersonal = (name: string, content: string, mode: StripMode) =>
  PLACE_NAME.test(name) || PLACE_SAID.test(content) || POSITION.test(content) || isPersonal(content, mode) || (mode === "private" && (PRIVATE_NAME.test(name) || PRIVATE_NAME.test(content)));
/** The EXIF texts a person writes: the description, the comment, and those of Windows (title, comment, keywords, subject). */
const WORDS = new Set<number>([TAG.ImageDescription, TAG.UserComment, 0x9c9b, 0x9c9c, 0x9c9e, 0x9c9f]);
/** Whether an EXIF text gives away a place. Some are UTF-16: without its zeros, that reads like the others. */
export const wordsArePersonal = (tag: number, value: Uint8Array, mode: StripMode) => WORDS.has(tag) && textIsPersonal("", latin1.decode(value).replaceAll("\0", ""), mode);
/** What programs write by themselves: nothing to read there. */
const MACHINE_TEXT = /^(?:Software|Creation Time|date:.*|png:.*|XML:com\.adobe\.xmp)$/i;

// ── In-place EXIF scrubbing ──────────────────────────────────────────────

export type ScrubMode = "gps" | "private" | "all";

const PRIVATE_TAGS = new Set<number>([TAG.BodySerialNumber, TAG.LensSerialNumber, TAG.CameraOwnerName, TAG.ImageUniqueID, TAG.MakerNote, TAG.CameraSerialNumber]);
/** What "all" blanks in a TIFF/RAW IFD0, whose other tags describe the image itself. */
const IFD0_DETAILS = new Set<number>([TAG.ImageDescription, TAG.Make, TAG.Model, TAG.Software, TAG.DateTime, TAG.Artist, TAG.HostComputer, TAG.Copyright, TAG.XMP, TAG.IPTC, TAG.Photoshop, TAG.CameraSerialNumber]);
const DNG_VERSION = 0xc612;

export interface ScrubResult {
  /** What was found and blanked: "gps", "serial", "owner", "maker-note", "exif", "thumbnail", "details", "iptc", "text". */
  removed: string[];
  /** What a RAW file cannot be developed without, so it stays: "maker-note", "model". */
  kept: string[];
}

/**
 * Blank EXIF in place inside `tiff` (a view into the file, mutated). Lengths
 * never change. `standalone` is true when the whole file is this TIFF (TIFF,
 * RAW): its directories then describe the image and only detail tags are
 * blanked. `role` says what a directory holds when it is not a whole EXIF
 * (the boxes of a CR3).
 */
export function scrubTiff(tiff: Uint8Array, mode: ScrubMode, standalone = false, role: "whole" | "raw" | "exif" | "gps" = "whole"): ScrubResult {
  const removed = new Set<string>();
  const kept = new Set<string>();
  const result = () => ({ removed: [...removed], kept: [...kept] });
  const le = tiffOrder(tiff);
  if (le === null) return result();
  const { u16, u32 } = reader(tiff, le);
  const seen = new Set<number>();
  const valid = (at: number) => at >= 8 && at + 2 <= tiff.length && !seen.has(at) && at + 2 + u16(at) * 12 + 4 <= tiff.length;
  const entries = (at: number) => Array.from({ length: u16(at) }, (_, i) => at + 2 + i * 12);
  const pointer = (at: number, tag: number) => {
    const e = entries(at).find((x) => u16(x) === tag);
    return e === undefined ? 0 : u32(e + 8);
  };
  const entryData = (e: number): [number, number] | null => {
    const size = (TYPE_SIZE[u16(e + 2)] ?? 0) * u32(e + 4);
    if (!size) return null;
    if (size <= 4) return [e + 8, 4];
    const at = u32(e + 8);
    return at + size <= tiff.length ? [at, size] : null;
  };
  /** Blank one entry's value; the entry stays (an empty string, zeroed numbers). */
  const blankValue = (e: number) => {
    const range = entryData(e);
    if (range) tiff.fill(u16(e) === TAG.XMP ? 0x20 : 0, range[0], range[0] + range[1]);
  };
  /** Blank a whole directory: values, entries, count. */
  const emptyIfd = (at: number) => {
    if (!valid(at)) return;
    seen.add(at);
    const list = entries(at);
    for (const e of list) {
      if (u16(e) === TAG.InteropIFD) emptyIfd(u32(e + 8));
      if (u16(e) === TAG.MakerNote) removed.add("maker-note");
      blankValue(e);
    }
    tiff.fill(0, at, at + 2 + list.length * 12 + 4);
  };
  const saysPlace = (e: number) => {
    const range = entryData(e);
    return mode !== "all" && range !== null && wordsArePersonal(u16(e), tiff.subarray(range[0], range[0] + range[1]), mode);
  };
  const scrubExif = (at: number, raw: boolean) => {
    if (!at || !valid(at) || !u16(at)) return;
    for (const e of entries(at)) {
      if (!saysPlace(e)) continue;
      removed.add("text");
      blankValue(e);
    }
    if (mode === "private") {
      for (const e of entries(at)) {
        const tag = u16(e);
        if (!PRIVATE_TAGS.has(tag)) continue;
        if (tag === TAG.MakerNote && raw) {
          kept.add("maker-note");
          continue;
        }
        removed.add(tag === TAG.MakerNote ? "maker-note" : tag === TAG.CameraOwnerName ? "owner" : "serial");
        blankValue(e);
      }
    } else if (mode === "all") {
      removed.add("exif");
      if (!raw || !entries(at).some((e) => u16(e) === TAG.MakerNote)) return emptyIfd(at);
      kept.add("maker-note");
      for (const e of entries(at)) if (u16(e) !== TAG.MakerNote) blankValue(e);
    }
  };

  const ifd0 = u32(4);
  if (!valid(ifd0)) return result();
  if (role === "gps") {
    removed.add("gps");
    emptyIfd(ifd0);
    return result();
  }
  if (role === "exif") {
    scrubExif(ifd0, true);
    return result();
  }
  // A RAW file is developed from its maker notes and its camera's name. A DNG carries what it needs elsewhere.
  const exif0 = pointer(ifd0, TAG.ExifIFD);
  const raw =
    role === "raw" || (standalone && (u16(2) !== 0x2a || (exif0 !== 0 && valid(exif0) && pointer(exif0, TAG.MakerNote) !== 0 && !entries(ifd0).some((e) => u16(e) === DNG_VERSION))));

  // A TIFF can hold several pages, each with its own details; an EXIF block holds the photo's and its thumbnail's.
  for (let ifd = ifd0; ifd && valid(ifd); ) {
    seen.add(ifd);
    const list = entries(ifd);
    const next = u32(ifd + 2 + list.length * 12);
    const gpsAt = pointer(ifd, TAG.GPSIFD);
    if (gpsAt && valid(gpsAt) && u16(gpsAt) > 0) {
      removed.add("gps");
      emptyIfd(gpsAt);
    }
    scrubExif(pointer(ifd, TAG.ExifIFD), raw);
    for (const e of list) {
      const tag = u16(e);
      if (mode !== "all" && (tag === TAG.IPTC || tag === TAG.Photoshop)) {
        const range = entryData(e);
        const view = range && tiff.subarray(range[0], range[0] + range[1]);
        if (view && (tag === TAG.IPTC ? blankIptcPlaces(view) : blankPhotoshopPlaces(view))) removed.add("iptc");
      } else if (saysPlace(e)) {
        removed.add("text");
        blankValue(e);
      } else if (mode !== "gps" && tag === TAG.CameraSerialNumber) {
        removed.add("serial");
        blankValue(e);
      } else if (mode === "all" && raw && (tag === TAG.Make || tag === TAG.Model)) {
        kept.add("model");
      } else if (mode === "all" && (standalone || role === "raw" ? IFD0_DETAILS.has(tag) : tag !== TAG.ExifIFD && tag !== TAG.GPSIFD && tag !== TAG.Orientation)) {
        removed.add("details");
        blankValue(e);
      }
    }
    if (standalone) {
      ifd = next;
      continue;
    }
    if (mode === "all" && role === "whole") {
      // The thumbnail can show the photo before it was cropped.
      if (next && valid(next)) {
        const thumbAt = pointer(next, TAG.JPEGInterchangeFormat);
        const thumbLen = pointer(next, TAG.JPEGInterchangeFormatLength);
        if (thumbAt && thumbLen && thumbAt + thumbLen <= tiff.length) {
          tiff.fill(0, thumbAt, thumbAt + thumbLen);
          removed.add("thumbnail");
        }
        emptyIfd(next);
      }
      // Still a valid TIFF: an empty directory, or one that only says which way is up.
      const up = list.find((e) => u16(e) === TAG.Orientation);
      const entry = up !== undefined && u16(up + 8) > 1 ? tiff.slice(up, up + 12) : null;
      tiff.fill(0, ifd, ifd + 2 + list.length * 12 + 4);
      if (entry) {
        tiff[ifd + (le ? 0 : 1)] = 1;
        tiff.set(entry, ifd + 2);
      }
    }
    break;
  }
  return result();
}

/** Blank an XMP packet in place with spaces (still a valid, empty packet area). */
function blankRange(b: Uint8Array, r: { at: number; len: number }) {
  b.fill(0x20, r.at, r.at + r.len);
}

/** "+43.2965+005.3698/": the position a phone writes in a video. */
const ISO6709 = /[+-]\d{2}\.\d{2,}[+-]\d{3}\.\d{2,}(?:[+-]\d+(?:\.\d+)?)?(?:CRS\w+)?\//g;

/** Blank the position inside a video joined to a photo (motion photos), in place. */
function scrubVideo(b: Uint8Array): boolean {
  let found = false;
  const text = latin1.decode(b);
  for (const m of text.matchAll(ISO6709)) {
    b.fill(0x20, m.index, m.index + m[0].length);
    found = true;
  }
  // The 3GPP location box holds its numbers in binary.
  for (let i = text.indexOf("loci"); i >= 4; i = text.indexOf("loci", i + 4)) {
    const size = new DataView(b.buffer, b.byteOffset + i - 4).getUint32(0);
    if (size < 24 || size > 1024 || i - 4 + size > b.length) continue;
    b.fill(0, i + 4, i - 4 + size);
    b.set(enc.encode("free"), i);
    found = true;
  }
  return found;
}

// ── Strip ────────────────────────────────────────────────────────────────

export type StripMode = "all" | "gps" | "private";

export interface StripResult {
  bytes: Uint8Array;
  removed: string[];
  /** Details left in place because the file is useless without them (RAW), or "text": comments no rule can judge. */
  kept: string[];
}

/** A minimal EXIF holding only an orientation, so an un-rotated photo stays upright. */
function orientationOnly(o: number): Uint8Array {
  const t = new Uint8Array(8 + 2 + 12 + 4);
  t.set([0x49, 0x49, 0x2a, 0, 8, 0, 0, 0, 1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, o & 255, 0, 0, 0]);
  return t;
}

/** The PNG chunks that make the picture: everything else is dropped with "all". */
const PNG_IMAGE = new Set("IHDR PLTE IDAT IEND tRNS gAMA cHRM sRGB iCCP cICP mDCV mDCv cLLI cLLi sBIT bKGD hIST pHYs acTL fcTL fdAT".split(" "));
const WEBP_IMAGE = new Set(["VP8X", "VP8 ", "VP8L", "ALPH", "ANIM", "ANMF", "ICCP"]);

/** The GIF blocks that hold text or application data, with what they are; null when the file cannot be followed. */
function gifExtras(b: Uint8Array): { at: number; end: number; kind: "comment" | "xmp" | "app" }[] | null {
  const out: { at: number; end: number; kind: "comment" | "xmp" | "app" }[] = [];
  const table = (flags: number) => (flags & 0x80 ? 3 << ((flags & 7) + 1) : 0);
  const skip = (p: number) => {
    while (p < b.length && b[p]) p += b[p]! + 1;
    return p + 1;
  };
  let p = 13 + table(b[10]!);
  while (p < b.length) {
    if (b[p] === 0x3b) return out;
    if (b[p] === 0x2c) {
      p = skip(p + 10 + table(b[p + 9]!) + 1);
      continue;
    }
    if (b[p] !== 0x21) return null;
    const label = b[p + 1];
    const end = skip(p + 2);
    if (label === 0xfe) out.push({ at: p, end, kind: "comment" });
    if (label === 0xff && !/^(NETSCAPE2\.0|ANIMEXTS1\.0|ICCRGBG1012)$/.test(latin1.decode(b.subarray(p + 3, p + 14)))) out.push({ at: p, end, kind: ascii(b, p + 3, "XMP Data") ? "xmp" : "app" });
    p = end;
  }
  return null;
}

function without(b: Uint8Array, ranges: { at: number; end: number }[]): Uint8Array {
  const parts: Uint8Array[] = [];
  let p = 0;
  for (const r of ranges) {
    parts.push(b.subarray(p, r.at));
    p = r.end;
  }
  parts.push(b.subarray(p));
  return concat(parts);
}

/** The top-level boxes of an ISO media file (HEIC, AVIF, JPEG XL). */
function topBoxes(b: Uint8Array): { type: string; at: number; end: number; data: number }[] {
  const out: { type: string; at: number; end: number; data: number }[] = [];
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let p = 0;
  while (p + 8 <= b.length) {
    let size = v.getUint32(p);
    let data = p + 8;
    if (size === 1 && p + 16 <= b.length) {
      size = v.getUint32(p + 8) * 2 ** 32 + v.getUint32(p + 12);
      data = p + 16;
    } else if (size === 0) size = b.length - p;
    if (size < data - p || p + size > b.length) break;
    out.push({ type: latin1.decode(b.subarray(p + 4, p + 8)), at: p, end: p + size, data });
    p += size;
  }
  return out;
}

/** Where a JPEG begins at `from`, past any padding, or -1. Not further: a video has bytes that look like one. */
function jpegStart(b: Uint8Array, from: number): number {
  let p = from;
  while (p < b.length && !b[p]) p++;
  return b[p] === 0xff && b[p + 1] === 0xd8 && b[p + 2] === 0xff ? p : -1;
}

/** Remove metadata without re-encoding: the image data is untouched. */
export function strip(b: Uint8Array, mode: StripMode, orientation = 1): StripResult {
  const format = sniff(b);
  const removed = new Set<string>();
  const kept = new Set<string>();
  const note = (r: ScrubResult) => {
    for (const x of r.removed) removed.add(x);
    for (const x of r.kept) kept.add(x);
  };
  const done = (bytes: Uint8Array): StripResult => ({ bytes, removed: [...removed], kept: [...kept] });
  const upright = orientation !== 1 ? orientationOnly(orientation) : undefined;

  if (mode === "all" && format === "jpeg") {
    for (const s of allSegments(b)) {
      const k = kindOf(b, s);
      if (k === "jfif" && bareSegment(b, s).length < s.len) removed.add("thumbnail");
      if (k === "exif" || k === "xmp" || k === "iptc" || k === "comment" || k === "other-app" || k === "mpf") removed.add(k === "other-app" || k === "mpf" ? "app" : k);
    }
    const end = jpegEnd(b);
    if (b.subarray(end).some((x) => x !== 0)) removed.add("trailer");
    const keep = (k: string) => k === "jfif" || k === "icc" || k === "adobe" || k === "image";
    return done(rebuild(b, (k) => keep(k), upright ? [appSegment(0xe1, concat([EXIF_HEADER, upright]))] : [], end, true));
  }
  if (mode === "all" && format === "png") {
    for (const c of pngChunks(b)) {
      if (!PNG_IMAGE.has(c.type)) removed.add(c.type === "eXIf" ? "exif" : isPngXmp(b, c) ? "xmp" : c.type === "tIME" ? "time" : isPngText(c) ? "text" : "app");
    }
    return done(pngRebuild(b, (c) => PNG_IMAGE.has(c.type), upright ? [pngChunk("eXIf", upright)] : []));
  }
  if (mode === "all" && format === "webp") {
    for (const c of webpChunks(b)) {
      if (!WEBP_IMAGE.has(c.type)) removed.add(c.type === "EXIF" ? "exif" : c.type === "XMP " ? "xmp" : "app");
      if (c.type === "ANMF" && frameChunks(b, c).some((x) => !WEBP_IMAGE.has(x.type))) removed.add("app");
    }
    return done(webpRebuild(b, (c) => WEBP_IMAGE.has(c.type), upright, undefined, true));
  }
  if (format === "gif") {
    const extras = (gifExtras(b) ?? []).filter((x) => {
      if (mode === "all") return true;
      const found = latin1.decode(b.subarray(x.at, x.end));
      const personal = x.kind === "xmp" ? isPersonal(found, mode) : textIsPersonal("", found, mode);
      if (!personal && x.kind === "comment") kept.add("text");
      return personal;
    });
    for (const x of extras) removed.add(x.kind);
    return done(without(b, extras));
  }

  // Everything else is scrubbed in place on a copy.
  let out: Uint8Array = b.slice();
  if (format === "jpeg") {
    const gone = new Set<number>();
    for (const s of allSegments(out)) {
      const k = kindOf(out, s);
      if (k === "comment") {
        if (textIsPersonal("", latin1.decode(out.subarray(s.at + 4, s.at + s.len)), mode)) gone.add(s.at);
        else kept.add("text");
      }
      if (k === "exif") note(scrubTiff(out.subarray(s.at + 10, s.at + s.len), mode));
      if (k === "iptc" && blankPhotoshopPlaces(out.subarray(s.at + 4, s.at + s.len))) removed.add("iptc");
    }
    // XMP that gives something away goes entirely (it cannot be edited in place reliably).
    const xmp = allSegments(out)
      .filter((s) => kindOf(out, s) === "xmp")
      .map((s) => latin1.decode(out.subarray(s.at + 4, s.at + s.len)))
      .join("");
    // What is joined after the picture: a second JPEG or a video, with details of their own.
    const tail = out.subarray(jpegEnd(out));
    for (const at of embeddedTiffs(tail)) note(scrubTiff(tail.subarray(at), mode));
    for (const r of locateXmp(tail)) if (isPersonal(latin1.decode(tail.subarray(r.at, r.at + r.len)), mode)) blankRange(tail, r);
    if (scrubVideo(tail)) removed.add("gps");
    // Blanked and not cut out: other blocks say where each picture begins.
    for (let p = jpegStart(tail, 0); p >= 0; ) {
      const joined = tail.subarray(p);
      for (const s of allSegments(joined)) {
        if (kindOf(joined, s) !== "comment") continue;
        const words = joined.subarray(s.at + 4, s.at + s.len);
        if (!textIsPersonal("", latin1.decode(words), mode)) continue;
        words.fill(0x20);
        removed.add("comment");
      }
      p = jpegStart(tail, p + jpegEnd(joined));
    }
    if (gone.size) {
      out = rebuild(out, (_, s) => !gone.has(s.at));
      removed.add("comment");
    }
    if (isPersonal(xmp, mode)) {
      out = setMeta(out, { xmp: null });
      removed.add("xmp");
    }
    return done(out);
  }
  if (format === "png" || format === "webp") {
    const chunks = format === "png" ? pngChunks(out) : webpChunks(out);
    const dataOf = (c: Chunk) => out.subarray(c.at + 8, c.at + 8 + c.len);
    for (const c of chunks) {
      if (c.type !== "eXIf" && c.type !== "EXIF") continue;
      const data = dataOf(c);
      note(scrubTiff(ascii(data, 0, "Exif\0\0") ? data.subarray(6) : data, mode));
    }
    const xmp = chunks
      .filter((c) => c.type === "XMP " || isPngXmp(out, c))
      .map((c) => latin1.decode(dataOf(c)))
      .join("");
    if (format === "webp") {
      // Chunks of a kind WebP does not define, which readers skip: whatever they hold, not a place.
      const personal = (at: Uint8Array, c: Chunk) => !WEBP_IMAGE.has(c.type) && c.type !== "EXIF" && c.type !== "XMP " && textIsPersonal(c.type, latin1.decode(at.subarray(c.at + 8, c.at + 8 + c.len)), mode);
      const framed = chunks.some((c) => c.type === "ANMF" && frameChunks(out, c).some((x) => personal(dataOf(c), x)));
      if (framed || chunks.some((c) => personal(out, c))) {
        const raw = (type: string) => chunks.filter((c) => c.type === type).map((c) => dataOf(c))[0];
        out = webpRebuild(out, (c) => c.type !== "EXIF" && c.type !== "XMP " && !personal(out, c), raw("EXIF"), raw("XMP "), framed);
        removed.add("app");
      }
    }
    // A compressed packet cannot be looked into here: it goes too.
    const packed = format === "png" && pngChunks(out).some((c) => isPngXmp(out, c) && out[c.at + 8 + "XML:com.adobe.xmp\0".length] === 1);
    if (packed || isPersonal(xmp, mode)) {
      out = setMeta(out, { xmp: null });
      removed.add("xmp");
    }
    if (format === "png") {
      // In-place edits changed eXIf's bytes: fix its CRC. Old "Raw profile" text chunks carry EXIF too.
      const raw = pngChunks(out).filter((c) => isPngRawExif(out, c));
      if (raw.length) removed.add("exif");
      // Any other text is judged by its name and by what it says; one that cannot be opened goes.
      const personal = new Set<number>();
      for (const c of pngChunks(out)) {
        if (!isPngText(c) || isPngXmp(out, c) || isPngRawExif(out, c)) continue;
        const found = readPngText(out, c);
        if (!found || textIsPersonal(found.name, found.content, mode)) personal.add(c.at);
        else if (!MACHINE_TEXT.test(found.name)) kept.add("text");
      }
      if (personal.size) removed.add("text");
      out = pngRebuild(out, (c) => !isPngRawExif(out, c) && !personal.has(c.at));
      for (const c of pngChunks(out)) {
        if (c.type !== "eXIf") continue;
        new DataView(out.buffer, out.byteOffset).setUint32(c.at + 8 + c.len, crc32(out.subarray(c.at + 4, c.at + 8 + c.len)));
      }
    }
    return done(out);
  }

  // HEIC, AVIF, JPEG XL, TIFF and RAW.
  const standalone = (format === "tiff" || format === "raw") && tiffOrder(out) !== null;
  if (standalone) note(scrubTiff(out, mode, true));
  for (const at of embeddedTiffs(out, standalone ? 8 : 0)) {
    const box = boxBefore(out, at);
    const view = out.subarray(at);
    if (box === "CMT3") {
      if (mode !== "gps") kept.add("maker-note");
    } else if (box === "CMT4") note(scrubTiff(view, mode, false, "gps"));
    else if (box === "CMT2") note(scrubTiff(view, mode, false, "exif"));
    else if (box === "CMT1") note(scrubTiff(view, mode, false, "raw"));
    // A maker note kept for the RAW converter can hold a TIFF of its own (Nikon).
    else if (mode === "gps" || !kept.has("maker-note") || ascii(out, at - 6, "Exif\0\0")) note(scrubTiff(view, mode));
  }
  for (const r of locateXmp(out)) {
    if (mode === "all" || isPersonal(latin1.decode(out.subarray(r.at, r.at + r.len)), mode)) {
      blankRange(out, r);
      removed.add("xmp");
    }
  }
  if (format === "jxl") {
    const hidden = topBoxes(out).filter((x) => {
      const inner = x.type === "brob" ? latin1.decode(out.subarray(x.data, x.data + 4)) : x.type;
      // "jbrd" rebuilds the JPEG this file was made from, whatever it carried.
      if (x.type === "brob" || x.type === "jbrd") return inner === "Exif" || inner === "xml " || inner === "jumb" || inner === "jbrd";
      return mode === "all" && (inner === "Exif" || inner === "xml " || inner === "jumb");
    });
    for (const x of hidden) if (x.type !== "Exif" && x.type !== "xml ") removed.add(x.type === "brob" && ascii(out, x.data, "Exif") ? "exif" : x.type === "brob" && ascii(out, x.data, "xml ") ? "xmp" : "app");
    out = without(out, hidden);
  }
  if (mode === "all" && (format === "heic" || format === "avif")) {
    // Provenance records and the like: turned into free space, so no offset moves.
    for (const x of topBoxes(out)) {
      if (x.type !== "uuid") continue;
      out.fill(0, x.data, x.end);
      out.set(enc.encode("free"), x.at + 4);
      removed.add("app");
    }
  }
  return done(out);
}

const isPersonal = (xml: string, mode: StripMode) => xmpHasGps(xml) || (mode === "private" && XMP_PRIVATE.test(xml));

// ── Structure and size ───────────────────────────────────────────────────

export interface Block {
  /** "exif", "xmp", "icc", "iptc", "comment", "thumbnail", "image", "other"… */
  kind: string;
  /** Marker or chunk name as stored ("APP1", "eXIf", "EXIF"…). */
  name: string;
  size: number;
}

const JPEG_NAMES: Record<number, string> = { 0xdb: "DQT", 0xc4: "DHT", 0xdd: "DRI", 0xc0: "SOF0", 0xc1: "SOF1", 0xc2: "SOF2" };

/** The metadata-relevant blocks of a file, with their sizes. */
export function blocks(b: Uint8Array): Block[] {
  const format = sniff(b);
  if (format === "jpeg") {
    const { list, scanAt } = segments(b);
    const out = list.map((s): Block => {
      const k = kindOf(b, s);
      const name = s.marker >= 0xe0 && s.marker <= 0xef ? `APP${s.marker - 0xe0}` : s.marker === 0xfe ? "COM" : (JPEG_NAMES[s.marker] ?? `0x${s.marker.toString(16)}`);
      return { kind: k === "image" || k === "jfif" || k === "adobe" ? "image" : k === "other-app" ? "other" : k, name, size: s.len };
    });
    const end = jpegEnd(b);
    // Details between two scans, or just before the end.
    const inside = allSegments(b).slice(list.length).filter((s) => kindOf(b, s) !== "image");
    for (const s of inside) out.push({ kind: kindOf(b, s), name: s.marker === 0xfe ? "COM" : `APP${s.marker - 0xe0}`, size: s.len });
    out.push({ kind: "image", name: "SOS", size: inside.reduce((n, s) => n - s.len, end - scanAt) });
    if (end < b.length) out.push({ kind: "other", name: "after the picture", size: b.length - end });
    return out;
  }
  if (format === "png") {
    return pngChunks(b).map((c) => ({
      kind: c.type === "eXIf" ? "exif" : isPngXmp(b, c) ? "xmp" : c.type === "iCCP" ? "icc" : c.type === "tEXt" || c.type === "zTXt" || c.type === "iTXt" ? "comment" : c.type === "tIME" ? "other" : "image",
      name: c.type,
      size: c.len + 12,
    }));
  }
  if (format === "webp") {
    return webpChunks(b).map((c) => ({ kind: c.type === "EXIF" ? "exif" : c.type === "XMP " ? "xmp" : c.type === "ICCP" ? "icc" : "image", name: c.type.trim(), size: c.len + 8 }));
  }
  const out: Block[] = [];
  const exif = locateExif(b, format);
  if (exif && exif.at > 0) out.push({ kind: "exif", name: "Exif", size: exif.len });
  for (const x of locateXmp(b)) out.push({ kind: "xmp", name: "XMP", size: x.len });
  return out;
}

/** Whether the file carries an ICC colour profile. */
export function hasIcc(b: Uint8Array): boolean {
  return blocks(b).some((x) => x.kind === "icc") || (sniff(b) === "heic" || sniff(b) === "avif" ? latin1.decode(b.subarray(0, Math.min(b.length, 65536))).includes("colrprof") : false);
}

/** Pixel size from the header, without decoding. */
export function dimensions(b: Uint8Array, format: Format | null = sniff(b)): { width: number; height: number } | null {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  try {
    switch (format) {
      case "jpeg": {
        if (!isJpeg(b)) return null;
        for (const s of segments(b).list) {
          if (s.marker >= 0xc0 && s.marker <= 0xcf && s.marker !== 0xc4 && s.marker !== 0xc8 && s.marker !== 0xcc) {
            return { height: v.getUint16(s.at + 5), width: v.getUint16(s.at + 7) };
          }
        }
        return null;
      }
      case "png":
        return { width: v.getUint32(16), height: v.getUint32(20) };
      case "webp": {
        const i = webpInfo(b, webpChunks(b));
        return i ? { width: i.w, height: i.h } : null;
      }
      case "gif":
        return { width: v.getUint16(6, true), height: v.getUint16(8, true) };
      case "bmp":
        return { width: Math.abs(v.getInt32(18, true)), height: Math.abs(v.getInt32(22, true)) };
      case "qoi":
        return { width: v.getUint32(4), height: v.getUint32(8) };
      case "heic":
      case "avif": {
        // The largest "ispe" (image spatial extents) property is the primary image.
        let best: { width: number; height: number } | null = null;
        const limit = Math.min(b.length - 20, 1 << 20);
        for (let i = 4; i < limit; i++) {
          if (b[i] === 0x69 && ascii(b, i, "ispe")) {
            const w = v.getUint32(i + 8);
            const h = v.getUint32(i + 12);
            if (w && h && (!best || w * h > best.width * best.height)) best = { width: w, height: h };
          }
        }
        return best;
      }
      case "tiff":
      case "raw": {
        const le = tiffOrder(b);
        if (le === null) return null;
        const { u16, u32 } = reader(b, le);
        const at = u32(4);
        const n = u16(at);
        let width = 0;
        let height = 0;
        for (let i = 0; i < n; i++) {
          const e = at + 2 + i * 12;
          const tag = u16(e);
          const type = u16(e + 2);
          const val = type === 3 ? u16(e + 8) : u32(e + 8);
          if (tag === 256) width = val;
          if (tag === 257) height = val;
        }
        return width && height ? { width, height } : null;
      }
      default:
        return null;
    }
  } catch {
    return null;
  }
}
