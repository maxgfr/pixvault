// JPEG segment surgery: list, drop and insert APPn segments without touching
// the compressed image data, so metadata changes are lossless.

import { tiffOrientation } from "./exif-write.ts";

export interface Segment {
  marker: number;
  /** Offset of the 0xFF marker byte. */
  at: number;
  /** Whole segment length, marker included. */
  len: number;
}

export const isJpeg = (b: Uint8Array) => b[0] === 0xff && b[1] === 0xd8;

/** Segments from SOI up to (not including) the start of scan. */
export function segments(b: Uint8Array): { list: Segment[]; scanAt: number } {
  const list: Segment[] = [];
  let p = 2;
  while (p + 4 <= b.length) {
    if (b[p] !== 0xff) break;
    const marker = b[p + 1]!;
    if (marker === 0xff) {
      p++;
      continue;
    }
    if (marker === 0xda || marker === 0xd9) return { list, scanAt: p };
    const len = 2 + ((b[p + 2]! << 8) | b[p + 3]!);
    list.push({ marker, at: p, len });
    p += len;
  }
  return { list, scanAt: p };
}

/**
 * Where the picture ends: just after its EOI marker (the end of the file when
 * it is cut short). What follows is not the picture: a motion photo's video,
 * a depth map or a second JPEG, each with details of its own.
 */
export function jpegEnd(b: Uint8Array): number {
  let p = segments(b).scanAt;
  while (p + 1 < b.length) {
    if (b[p] !== 0xff) {
      p = b.indexOf(0xff, p);
      if (p < 0) break;
      continue;
    }
    const m = b[p + 1]!;
    if (m === 0xd9) return p + 2;
    // Stuffed bytes, fill bytes and restart markers belong to the compressed data.
    if (m === 0xff) p++;
    else if (m === 0 || (m >= 0xd0 && m <= 0xd7)) p += 2;
    // A progressive photo has tables and more scans in between.
    else p += 2 + ((b[p + 2]! << 8) | b[p + 3]!);
  }
  return b.length;
}

/**
 * What follows the first segments, up to `end`: the compressed data, cut at the segments that sit in it.
 * A comment or an EXIF block can stand between two scans or just before the end. Marker 0 is the
 * compressed data itself, marker 1 stray bytes that belong to nothing.
 */
export function scanSegments(b: Uint8Array, end = b.length): Segment[] {
  const out: Segment[] = [];
  let p = segments(b).scanAt;
  let data = false;
  while (p < end) {
    const m = b[p] === 0xff ? b[p + 1] : undefined;
    // Stuffed bytes, fill bytes and restart markers belong to the compressed data.
    if (m === undefined || m === 0 || m === 0xff || (m >= 0xd0 && m <= 0xd7)) {
      const at = p;
      for (p++; p < end; p++) {
        if (b[p] !== 0xff || p + 1 >= end) continue;
        const n = b[p + 1]!;
        if (n !== 0 && n !== 0xff && !(n >= 0xd0 && n <= 0xd7)) break;
      }
      out.push({ marker: data ? 0 : 1, at, len: p - at });
      continue;
    }
    const len = m === 0xd9 ? 2 : Math.min(end - p, 2 + ((b[p + 2]! << 8) | b[p + 3]!));
    out.push({ marker: m, at: p, len });
    data = m === 0xda;
    p += Math.max(2, len);
    // What comes after the picture is another matter (`jpegEnd`).
    if (m === 0xd9 && p < end) {
      out.push({ marker: 0, at: p, len: end - p });
      break;
    }
  }
  return out;
}

/** Every segment of the picture, wherever it stands. */
export const allSegments = (b: Uint8Array): Segment[] => [...segments(b).list, ...scanSegments(b, jpegEnd(b)).filter((s) => s.marker > 1)];

const ascii = (b: Uint8Array, at: number, s: string) => [...s].every((c, i) => b[at + i] === c.charCodeAt(0));

