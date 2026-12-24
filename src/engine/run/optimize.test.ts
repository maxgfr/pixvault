import { expect, test } from "bun:test";
import { decode, encode } from "../codecs.ts";
import { sniff } from "../formats.ts";
import { setMeta } from "../meta/containers.ts";
import { buildExif } from "../meta/exif-write.ts";
import { PHONE, photo } from "../meta/fixtures.ts";
import { readMeta } from "../meta/read.ts";
import { noisy, sample } from "../test/setup.ts";
import { runs, type CompressReport, type ConvertReport } from "./optimize.ts";
import type { Ctx } from "./types.ts";

const ctx: Ctx = { progress() {}, check() {} };

test("never returns a bigger file: a small JPEG comes back byte for byte", async () => {
  const small = await encode(sample(64, 48), "jpeg", { quality: 20 });
  const r = await runs.compress!([{ name: "small.jpg", bytes: small }], { mode: "quality", quality: 95, format: "keep" }, ctx);
  expect(r.files[0]!.bytes).toEqual(small);
  const rep = (r.report as CompressReport[])[0]!;
  expect(rep.kept).toBe(true);
  expect(rep.note).toBe("kept-original");
});

test("size mode reaches the target on a noisy photo", async () => {
  const big = await encode(noisy(256, 192), "png");
  const target = 12;
  const r = await runs.compress!([{ name: "noisy.png", bytes: big }], { mode: "size", targetKb: target, format: "jpeg" }, ctx);
  const out = r.files[0]!;
  expect(sniff(out.bytes)).toBe("jpeg");
  expect(out.bytes.length).toBeLessThanOrEqual(target * 1024);
  expect(out.name).toBe("noisy.jpg");
});

test("size mode shrinks the photo when even the lowest quality is too big", async () => {
  const big = await encode(noisy(1024, 768), "png");
  const r = await runs.compress!([{ name: "n.png", bytes: big }], { mode: "size", targetKb: 4, format: "jpeg" }, ctx);
  const rep = (r.report as CompressReport[])[0]!;
  expect(r.files[0]!.bytes.length).toBeLessThanOrEqual(4 * 1024);
  expect(rep.note).toBe("downscaled");
  expect(rep.width).toBeLessThan(1024);
});

test("auto keeps the smallest of the candidates", async () => {
  const img = noisy(160, 120);
  const png = await encode(img, "png");
  const r = await runs.compress!([{ name: "p.png", bytes: png }], { mode: "quality", quality: 70, format: "auto" }, ctx);
  const out = r.files[0]!;
  const sizes = await Promise.all(
    (["webp", "jpeg"] as const).map(async (f) => (await encode(await decode(png), f, { quality: 70 })).length),
  );
  expect(["webp", "avif", "jpeg"]).toContain(sniff(out.bytes)!);
  expect(out.bytes.length).toBeLessThanOrEqual(Math.min(...sizes));
});

test("lossless mode keeps JPEGs untouched and makes PNG pixel-identical", async () => {
  const jpg = await encode(sample(), "jpeg", { quality: 90 });
  const r = await runs.compress!([{ name: "a.jpg", bytes: jpg }], { mode: "lossless", format: "keep" }, ctx);
  expect((r.report as CompressReport[])[0]!.note).toBe("lossless-jpeg");
  const img = sample(80, 60);
  const fat = await (await import("../codecs.ts")).encodePngFast(img);
  const p = await runs.compress!([{ name: "b.png", bytes: fat }], { mode: "lossless", format: "keep" }, ctx);
  const back = await decode(p.files[0]!.bytes);
  expect(back.data).toEqual(img.data);
});

test("lossless never means a JPEG written again", async () => {
  const veil = await encode(sample(64, 48, true), "png");
  await expect(runs.compress!([{ name: "veil.png", bytes: veil }], { mode: "lossless", format: "jpeg" }, ctx)).rejects.toThrow("without loss");
  const jpg = await encode(sample(), "jpeg");
  await expect(runs.compress!([{ name: "a.jpg", bytes: jpg }], { mode: "lossless", format: "keep", maxSide: 32 }, ctx)).rejects.toThrow("without loss");
  const gif = await encode(sample(), "gif");
  await expect(runs.compress!([{ name: "a.gif", bytes: gif }], { mode: "lossless", format: "keep", maxSide: 32 }, ctx)).rejects.toThrow("without loss");
  // A JPEG asked to stay one is left as it is.
  const same = await runs.compress!([{ name: "a.jpg", bytes: jpg }], { mode: "lossless", format: "jpeg" }, ctx);
  expect((same.report as CompressReport[])[0]!.note).toBe("lossless-jpeg");
});

test("maxSide shrinks the photo", async () => {
  const png = await encode(noisy(300, 200), "png");
  const r = await runs.compress!([{ name: "x.png", bytes: png }], { mode: "quality", quality: 80, format: "webp", maxSide: 150 }, ctx);
  const back = await decode(r.files[0]!.bytes);
  expect([back.width, back.height]).toEqual([150, 100]);
});

test("convert writes every format", async () => {
  const src = await encode(sample(48, 32), "png");
  for (const to of ["jpeg", "png", "webp", "avif", "jxl", "gif", "tiff", "bmp", "ico", "qoi"] as const) {
    const r = await runs.convert!([{ name: "s.png", bytes: src }], { to }, ctx);
    expect(sniff(r.files[0]!.bytes, r.files[0]!.name)).toBe(to);
    expect((r.report as ConvertReport[])[0]!.to).toBe(to);
  }
  const pdf = await runs.convert!([{ name: "s.png", bytes: src }], { to: "pdf" }, ctx);
  expect(new TextDecoder().decode(pdf.files[0]!.bytes.subarray(0, 5))).toBe("%PDF-");
  expect(pdf.files[0]!.name).toBe("s.pdf");
});

