// What a decoder must get right besides the pixels: which way is up, which
// colours the numbers mean, and refusing what would not fit in memory.
import { expect, test } from "bun:test";
import { zlibSync } from "fflate";
import { decode, encode } from "./codecs.ts";
import { rotate90 } from "./geometry.ts";
import { profileOf, toSrgb } from "./icc.ts";
import { pngChunk } from "./meta/containers.ts";
import { parseTiff, put, serializeTiff, short, TAG } from "./meta/exif-write.ts";
import { MAX_PIXELS, pixelLimit, raster } from "./raster.ts";
import { diff, sample } from "./test/setup.ts";

/** An RGB profile: three primaries in XYZ (D50), one curve for the three: a gamma, or sRGB's own five numbers. */
function profile(primaries: number[][], gamma: number | number[]): Uint8Array {
  const tags = ["rXYZ", "gXYZ", "bXYZ", "rTRC", "gTRC", "bTRC"];
  const head = 132 + tags.length * 12;
  const out = new Uint8Array(head + 3 * 20 + 32);
  const v = new DataView(out.buffer);
  const put4 = (at: number, s: string) => out.set([...s].map((c) => c.charCodeAt(0)), at);
  v.setUint32(0, out.length);
  put4(16, "RGB XYZ ");
  put4(36, "acsp");
  v.setUint32(128, tags.length);
  tags.forEach((t, i) => {
    const e = 132 + i * 12;
    put4(e, t);
    v.setUint32(e + 4, i < 3 ? head + i * 20 : head + 60);
    v.setUint32(e + 8, i < 3 ? 20 : 32);
  });
  primaries.forEach((p, i) => {
    put4(head + i * 20, "XYZ ");
    p.forEach((x, k) => v.setInt32(head + i * 20 + 8 + k * 4, Math.round(x * 65536)));
  });
  if (typeof gamma !== "number") {
    put4(head + 60, "para");
    v.setUint16(head + 68, 3);
    gamma.forEach((x, k) => v.setInt32(head + 72 + k * 4, Math.round(x * 65536)));
    return out;
  }
  put4(head + 60, "curv");
  v.setUint32(head + 68, 1);
  v.setUint16(head + 72, Math.round(gamma * 256));
  return out;
}

const ADOBE_RGB = profile([[0.60974, 0.31111, 0.01947], [0.20528, 0.62567, 0.06087], [0.14919, 0.06322, 0.74457]], 2.2);
const COLOURS = [[200, 100, 50], [30, 160, 90], [60, 80, 210], [128, 128, 128], [240, 200, 180]];

async function swatches(icc: Uint8Array): Promise<Uint8Array> {
  const r = raster(COLOURS.length, 1);
  COLOURS.forEach((c, i) => r.data.set([...c, 255], i * 4));
  const png = await encode(r, "png");
  const chunk = pngChunk("iCCP", Uint8Array.from([97, 0, 0, ...zlibSync(icc)]));
  const out = new Uint8Array(png.length + chunk.length);
  out.set(png.subarray(0, 33));
  out.set(chunk, 33);
  out.set(png.subarray(33), 33 + chunk.length);
  return out;
}

test("Adobe RGB colours become the sRGB ones macOS's ColorSync gives", async () => {
  const r = await decode(await swatches(ADOBE_RGB));
  const expected = [[227, 100, 42], [0, 161, 85], [46, 79, 215], [129, 129, 129], [254, 201, 181]];
  expected.forEach((c, i) => c.forEach((x, k) => expect(Math.abs(r.data[i * 4 + k]! - x)).toBeLessThanOrEqual(2)));
});

test("Display P3 declared without a profile, and an sRGB profile that changes nothing", () => {
  const colr = Uint8Array.from([0, 0, 0, 19, 99, 111, 108, 114, 110, 99, 108, 120, 0, 12, 0, 13, 0, 1, 0x80]);
  const heic = new Uint8Array(64);
  heic.set(colr, 20);
  const r = raster(1, 1, [200, 100, 50, 255]);
  toSrgb(r, profileOf(heic, "heic"));
  [215, 93, 31].forEach((x, k) => expect(Math.abs(r.data[k]! - x)).toBeLessThanOrEqual(2));
  const same = sample(16, 16);
  const srgb = profile([[0.43607, 0.22249, 0.01392], [0.38515, 0.71687, 0.09708], [0.14307, 0.06061, 0.7141]], [2.4, 1 / 1.055, 0.055 / 1.055, 1 / 12.92, 0.04045]);
  const before = same.data.slice();
  toSrgb(same, srgb);
  expect(same.data).toEqual(before);
  // Nonsense in place of a profile leaves the pixels alone.
  toSrgb(same, Uint8Array.from({ length: 400 }, (_, i) => i));
  expect(same.data).toEqual(before);
});

