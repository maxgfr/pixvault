// Colour profiles for the decoders that ignore them. The browser converts a
// photo to sRGB as it draws it; the wasm decoders (HEIC and TIFF in the
// browser, everything on the command line) hand back the numbers as stored,
// which look washed out when they were Display P3 (iPhones) or Adobe RGB.
// This covers the profiles cameras and phones write: three primaries and
// three tone curves. Print profiles made of lookup tables are left alone.

import { unzlibSync } from "fflate";
import type { Format } from "./formats.ts";
import { pngChunks, webpChunks } from "./meta/containers.ts";
import { kindOf, segments } from "./meta/jpeg.ts";
import type { Raster } from "./raster.ts";

const latin1 = new TextDecoder("latin1");

/** Display P3 as a profile-less file can declare it: primaries number 12 with the sRGB curve. */
const P3 = "p3";

function boxProfile(b: Uint8Array): Uint8Array | typeof P3 | null {
  const text = latin1.decode(b.subarray(0, Math.min(b.length, 1 << 20)));
  for (let i = text.indexOf("colr"); i >= 4; i = text.indexOf("colr", i + 4)) {
    const kind = text.slice(i + 4, i + 8);
    const size = new DataView(b.buffer, b.byteOffset + i - 4).getUint32(0);
    if (kind === "prof" || kind === "rICC") return b.subarray(i + 8, i - 4 + size);
    if (kind === "nclx" && b[i + 9] === 12 && b[i + 11] === 13) return P3;
  }
  return null;
}

/** The ICC profile a file carries. */
export function profileOf(b: Uint8Array, format: Format): Uint8Array | typeof P3 | null {
  try {
    if (format === "jpeg") {
      const parts = segments(b)
        .list.filter((s) => kindOf(b, s) === "icc")
        .sort((x, y) => b[x.at + 16]! - b[y.at + 16]!)
        .map((s) => b.subarray(s.at + 18, s.at + s.len));
      if (!parts.length) return null;
      const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let o = 0;
      for (const p of parts) {
        out.set(p, o);
        o += p.length;
      }
      return out;
    }
    if (format === "png") {
      const c = pngChunks(b).find((x) => x.type === "iCCP");
      if (!c) return null;
      const data = b.subarray(c.at + 8, c.at + 8 + c.len);
      return unzlibSync(data.subarray(data.indexOf(0) + 2));
    }
    if (format === "webp") {
      const c = webpChunks(b).find((x) => x.type === "ICCP");
      return c ? b.subarray(c.at + 8, c.at + 8 + c.len) : null;
    }
    if (format === "heic" || format === "avif") return boxProfile(b);
  } catch {
    // A damaged profile is no profile.
  }
  return null;
}

type Curve = (x: number) => number;

