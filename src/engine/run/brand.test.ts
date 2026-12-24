import { expect, test } from "bun:test";
import { decode, encode } from "../codecs.ts";
import { FORMATS, OUT_FORMATS } from "../formats.ts";
import { canDrawText } from "../ops/text.ts";
import { raster, type Raster } from "../raster.ts";
import { diff, noisy } from "../test/setup.ts";
import { logoSize, steps } from "./brand.ts";
import type { StepCtx } from "./types.ts";

const ctx: StepCtx = { progress() {}, check() {}, name: "photo.jpg", format: "jpeg", meta: { taken: "2024-07-14T18:30:00", model: "X100V", make: "FUJIFILM" } };

test("logo size follows the size setting", () => {
  expect(logoSize(400, 200, 1000, 4)).toEqual({ width: 160, height: 80 });
  expect(logoSize(100, 300, 1000, 50).height).toBe(1000);
});

test("redact hides drawn areas and does nothing without any", async () => {
  const img = noisy(64, 48);
  expect(await steps.redact!(img, { regions: "" }, ctx)).toBe(img);
  const out = await steps.redact!(img, { regions: "0,0,50,50", style: "pixelate", strength: 60 }, ctx);
  expect(diff(out, img)).toBeGreaterThan(1);
});

/** A logo cut out of its background: black strokes, 4 pixels wide, on nothing. */
function strokes(): Raster {
  const r = raster(64, 64);
  for (let y = 16; y < 48; y++) for (let x = 16; x < 48; x++) if (stroke(x)) r.data[(y * 64 + x) * 4 + 3] = 255;
  return r;
}
const stroke = (x: number) => x % 8 < 4;

/** How much the strokes stand out from the gaps between them, on any background: 0 (hidden) to 255. */
function legible(r: Raster): number {
  const sums = [0, 0, 0, 0, 0, 0];
  for (let y = 16; y < 48; y++) {
    for (let x = 16; x < 48; x++) {
      const i = (y * r.width + x) * 4;
      const a = r.data[i + 3]!;
      const at = stroke(x) ? 0 : 3;
      for (const [k, back] of [0, 128, 255].entries()) sums[at + k]! += (r.data[i]! * a + back * (255 - a)) / 255 / 512;
    }
  }
  return Math.max(...[0, 1, 2].map((k) => Math.abs(sums[k]! - sums[k + 3]!)));
}

test("redact hides what transparency draws, in every format that has it", async () => {
  expect(legible(strokes())).toBeGreaterThan(250);
  const size = { icoSizes: [64] };
  for (const format of OUT_FORMATS.filter((f) => FORMATS[f].alpha)) {
    const img = await decode(await encode(strokes(), format, size), `logo.${FORMATS[format].ext}`);
    expect(legible(img), format).toBeGreaterThan(200);
    for (const style of ["fill", "pixelate", "blur"]) {
      const out = await steps.redact!(img, { regions: "25,25,50,50", style, strength: 60, color: "#000000" }, ctx);
      expect(legible(await decode(await encode(out, format, size), `logo.${FORMATS[format].ext}`)), `${format}, ${style}`).toBeLessThan(25);
    }
  }
});

test("a solid cover is solid, and colours hidden under transparency do not come back", async () => {
  // Erased by making it transparent: the letters are still in the colours.
  const erased = strokes();
  for (let i = 0; i < erased.data.length; i += 4) {
    erased.data.set(erased.data[i + 3] ? [255, 0, 0, 0] : [0, 0, 0, 0], i);
  }
  for (const style of ["pixelate", "blur"]) {
    const out = await steps.redact!(erased, { regions: "25,25,50,50", style }, ctx);
    expect(out.data.every((v) => v === 0), style).toBe(true);
  }
  const covered = await steps.redact!(strokes(), { regions: "25,25,50,50", style: "fill", color: "#12345600" }, ctx);
  expect([...covered.data.subarray((20 * 64 + 30) * 4, (20 * 64 + 30) * 4 + 4)]).toEqual([0x12, 0x34, 0x56, 255]);
});

test("watermark needs a logo when set to image", async () => {
  await expect(Promise.resolve().then(() => steps.watermark!(noisy(), { kind: "image" }, ctx))).rejects.toThrow(/logo/);
});

test.skipIf(!canDrawText())("text watermark and caption draw on the photo", async () => {
  const img = noisy(200, 150);
  expect(diff(await steps.watermark!(img, { kind: "text", text: "© {year}", size: 10 }, ctx), img)).toBeGreaterThan(0);
  const cap = await steps.caption!(img, { text: "{date}", place: "below", size: 5 }, ctx);
  expect(cap.height).toBeGreaterThan(150);
});

test("redact refuses an area it cannot read or that covers nothing, instead of leaving it visible", async () => {
  const redact = (regions: string) => Promise.resolve().then(() => steps.redact!(noisy(64, 48), { regions, style: "fill" }, ctx));
  for (const regions of ["0,0,50,100;50,0,50", "10,10,x,20", "0,0,50,50;10,,20,20", "10%,10%,20%,20%", "1200,300,200,100"]) await expect(redact(regions), regions).rejects.toThrow("area");
  // A trailing separator, and an empty rectangle of the editor, are no areas.
  await redact("0,0,50,50;");
  await redact("0,0,50,50;20,20,0,5");
});