export type SegmentKind = "exif" | "xmp" | "icc" | "iptc" | "comment" | "jfif" | "adobe" | "mpf" | "other-app" | "image";

export function kindOf(b: Uint8Array, s: Segment): SegmentKind {
  const d = s.at + 4;
  if (s.marker === 0xe1 && ascii(b, d, "Exif\0")) return "exif";
  if (s.marker === 0xe1 && ascii(b, d, "http://ns.adobe.com/")) return "xmp";
  if (s.marker === 0xe2 && ascii(b, d, "ICC_PROFILE\0")) return "icc";
  if (s.marker === 0xe2 && ascii(b, d, "MPF\0")) return "mpf";
  if (s.marker === 0xed) return "iptc";
  if (s.marker === 0xfe) return "comment";
  if (s.marker === 0xe0 && ascii(b, d, "JFIF\0")) return "jfif";
  if (s.marker === 0xee && ascii(b, d, "Adobe")) return "adobe";
  // Reserved numbers (0x02 to 0xbf, 0xf0 to 0xf6, 0xf9 to 0xfd) draw nothing, whatever they hold.
  return s.marker === 0 || (s.marker >= 0xc0 && s.marker <= 0xdf) || s.marker === 0xf7 || s.marker === 0xf8 ? "image" : "other-app";
}

/**
 * A segment the picture needs, without what can hide in it: a JFIF header can hold a thumbnail (of the
 * photo before it was cropped), and both it and Adobe's can hold more bytes than they define.
 */
export function bareSegment(b: Uint8Array, s: Segment): Uint8Array {
  const kind = kindOf(b, s);
  const size = kind === "jfif" ? 14 : kind === "adobe" ? 12 : 0;
  if (!size || s.len <= size + 4) return b.subarray(s.at, s.at + s.len);
  const payload = b.slice(s.at + 4, s.at + 4 + size);
  if (kind === "jfif") payload.fill(0, 12);
  return appSegment(s.marker, payload);
}

/**
 * Rebuild the file keeping only the segments `keep` accepts, plus `insert` right after SOI. The
 * compressed data runs to `end`. `bare` also empties what is kept (`bareSegment`).
 */
export function rebuild(b: Uint8Array, keep: (kind: SegmentKind, s: Segment) => boolean, insert: Uint8Array[] = [], end = b.length, bare = false): Uint8Array {
  const { list } = segments(b);
  const bytesOf = (s: Segment) => (bare ? bareSegment(b, s) : b.subarray(s.at, s.at + s.len));
  const parts: Uint8Array[] = [b.subarray(0, 2)];
  // JFIF must stay first when present.
  const jfif = list.find((s) => kindOf(b, s) === "jfif");
  if (jfif) parts.push(bytesOf(jfif));
  parts.push(...insert);
  for (const s of [...list, ...scanSegments(b, end)]) {
    if (s === jfif) continue;
    if (keep(kindOf(b, s), s)) parts.push(bytesOf(s));
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** An APPn segment from its payload. */
export function appSegment(marker: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(payload.length + 4);
  out[0] = 0xff;
  out[1] = marker;
  out[2] = (payload.length + 2) >> 8;
  out[3] = (payload.length + 2) & 255;
  out.set(payload, 4);
  return out;
}

/** The TIFF payload of the EXIF segment (after "Exif\0\0"), or null. */
export function exifTiff(b: Uint8Array): Uint8Array | null {
  if (!isJpeg(b)) return null;
  const s = segments(b).list.find((x) => kindOf(b, x) === "exif");
  return s ? b.subarray(s.at + 10, s.at + s.len) : null;
}

/** EXIF orientation (1–8) of a JPEG, 1 when absent. */
export function jpegOrientation(b: Uint8Array): number {
  const t = exifTiff(b);
  return (t && tiffOrientation(t)) ?? 1;
}
