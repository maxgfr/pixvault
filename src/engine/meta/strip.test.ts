// "The location is gone" in every place a location hides, checked with exifr
// and by looking for the bytes themselves.
import { expect, test } from "bun:test";
import exifr from "exifr";
import { unzlibSync, zlibSync } from "fflate";
import { decode, encode } from "../codecs.ts";
import { runs, type StripReport } from "../run/metadata.ts";
import type { Ctx } from "../run/types.ts";
import { diff, sample } from "../test/setup.ts";
import { pngChunk, setMeta, strip } from "./containers.ts";
import { ascii, buildExif, bytes, emptyDoc, parseTiff, put, serializeTiff, TAG, type TiffDoc, UNDEFINED } from "./exif-write.ts";
import { PHONE, photo } from "./fixtures.ts";
import { appSegment, jpegEnd, segments } from "./jpeg.ts";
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

/** A text chunk of each kind: plain, compressed, international, international and compressed. */
const pngTexts = (name: string, value: string) => [
  pngChunk("tEXt", join(name, [0], value)),
  pngChunk("zTXt", join(name, [0, 0], zlibSync(enc.encode(value)))),
  pngChunk("iTXt", join(name, [0, 0, 0], "en", [0], name, [0], enc.encode(value))),
  pngChunk("iTXt", join(name, [0, 1, 0], "en", [0], name, [0], zlibSync(enc.encode(value)))),
];
const gunzipped = (b: Uint8Array) => {
  // Whatever is still packed in there, opened.
  const out = [text(b)];
  for (let i = 0; i + 1 < b.length; i++) {
    if (b[i] !== 0x78 || b[i + 1] !== 0x9c) continue;
    try {
      out.push(text(unzlibSync(b.subarray(i))));
    } catch {}
  }
  return out.join("\n");
};

test("png: a text field that names a place goes with the location, and the others are said to stay", async () => {
  const png = await photo("png", { ...PHONE, gps: undefined });
  const iend = png.length - 12;
  const insert = (chunk: Uint8Array, at: number) => join(png.subarray(0, at), chunk, png.subarray(at));
  for (const [name, value] of [
    ["Location", "Paris"],
    ["exif:GPSLatitude", "48/1"],
    ["Comment", "Seen at 48.8584, 2.2945"],
    ["Description", "City: Paris"],
  ] as const) {
    // Before the picture, and after it.
    for (const at of [33, iend]) {
      for (const [kind, chunk] of pngTexts(name, value).entries()) {
        for (const mode of ["gps", "private", "all"]) {
          const r = await run("a.png", insert(chunk, at), mode);
          const where = `${name}, kind ${kind}, at ${at}, ${mode}`;
          expect(r.report.removed, where).toContain("text");
          expect(gunzipped(r.bytes), where).not.toContain(value);
          expect(diff(await decode(r.bytes), await decode(png)), where).toBe(0);
        }
      }
    }
  }
  // One that cannot be opened cannot be trusted.
  expect((await run("a.png", insert(pngChunk("zTXt", join("Notes", [0, 0], "not zlib")), 33), "gps")).report.removed).toContain("text");
  // No place in it as far as can be told: it stays, and the report says so.
  const other = await run("a.png", insert(pngTexts("Comment", "For Ana")[0]!, 33), "gps");
  expect(text(other.bytes)).toContain("For Ana");
  expect(other.report).toMatchObject({ removed: [], kept: ["text"] });
  // What a program writes by itself is not worth a word.
  expect((await run("a.png", insert(pngTexts("Software", "GIMP")[0]!, 33), "gps")).report.kept).toEqual([]);
});

const comment = (s: string) => appSegment(0xfe, enc.encode(s));

/** A JPEG of two scans, as a progressive one, with `extra` before the first, between both and before the end. */
async function commented(extra: Uint8Array) {
  const b = await encode(sample(64, 48), "jpeg");
  const cuts = [segments(b).scanAt];
  for (let p = cuts[0]! + 2; p + 1 < b.length; p++) if (b[p] === 0xff && b[p + 1] === 0xda) cuts.push(p);
  cuts.push(jpegEnd(b) - 2);
  const places = [2, ...cuts];
  const marked = join(...places.flatMap((at, i) => [b.subarray(i ? places[i - 1] : 0, at), extra]), b.subarray(places.at(-1)));
  return { b, marked, places: places.length };
}

test("jpeg: 'everything' finds a comment or an EXIF block wherever it stands", async () => {
  for (const extra of [comment("Location: Paris"), appSegment(0xe1, join("Exif\0\0", buildExif(PHONE))), appSegment(0xec, enc.encode("Paris")), join([0xff, 0xf0, 0, 7], "Paris")]) {
    const { b, marked, places } = await commented(extra);
    expect(places).toBeGreaterThan(2);
    const { bytes } = await run("a.jpg", marked, "all");
    expect(bytes).toEqual((await run("a.jpg", b, "all")).bytes);
    expect(text(bytes)).not.toContain("Paris");
    expect(diff(await decode(bytes), await decode(b))).toBe(0);
  }
});

