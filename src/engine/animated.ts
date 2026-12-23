// Whether a file moves: tools that work on pixels read one still image, and
// must say so rather than quietly drop the rest.

import { type Format, sniff } from "./formats.ts";
import { pngChunks, webpChunks } from "./meta/containers.ts";

/** True for a GIF, WebP or PNG with more than one frame. */
export function isAnimated(b: Uint8Array, format: Format | null = sniff(b)): boolean {
  if (format === "webp") return webpChunks(b).filter((c) => c.type === "ANMF").length > 1;
  if (format === "png") {
    const c = pngChunks(b).find((x) => x.type === "acTL");
    return c !== undefined && new DataView(b.buffer, b.byteOffset + c.at + 8).getUint32(0) > 1;
  }
  if (format !== "gif") return false;
  // Walk the blocks until a second image descriptor.
  const table = (flags: number) => (flags & 0x80 ? 3 << ((flags & 7) + 1) : 0);
  let images = 0;
  let p = 13 + table(b[10]!);
  while (p < b.length && b[p] !== 0x3b) {
    if (b[p] === 0x2c) {
      if (++images > 1) return true;
      p += 10 + table(b[p + 9]!) + 1;
    } else if (b[p] === 0x21) p += 2;
    else return false;
    while (p < b.length && b[p]) p += b[p]! + 1;
    p++;
  }
  return false;
}
