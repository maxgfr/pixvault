// TIFF in and out (UTIF): the largest page, as RGBA, upright and in sRGB.

import * as UTIF from "utif2";
import { DecodeError } from "./errors.ts";
import { applyOrientation } from "./geometry.ts";
import { toSrgb } from "./icc.ts";
import { pixelLimit, type Raster } from "./raster.ts";

export function decodeTiff(bytes: Uint8Array): Raster {
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  let ifds: UTIF.IFD[];
  try {
    ifds = UTIF.decode(buf);
  } catch {
    throw new DecodeError("this TIFF is damaged");
  }
  // The largest page that carries an image (some TIFFs lead with a thumbnail).
  const page = ifds
    .filter((i) => i.t256 && i.t257)
    .sort((a, b) => Number((b.t256 as number[])[0]) * Number((b.t257 as number[])[0]) - Number((a.t256 as number[])[0]) * Number((a.t257 as number[])[0]))[0];
  if (!page) throw new DecodeError("this TIFF has no image");
  const w = Number((page.t256 as number[])[0]);
  const h = Number((page.t257 as number[])[0]);
  if (w * h > pixelLimit()) throw new DecodeError(`${w}×${h} is too large to process here`, "too-large");
  UTIF.decodeImage(buf, page);
  const rgba = UTIF.toRGBA8(page);
  const r: Raster = { width: page.width as number, height: page.height as number, data: new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength) };
  const icc = page.t34675 as number[] | undefined;
  // Photometric 2 is RGB: the profile of a print (CMYK) file does not describe the pixels UTIF returns.
  if (icc && (page.t262 as number[] | undefined)?.[0] === 2) toSrgb(r, Uint8Array.from(icc));
  return applyOrientation(r, Number((page.t274 as number[] | undefined)?.[0] ?? 1));
}

export function encodeTiff(r: Raster): Uint8Array {
  return new Uint8Array(UTIF.encodeImage(new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength), r.width, r.height));
}
