// "The location is gone" in every place a location hides, checked with exifr
// and by looking for the bytes themselves.
import { expect, test } from "bun:test";
import exifr from "exifr";
import { zlibSync } from "fflate";
import { decode, encode } from "../codecs.ts";
import { runs, type StripReport } from "../run/metadata.ts";
import type { Ctx } from "../run/types.ts";
import { diff, sample } from "../test/setup.ts";
import { pngChunk, setMeta, strip } from "./containers.ts";
import { ascii, buildExif, bytes, emptyDoc, parseTiff, put, serializeTiff, TAG, type TiffDoc, UNDEFINED } from "./exif-write.ts";
import { PHONE, photo } from "./fixtures.ts";
import { appSegment } from "./jpeg.ts";
import { readMeta } from "./read.ts";

const ctx: Ctx = { progress() {}, check() {} };
const enc = new TextEncoder();
const join = (...parts: (Uint8Array | number[] | string)[]) => {
  const list = parts.map((p) => (typeof p === "string" ? Uint8Array.from(p, (c) => c.charCodeAt(0)) : Uint8Array.from(p)));
  const out = new Uint8Array(list.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of list) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};
const u32 = (n: number) => [n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255];
const box = (type: string, ...data: (Uint8Array | number[] | string)[]) => {
  const body = join(...data);
  return join(u32(body.length + 8), type, body);
};
const text = (b: Uint8Array) => new TextDecoder("latin1").decode(b);
/** The degrees, minutes and seconds of PHONE, as any EXIF writes them (little-endian rationals). */
const PLACE = text(buildExif(PHONE).subarray(-60)).slice(0, 24);
const run = async (name: string, b: Uint8Array, remove: string) => {
  const r = await runs.strip!([{ name, bytes: b }], { remove }, ctx);
  return { bytes: r.files[0]!.bytes, report: r.report as StripReport };
};

const FILLER = new Uint8Array(200).fill(7);
const ftyp = (brand: string) => box("ftyp", brand, [0, 0, 0, 0], brand);

test("heic, avif: an Exif item without the optional header is cleaned too", async () => {
  for (const brand of ["heic", "avif"]) {
    // HEIF stores a 4-byte offset, then the TIFF, at once when that offset is 0.
    const b = join(ftyp(brand), FILLER, [0, 0, 0, 0], buildExif(PHONE), FILLER);
    expect((await readMeta(b)).gps?.lat).toBeCloseTo(43.296482, 5);
    const gps = await run(`a.${brand}`, b, "gps");
    expect(gps.report.removed).toEqual(["gps"]);
    expect(gps.bytes.length).toBe(b.length);
    expect((await readMeta(gps.bytes)).gps).toBeUndefined();
    expect((await readMeta(gps.bytes)).model).toBe("iPhone 15 Pro");
    const all = await run(`a.${brand}`, b, "all");
    expect(text(all.bytes)).not.toContain("iPhone");
  }
});

const jxl = (...boxes: Uint8Array[]) => join(box("JXL ", [0x0d, 0x0a, 0x87, 0x0a]), ftyp("jxl "), ...boxes);

test("jpeg xl: Exif, XMP, packed and rebuild boxes lose the location, the image stays", async () => {
  const image = box("jxlc", FILLER);
  const xmp = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><exif:GPSLatitude>43,17.79N</exif:GPSLatitude></x:xmpmeta>';
  const b = jxl(box("Exif", [0, 0, 0, 0], buildExif(PHONE)), box("xml ", xmp), box("brob", "Exif", [1, 2, 3]), box("jbrd", [4, 5, 6]), image);
  expect((await readMeta(b)).gps).toBeDefined();
  for (const mode of ["gps", "all"]) {
    const { bytes, report } = await run("a.jxl", b, mode);
    expect(report.removed).toContain("gps");
    expect((await readMeta(bytes)).gps).toBeUndefined();
    expect(text(bytes)).not.toContain("43,17.79N");
    expect(text(bytes)).not.toContain("brob");
    expect(text(bytes)).not.toContain("jbrd");
    expect(text(bytes)).toContain(text(image));
  }
  expect((await readMeta((await run("a.jxl", b, "gps")).bytes)).model).toBe("iPhone 15 Pro");
});

/** A CR3: each directory in a box of its own. */
function cr3() {
  const whole = parseTiff(buildExif({ ...PHONE, make: "Canon", model: "Canon EOS R6" }))!;
  const only = (ifd0: TiffDoc["ifd0"]) => serializeTiff({ ...emptyDoc(true), ifd0 });
  const maker = only([ascii(0x0095, "RF24-105mm"), bytes(0x4001, [...Array(40).keys()], UNDEFINED)]);
  return join(ftyp("crx "), box("moov", box("CMT1", only(whole.ifd0)), box("CMT2", only(whole.exif)), box("CMT3", maker), box("CMT4", only(whole.gps))), FILLER);
}