test("a TIFF scanned on its side is turned upright", async () => {
  const doc = parseTiff(await encode(sample(16, 8), "tiff"))!;
  put(doc.ifd0, short(TAG.Orientation, 6, doc.le));
  // The strip follows the directory: point at it again once the directory has grown.
  const pixels = sample(16, 8);
  const strips = doc.ifd0.find((e) => e.tag === 273)!;
  const head = serializeTiff(doc).length;
  new DataView(strips.value.buffer).setUint32(0, head, doc.le);
  const tiff = new Uint8Array(head + pixels.data.length);
  tiff.set(serializeTiff(doc));
  tiff.set(pixels.data, head);
  const r = await decode(tiff, "scan.tif");
  expect([r.width, r.height]).toEqual([8, 16]);
  expect(diff(r, rotate90(pixels, 1))).toBe(0);
});

/** A RAW file whose main directory says how the camera was held, and whose preview says nothing. */
function sideways(preview: Uint8Array, orientation: number): Uint8Array {
  const head = 8 + 2 + 3 * 12 + 4;
  const out = new Uint8Array(head + preview.length);
  const v = new DataView(out.buffer);
  out.set([0x49, 0x49, 0x2a, 0]);
  v.setUint32(4, 8, true);
  v.setUint16(8, 3, true);
  [[0x0112, orientation], [0x0201, head], [0x0202, preview.length]].forEach(([tag, value], i) => {
    const e = 10 + i * 12;
    v.setUint16(e, tag!, true);
    v.setUint16(e + 2, 4, true);
    v.setUint32(e + 4, 1, true);
    v.setUint32(e + 8, value!, true);
  });
  out.set(preview, head);
  return out;
}

test("a RAW photo taken in portrait comes out in portrait", async () => {
  const landscape = await encode(sample(120, 80), "jpeg", { quality: 95 });
  const r = await decode(sideways(landscape, 6), "DSC_1.NEF");
  expect([r.width, r.height]).toEqual([80, 120]);
  // A preview the camera already turned stays as it is.
  const portrait = await encode(sample(80, 120), "jpeg", { quality: 95 });
  const p = await decode(sideways(portrait, 6), "DSC_2.NEF");
  expect([p.width, p.height]).toEqual([80, 120]);
});

test("a photo too large for the device is refused from its header, with a message", async () => {
  const png = await encode(sample(16, 8), "png");
  new DataView(png.buffer, png.byteOffset).setUint32(16, 40_000);
  new DataView(png.buffer, png.byteOffset).setUint32(20, 40_000);
  await expect(decode(png)).rejects.toThrow("40000×40000 is too large");
  // A phone's own 48 MP photo passes; a panorama that would close the tab does not.
  const iphone = { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 27_1 like Mac OS X)" };
  expect(pixelLimit(iphone)).toBeGreaterThan(8064 * 6048);
  expect(pixelLimit(iphone)).toBeLessThan(MAX_PIXELS);
  expect(pixelLimit({ deviceMemory: 2 })).toBeLessThan(pixelLimit({ deviceMemory: 4 }));
  expect(pixelLimit({ deviceMemory: 8 })).toBe(MAX_PIXELS);
});

test("a still taken from a long GIF does not decode the whole animation", async () => {
  const { decodeGifFrames, encodeGif } = await import("./gif.ts");
  const frame = { raster: sample(40, 30), delay: 40 };
  const gif = encodeGif(Array.from({ length: 5 }, () => frame));
  // The screen size is only a header field: 6000×6000 is fine once, not five times.
  new DataView(gif.buffer, gif.byteOffset).setUint16(6, 6000, true);
  new DataView(gif.buffer, gif.byteOffset).setUint16(8, 6000, true);
  expect(() => decodeGifFrames(gif)).toThrow("too large");
  expect(decodeGifFrames(gif, 1)).toHaveLength(1);
});