const srgbCurve: Curve = (x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
const srgbInverse: Curve = (x) => (x <= 0.0031308 ? x * 12.92 : 1.055 * x ** (1 / 2.4) - 0.055);

interface Profile {
  /** Columns: the red, green and blue primaries in XYZ (D50). */
  primaries: [number, number, number][];
  curves: Curve[];
}

function curveAt(v: DataView, at: number): Curve | null {
  const type = v.getUint32(at);
  const s15 = (p: number) => v.getInt32(p) / 65536;
  if (type === 0x63757276 /* curv */) {
    const n = v.getUint32(at + 8);
    if (n === 0) return (x) => x;
    if (n === 1) {
      const g = v.getUint16(at + 12) / 256;
      return (x) => x ** g;
    }
    const table = Array.from({ length: n }, (_, i) => v.getUint16(at + 12 + i * 2) / 65535);
    return (x) => {
      const p = x * (n - 1);
      const i = Math.min(n - 2, Math.floor(p));
      return table[i]! + (table[i + 1]! - table[i]!) * (p - i);
    };
  }
  if (type === 0x70617261 /* para */) {
    const kind = v.getUint16(at + 8);
    const [g = 1, a = 1, b = 0, c = 0, d = 0, e = 0, f = 0] = Array.from({ length: [1, 3, 4, 5, 7][kind] ?? 0 }, (_, i) => s15(at + 12 + i * 4));
    if (kind === 0) return (x) => x ** g;
    if (kind === 1) return (x) => (x >= -b / a ? (a * x + b) ** g : 0);
    if (kind === 2) return (x) => (x >= -b / a ? (a * x + b) ** g + c : c);
    if (kind === 3) return (x) => (x >= d ? (a * x + b) ** g : c * x);
    if (kind === 4) return (x) => (x >= d ? (a * x + b) ** g + e : c * x + f);
  }
  return null;
}

function parse(icc: Uint8Array): Profile | null {
  if (icc.length < 132 || latin1.decode(icc.subarray(16, 24)) !== "RGB XYZ ") return null;
  const v = new DataView(icc.buffer, icc.byteOffset, icc.byteLength);
  const tags = new Map<string, number>();
  const n = v.getUint32(128);
  for (let i = 0; i < n && i < 100; i++) tags.set(latin1.decode(icc.subarray(132 + i * 12, 136 + i * 12)), v.getUint32(136 + i * 12));
  const primaries: [number, number, number][] = [];
  const curves: Curve[] = [];
  for (const c of "rgb") {
    const xyz = tags.get(`${c}XYZ`);
    const trc = tags.get(`${c}TRC`);
    if (xyz === undefined || trc === undefined) return null;
    primaries.push([v.getInt32(xyz + 8) / 65536, v.getInt32(xyz + 12) / 65536, v.getInt32(xyz + 16) / 65536]);
    const curve = curveAt(v, trc);
    if (!curve) return null;
    curves.push(curve);
  }
  return { primaries, curves };
}

const DISPLAY_P3: Profile = {
  primaries: [
    [0.51512, 0.2412, -0.00105],
    [0.29198, 0.69225, 0.04189],
    [0.1571, 0.06657, 0.78407],
  ],
  curves: [srgbCurve, srgbCurve, srgbCurve],
};

/** XYZ (D50, as profiles state it) to linear sRGB. */
const TO_SRGB = [
  [3.1338561, -1.6168667, -0.4906146],
  [-0.9787684, 1.9161415, 0.033454],
  [0.0719453, -0.2289914, 1.4052427],
];

/** The pixels in sRGB, changed in place; as they are without a profile this can read. */
export function toSrgb(r: Raster, profile: Uint8Array | typeof P3 | null): Raster {
  if (!profile) return r;
  let p: Profile | null = null;
  try {
    p = profile === P3 ? DISPLAY_P3 : parse(profile);
  } catch {
    // Offsets that lead out of the profile.
  }
  if (!p) return r;
  const { primaries, curves } = p;
  const m = TO_SRGB.map((row) => primaries.map((c) => row[0]! * c[0] + row[1]! * c[1] + row[2]! * c[2])).flat() as [number, number, number, number, number, number, number, number, number];
  const lut = curves.map((f) => Float32Array.from({ length: 256 }, (_, i) => f(i / 255)));
  const [lr, lg, lb] = lut as [Float32Array, Float32Array, Float32Array];
  const STEPS = 8192;
  const back = Uint8Array.from({ length: STEPS + 1 }, (_, i) => Math.round(srgbInverse(i / STEPS) * 255));
  const out = (x: number) => back[x <= 0 ? 0 : x >= 1 ? STEPS : (x * STEPS + 0.5) | 0]!;
  const convert = (d: Uint8ClampedArray, i: number, to: Uint8ClampedArray, o: number) => {
    const x = lr[d[i]!]!;
    const y = lg[d[i + 1]!]!;
    const z = lb[d[i + 2]!]!;
    to[o] = out(m[0] * x + m[1] * y + m[2] * z);
    to[o + 1] = out(m[3] * x + m[4] * y + m[5] * z);
    to[o + 2] = out(m[6] * x + m[7] * y + m[8] * z);
  };
  // An sRGB profile changes nothing: the pixels stay exactly as decoded.
  const probe = Uint8ClampedArray.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 128, 128, 128, 40, 90, 200, 220, 120, 30, 12, 12, 12]);
  const got = new Uint8ClampedArray(probe.length);
  for (let i = 0; i < probe.length; i += 3) convert(probe, i, got, i);
  if (probe.every((x, i) => Math.abs(x - got[i]!) <= 2)) return r;
  const d = r.data;
  for (let i = 0; i < d.length; i += 4) convert(d, i, d, i);
  return r;
}