test("cr3: details are read from their boxes, and the location goes", async () => {
  const b = cr3();
  const m = await readMeta(b);
  expect(m.model).toBe("Canon EOS R6");
  expect(m.taken).toBe(PHONE.taken!);
  expect(m.gps?.lon).toBeCloseTo(5.36978, 5);
  const { bytes, report } = await run("IMG_1.CR3", b, "gps");
  expect(report.removed).toContain("gps");
  const after = await readMeta(bytes);
  expect(after.gps).toBeUndefined();
  expect(after.model).toBe("Canon EOS R6");
  expect(after.taken).toBe(PHONE.taken!);
});

test("orf, rw2: Olympus and Panasonic files write another number in the TIFF header", async () => {
  for (const [name, magic] of [
    ["P1.ORF", "IIRO"],
    ["P1.RW2", "IIU\0"],
  ] as const) {
    const b = join(magic, buildExif(PHONE).subarray(4), FILLER);
    const m = await readMeta(b);
    expect(m.model).toBe("iPhone 15 Pro");
    expect(m.gps?.lat).toBeCloseTo(43.296482, 5);
    const { bytes, report } = await run(name, b, "gps");
    expect(report.removed).toEqual(["gps"]);
    expect((await readMeta(bytes)).gps).toBeUndefined();
  }
});

test("a RAW file keeps what it is developed from; a DNG does not need it", async () => {
  const doc = parseTiff(buildExif({ ...PHONE, make: "NIKON", model: "NIKON Z 6" }))!;
  put(doc.exif, bytes(TAG.MakerNote, Array(64).fill(0x5a), UNDEFINED));
  const nef = await run("a.nef", serializeTiff(doc), "all");
  expect(text(nef.bytes)).toContain("Z".repeat(64));
  expect((await readMeta(nef.bytes)).model).toBe("NIKON Z 6");
  expect((await readMeta(nef.bytes)).gps).toBeUndefined();
  expect((await readMeta(nef.bytes)).taken).toBeUndefined();
  expect(nef.report.kept.sort()).toEqual(["maker-note", "model"]);
  put(doc.ifd0, bytes(0xc612, [1, 4, 0, 0]));
  const dng = await run("a.dng", serializeTiff(doc), "all");
  expect(text(dng.bytes)).not.toContain("Z".repeat(64));
  expect(dng.report.kept).toEqual([]);
});

/** A motion photo: a picture, a second one (its depth or gain map), then a video that says where it was filmed. */
async function motionPhoto() {
  const video = join(ftyp("mp42"), box("moov", box("udta", box("\xa9xyz", [0, 18, 0x15, 0xc7], "+43.2965+005.3698/"))), box("mdat", FILLER));
  const first = await photo("jpeg");
  return { first, bytes: join(first, await photo("jpeg"), video) };
}

test("jpeg: the picture and the video joined to a motion photo are cleaned with it", async () => {
  const { first, bytes: b } = await motionPhoto();
  const gps = await run("MVIMG_1.jpg", b, "gps");
  expect(gps.bytes.length).toBe(b.length);
  expect(text(gps.bytes)).not.toContain("+43.2965+005.3698/");
  expect((await exifr.gps(Buffer.from(gps.bytes.subarray(first.length)))) ?? undefined).toBeUndefined();
  expect(text(gps.bytes)).not.toContain(PLACE);
  const all = await run("MVIMG_1.jpg", b, "all");
  expect(all.report.removed).toContain("trailer");
  expect(all.bytes.length).toBeLessThan(first.length);
  expect(text(all.bytes)).not.toContain("ftyp");
  expect(diff(await decode(all.bytes), await decode(first))).toBe(0);
});

/** Photoshop's APP13 segment with these IPTC datasets. */
const iptc = (sets: [number, string][]) => {
  const data = join(...sets.map(([id, s]) => join([0x1c, 2, id, 0, s.length], s)));
  return appSegment(0xed, join("Photoshop 3.0\0", "8BIM", [4, 4, 0, 0], u32(data.length), data, data.length & 1 ? [0] : []));
};