test("compressing a HEIC 'as the same format' picks the most compact writable one and says why", async () => {
  const { runTool } = await import("./index.ts");
  const bytes = new Uint8Array(await Bun.file(new URL("../../../fixtures/sample.heic", import.meta.url)).arrayBuffer());
  const ctx = { progress() {}, check() {} };
  const keepMeta = await runTool("compress", [{ name: "IMG_0001.HEIC", bytes }], { mode: "quality", quality: 78, format: "keep", metadata: "no-gps" }, ctx);
  const r = (keepMeta.report as { format: string; note?: string }[])[0]!;
  expect(["webp", "jpeg"]).toContain(r.format);
  expect(r.note).toBe("source-unwritable");
  const strip = await runTool("compress", [{ name: "IMG_0001.HEIC", bytes }], { mode: "quality", quality: 78, format: "keep", metadata: "strip" }, ctx);
  expect(["webp", "jpeg", "avif"]).toContain((strip.report as { format: string }[])[0]!.format);
});

test("a photo kept as it is, or put in a PDF, still loses its location", async () => {
  const text = (b: Uint8Array) => new TextDecoder("latin1").decode(b);
  const src = await photo("jpeg", { ...PHONE, orientation: 6 });
  const input = [{ name: "IMG_1.jpg", bytes: src }];
  for (const o of [{ mode: "quality", quality: 95, format: "keep" }, { mode: "lossless", format: "keep" }, { mode: "size", targetKb: 500, format: "keep" }]) {
    const r = await runs.compress!(input, o, ctx);
    expect((r.report as CompressReport[])[0]!.kept).toBe(true);
    const m = await readMeta(r.files[0]!.bytes);
    expect(m.gps).toBeUndefined();
    expect(m.model).toBe("iPhone 15 Pro");
    const bare = await readMeta((await runs.compress!(input, { ...o, metadata: "strip" }, ctx)).files[0]!.bytes);
    expect(bare.model).toBeUndefined();
    // Still upright.
    expect(bare.orientation).toBe(6);
    expect((await runs.compress!(input, { ...o, metadata: "keep" }, ctx)).files[0]!.bytes).toEqual(src);
  }
  const upright = await photo("jpeg");
  const pdf = await runs.convert!([{ name: "a.jpg", bytes: upright }], { to: "pdf" }, ctx);
  expect(text(pdf.files[0]!.bytes)).not.toContain("iPhone");
  const { runs: compose } = await import("./compose.ts");
  const album = await compose.pdf!([{ name: "a.jpg", bytes: upright }], {}, ctx);
  expect(text(album.files[0]!.bytes)).not.toContain("iPhone");
});

test("compressing an animation keeps it moving; another format says it holds one frame", async () => {
  const { encodeGif, decodeGifFrames } = await import("../gif.ts");
  const gif = encodeGif([sample(64, 48), noisy(64, 48), sample(64, 48)].map((raster) => ({ raster, delay: 100 })));
  const kept = await runs.compress!([{ name: "a.gif", bytes: gif }], { mode: "quality", quality: 50, format: "keep", maxSide: 32 }, ctx);
  expect(decodeGifFrames(kept.files[0]!.bytes)).toHaveLength(3);
  expect((kept.report as CompressReport[])[0]!.note).toBe("animated");
  const still = await runs.compress!([{ name: "a.gif", bytes: gif }], { mode: "quality", quality: 50, format: "webp" }, ctx);
  expect((still.report as CompressReport[])[0]!.note).toBe("first-frame");
  const png = await runs.convert!([{ name: "a.gif", bytes: gif }], { to: "png" }, ctx);
  expect((png.report as ConvertReport[])[0]!.firstFrame).toBe(true);
  const one = encodeGif([{ raster: sample(64, 48), delay: 0 }]);
  expect((await runs.convert!([{ name: "b.gif", bytes: one }], { to: "png" }, ctx)).report).toMatchObject([{ firstFrame: undefined }]);
});

test("size mode counts the details it writes back, or says it missed", async () => {
  const long = await photo("png", { ...PHONE, description: "sea ".repeat(1500) });
  const over = await runs.compress!([{ name: "a.png", bytes: long }], { mode: "size", targetKb: 5, format: "keep" }, ctx);
  expect((over.report as CompressReport[])[0]!.note).toBe("target-missed");
  // Room for both: the picture gives way.
  const big = setMeta(await encode(noisy(256, 192), "jpeg", { quality: 95 }), { exif: buildExif({ ...PHONE, description: "sea ".repeat(1500) }) });
  const r = await runs.compress!([{ name: "b.jpg", bytes: big }], { mode: "size", targetKb: 14, format: "keep" }, ctx);
  expect(r.files[0]!.bytes.length).toBeLessThanOrEqual(14 * 1024);
  expect((await readMeta(r.files[0]!.bytes)).model).toBe("iPhone 15 Pro");
});

test("never returns a bigger file: the details count too", async () => {
  const src = await photo("jpeg");
  for (let quality = 60; quality <= 90; quality += 2) {
    const r = await runs.compress!([{ name: "a.jpg", bytes: src }], { mode: "quality", quality, format: "keep" }, ctx);
    expect(r.files[0]!.bytes.length, `quality ${quality}`).toBeLessThanOrEqual(src.length);
  }
});
