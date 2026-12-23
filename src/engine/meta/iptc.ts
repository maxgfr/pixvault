// The place names an IPTC block carries (city, region, country…), blanked in
// place. IPTC sits in a JPEG's APP13 segment or in a TIFF tag, either as is
// or inside Photoshop's "8BIM" resources.

/** IPTC record 2 datasets that say where a photo was taken. */
const PLACE = new Set([26, 27, 90, 92, 95, 100, 101]);
const PHOTOSHOP = "Photoshop 3.0\0";

const ascii = (b: Uint8Array, at: number, s: string) => [...s].every((c, i) => b[at + i] === c.charCodeAt(0));

/** Blank the place names of a bare IPTC stream; true when there was one. */
export function blankIptcPlaces(b: Uint8Array): boolean {
  let found = false;
  let p = 0;
  while (p + 5 <= b.length && b[p] === 0x1c) {
    const len = (b[p + 3]! << 8) | b[p + 4]!;
    // An extended length (over 32 KB) is never a place name, and nothing after it can be trusted.
    if (len & 0x8000 || p + 5 + len > b.length) break;
    if (b[p + 1] === 2 && PLACE.has(b[p + 2]!) && b.subarray(p + 5, p + 5 + len).some((x) => x !== 0x20)) {
      b.fill(0x20, p + 5, p + 5 + len);
      found = true;
    }
    p += 5 + len;
  }
  return found;
}

/** The same for Photoshop resources, with or without the "Photoshop 3.0" header a JPEG segment starts with. */
export function blankPhotoshopPlaces(b: Uint8Array): boolean {
  let found = false;
  let p = ascii(b, 0, PHOTOSHOP) ? PHOTOSHOP.length : 0;
  while (p + 12 <= b.length && ascii(b, p, "8BIM")) {
    const id = (b[p + 4]! << 8) | b[p + 5]!;
    // A Pascal string, padded to an even length.
    const name = (b[p + 6]! + 2) & ~1;
    const sizeAt = p + 6 + name;
    if (sizeAt + 4 > b.length) break;
    const size = b[sizeAt]! * 0x1000000 + ((b[sizeAt + 1]! << 16) | (b[sizeAt + 2]! << 8) | b[sizeAt + 3]!);
    const at = sizeAt + 4;
    if (at + size > b.length) break;
    if (id === 0x0404 && blankIptcPlaces(b.subarray(at, at + size))) found = true;
    p = at + size + (size & 1);
  }
  return found;
}