test("jpeg: the town and the country in IPTC are a location too", async () => {
  const b = await photo("jpeg");
  const marked = join(b.subarray(0, 2), iptc([[80, "Ana"], [90, "Marseille"], [95, "Provence"], [101, "France"]]), b.subarray(2));
  const { bytes, report } = await run("a.jpg", marked, "gps");
  expect(report.removed.sort()).toEqual(["gps", "iptc"]);
  const m = await exifr.parse(Buffer.from(bytes), { iptc: true });
  expect(m.Byline).toBe("Ana");
  for (const place of ["Marseille", "Provence", "France"]) expect(text(bytes)).not.toContain(place);
});

test("private mode removes the serial number Lightroom repeats in XMP", async () => {
  const b = await photo("jpeg", { ...PHONE, gps: undefined }, { description: "x" }, "<aux:SerialNumber>SN-778</aux:SerialNumber>");
  expect(text((await run("a.jpg", b, "private")).bytes)).not.toContain("SN-778");
  expect(text((await run("a.jpg", b, "gps")).bytes)).toContain("SN-778");
});

test("png, webp: 'everything' also covers chunks pixvault does not know", async () => {
  const png = await photo("png");
  const iend = png.length - 12;
  const marked = join(png.subarray(0, iend), pngChunk("caBX", enc.encode("Signed by Ana")), png.subarray(iend), "after the end: Ana");
  const r = await run("a.png", marked, "all");
  expect(text(r.bytes)).not.toContain("Ana");
  expect(diff(await decode(r.bytes), await decode(png))).toBe(0);
  const webp = setMeta(await photo("webp"), {});
  const extra = join(webp, "C2PA", [4, 0, 0, 0], "Anaa");
  new DataView(extra.buffer).setUint32(4, extra.length - 8, true);
  expect(text((await run("a.webp", extra, "all")).bytes)).not.toContain("Anaa");
});

test("png: XMP that is compressed cannot hide the location", async () => {
  const png = await photo("png", { ...PHONE, gps: undefined });
  const packed = pngChunk("iTXt", join("XML:com.adobe.xmp\0", [1, 0, 0, 0], zlibSync(enc.encode("<x:xmpmeta><exif:GPSLatitude>43,17.79N</exif:GPSLatitude></x:xmpmeta>"))));
  const r = await run("a.png", join(png.subarray(0, 33), packed, png.subarray(33)), "gps");
  expect(r.report.removed).toEqual(["xmp"]);
  expect(text(r.bytes)).not.toContain("com.adobe.xmp");
});

test("a rotated PNG or WebP stays marked as rotated once everything is removed", async () => {
  for (const format of ["png", "webp"] as const) {
    const { bytes } = await run(`a.${format}`, await photo(format, { ...PHONE, orientation: 6 }), "all");
    const m = await readMeta(bytes);
    expect(m.orientation).toBe(6);
    expect(m.make).toBeUndefined();
  }
});

test("gif: comments and application data go, the animation stays", async () => {
  const { encodeGif, decodeGifFrames } = await import("../gif.ts");
  const gif = encodeGif([sample(16, 8), sample(16, 8)].map((raster) => ({ raster, delay: 100 })));
  const at = gif.length - 1;
  const b = join(gif.subarray(0, at), [0x21, 0xfe, 8], "Made/Ana", [0], gif.subarray(at));
  const r = await run("a.gif", b, "all");
  expect(r.report.removed).toEqual(["comment"]);
  expect(r.bytes).toEqual(gif);
  expect(decodeGifFrames(r.bytes)).toHaveLength(2);
});

test("a photo cut short in transit keeps the part it has", async () => {
  const png = await encode(sample(64, 48), "png");
  const cut = png.subarray(0, png.length - 40);
  expect(strip(cut, "all").bytes).toEqual(Uint8Array.from(cut));
});

test("webp: changing the date keeps the accents of the XMP", async () => {
  const b = await photo("webp", PHONE, { description: "Été à Cassis" });
  const r = await runs["edit-meta"]!([{ name: "a.webp", bytes: b }], { date: "2024-07-14 18:30" }, ctx);
  expect((await readMeta(r.files[0]!.bytes)).description).toBe("Été à Cassis");
});

test("jpeg: details too long for the format are refused, never dropped in silence", async () => {
  const doc = parseTiff(buildExif(PHONE))!;
  put(doc.exif, bytes(TAG.MakerNote, Array(63_500).fill(1), UNDEFINED));
  doc.thumbnail = undefined;
  const long = setMeta(await photo("jpeg", {}), { exif: serializeTiff(doc) });
  const edit = runs["edit-meta"]!([{ name: "a.jpg", bytes: long }], { description: "x".repeat(4000) }, ctx);
  await expect(edit).rejects.toThrow("too long");
});