test("jpeg: a comment that names a place goes with the location, wherever it stands", async () => {
  const { b, marked } = await commented(comment("Location: Paris"));
  const gps = await run("a.jpg", marked, "gps");
  expect(gps.report.removed).toEqual(["comment"]);
  expect(gps.bytes).toEqual(b);
  const exif = await commented(appSegment(0xe1, join("Exif\0\0", buildExif(PHONE))));
  expect(text((await run("a.jpg", exif.marked, "gps")).bytes)).not.toContain(PLACE);
  const other = await run("a.jpg", (await commented(comment("For Ana"))).marked, "gps");
  expect(other.report).toMatchObject({ removed: [], kept: ["text"] });
});

test("jpeg: the headers that stay hold nothing more than they should", async () => {
  const b = await encode(sample(64, 48), "jpeg");
  const rest = b.subarray(2);
  const jfif = appSegment(0xe0, join("JFIF\0", [1, 1, 0, 0, 1, 0, 1, 1, 1], "RGB", "Paris"));
  const adobe = appSegment(0xee, join("Adobe", [0, 100, 0, 0, 0, 0, 1], "Paris"));
  // Its own header, if it has one, comes second here: readers take the first.
  const { bytes, report } = await run("a.jpg", join(b.subarray(0, 2), jfif, adobe, rest), "all");
  expect(text(bytes)).not.toContain("Paris");
  expect(report.removed).toContain("thumbnail");
  expect(diff(await decode(bytes), await decode(b))).toBe(0);
});

test("webp: the frames of an animation, unknown chunks and bare XMP hide no place", async () => {
  const chunk = (type: string, data: Uint8Array) => join(type, [data.length & 255, data.length >> 8, 0, 0], data, data.length & 1 ? [0] : []);
  const riff = (...chunks: Uint8Array[]) => {
    const body = join("WEBP", ...chunks);
    return join("RIFF", [body.length & 255, body.length >> 8, 0, 0], body);
  };
  const still = await encode(sample(16, 8), "webp", { lossless: true });
  const image = still.subarray(12);
  const note = chunk("NOTE", enc.encode("Location: Paris"));
  const frame = (...inside: Uint8Array[]) => chunk("ANMF", join([0, 0, 0, 0, 0, 0, 15, 0, 0, 7, 0, 0, 100, 0, 0, 0], ...inside));
  const head = (flags: number) => chunk("VP8X", Uint8Array.from([flags, 0, 0, 0, 15, 0, 0, 7, 0, 0]));
  const loop = chunk("ANIM", new Uint8Array(6));
  const animated = riff(head(0x02), loop, frame(image, note), note);
  const clean = riff(head(0x02), loop, frame(image));
  for (const mode of ["gps", "all"]) {
    const { bytes, report } = await run("a.webp", animated, mode);
    expect(report.removed, mode).toEqual(["app"]);
    expect(bytes, mode).toEqual(clean);
  }
  // XMP without its usual envelope is XMP all the same.
  const xmp = chunk("XMP ", enc.encode('<rdf:RDF><rdf:Description exif:GPSLatitude="48,51.5N"/></rdf:RDF>'));
  expect(text((await run("b.webp", riff(head(0x04), image, xmp), "gps")).bytes)).not.toContain("GPSLatitude");
});

test("a description or a user comment that names a place goes with the location", async () => {
  const utf16 = (s: string) => join(...[...s].map((c) => [c.charCodeAt(0), 0]));
  const xpComment = 0x9c9c;
  const written = async (s: string) => {
    const doc = parseTiff(buildExif({ ...PHONE, gps: undefined }))!;
    put(doc.ifd0, ascii(TAG.ImageDescription, s));
    put(doc.ifd0, bytes(xpComment, [...utf16(s)]));
    put(doc.exif, bytes(TAG.UserComment, [...join("UNICODE\0", utf16(s))], UNDEFINED));
    return setMeta(await encode(sample(64, 48), "jpeg"), { exif: serializeTiff(doc) });
  };
  for (const mode of ["gps", "private"]) {
    const { bytes: b, report } = await run("a.jpg", await written("Location: 48.8584, 2.2945"), mode);
    expect(report.removed).toContain("text");
    expect(text(b).replaceAll("\0", "")).not.toContain("48.8584");
    expect((await readMeta(b)).model).toBe("iPhone 15 Pro");
    const other = await written("The harbour");
    expect(text((await run("a.jpg", other, mode)).bytes)).toBe(text(other));
  }
});

test("jpeg: a comment in the picture joined after the first one goes too", async () => {
  const first = await encode(sample(64, 48), "jpeg");
  const second = join(first.subarray(0, 2), comment("Location: Paris"), first.subarray(2));
  const { bytes: b, report } = await run("a.jpg", join(first, second), "gps");
  expect(report.removed).toEqual(["comment"]);
  expect(text(b)).not.toContain("Paris");
  // The positions other blocks refer to stay true.
  expect(b.length).toBe(first.length + second.length);
});
