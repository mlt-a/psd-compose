// Blend formulas of the W3C Compositing spec, plus Photoshop's extra modes.
// Colors are straight (not premultiplied) RGB triples in 0..1.
import type { BlendMode } from "ag-psd";

/** Reads backdrop `b` and source `s` (3 values each) and writes the blended color to `out`. */
export type BlendFn = (b: Float32Array, s: Float32Array, out: Float32Array) => void;

type Channel = (b: number, s: number) => number;

const clamp = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

export const multiply: Channel = (b, s) => b * s;
export const screen: Channel = (b, s) => b + s - b * s;
const hardLight: Channel = (b, s) => (s <= 0.5 ? multiply(b, 2 * s) : screen(b, 2 * s - 1));
const colorDodge: Channel = (b, s) => (b === 0 ? 0 : s >= 1 ? 1 : Math.min(1, b / (1 - s)));
const colorBurn: Channel = (b, s) => (b >= 1 ? 1 : s <= 0 ? 0 : 1 - Math.min(1, (1 - b) / s));

const SEPARABLE: Partial<Record<BlendMode, Channel>> = {
  darken: Math.min,
  multiply,
  "color burn": colorBurn,
  "linear burn": (b, s) => Math.max(0, b + s - 1),
  lighten: Math.max,
  screen,
  "color dodge": colorDodge,
  "linear dodge": (b, s) => Math.min(1, b + s),
  overlay: (b, s) => hardLight(s, b),
  "soft light": (b, s) => {
    if (s <= 0.5) return b - (1 - 2 * s) * b * (1 - b);
    const d = b <= 0.25 ? ((16 * b - 12) * b + 4) * b : Math.sqrt(b);
    return b + (2 * s - 1) * (d - b);
  },
  "hard light": hardLight,
  "vivid light": (b, s) => (s <= 0.5 ? colorBurn(b, 2 * s) : colorDodge(b, 2 * (s - 0.5))),
  "linear light": (b, s) => clamp(b + 2 * s - 1),
  "pin light": (b, s) => (s < 0.5 ? Math.min(b, 2 * s) : Math.max(b, 2 * s - 1)),
  "hard mix": (b, s) => (b + s >= 1 ? 1 : 0),
  difference: (b, s) => Math.abs(b - s),
  exclusion: (b, s) => b + s - 2 * b * s,
  subtract: (b, s) => Math.max(0, b - s),
  divide: (b, s) => (s <= 0 ? 1 : Math.min(1, b / s)),
};

export const lum = (r: number, g: number, b: number) => 0.3 * r + 0.59 * g + 0.11 * b;
const sat = (r: number, g: number, b: number) => Math.max(r, g, b) - Math.min(r, g, b);

function clipColor(c: Float32Array): void {
  const l = lum(c[0]!, c[1]!, c[2]!);
  const n = Math.min(c[0]!, c[1]!, c[2]!);
  const x = Math.max(c[0]!, c[1]!, c[2]!);
  for (let i = 0; i < 3; i++) {
    let v = c[i]!;
    if (n < 0) v = l + ((v - l) * l) / (l - n);
    if (x > 1) v = l + ((v - l) * (1 - l)) / (x - l);
    c[i] = v;
  }
}

export function setLum(c: Float32Array, l: number, out: Float32Array): void {
  const d = l - lum(c[0]!, c[1]!, c[2]!);
  out[0] = c[0]! + d;
  out[1] = c[1]! + d;
  out[2] = c[2]! + d;
  clipColor(out);
}

function setSat(c: Float32Array, s: number, out: Float32Array): void {
  const max = Math.max(c[0]!, c[1]!, c[2]!);
  const min = Math.min(c[0]!, c[1]!, c[2]!);
  for (let i = 0; i < 3; i++) out[i] = max > min ? ((c[i]! - min) * s) / (max - min) : 0;
}

const tmp = new Float32Array(3);

function pick(out: Float32Array, from: Float32Array): void {
  out[0] = from[0]!;
  out[1] = from[1]!;
  out[2] = from[2]!;
}

const NON_SEPARABLE: Partial<Record<BlendMode, BlendFn>> = {
  hue(b, s, out) {
    setSat(s, sat(b[0]!, b[1]!, b[2]!), tmp);
    setLum(tmp, lum(b[0]!, b[1]!, b[2]!), out);
  },
  saturation(b, s, out) {
    setSat(b, sat(s[0]!, s[1]!, s[2]!), tmp);
    setLum(tmp, lum(b[0]!, b[1]!, b[2]!), out);
  },
  color(b, s, out) {
    setLum(s, lum(b[0]!, b[1]!, b[2]!), out);
  },
  luminosity(b, s, out) {
    setLum(b, lum(s[0]!, s[1]!, s[2]!), out);
  },
  // Photoshop compares the channel sums, not the luminance.
  "darker color"(b, s, out) {
    pick(out, b[0]! + b[1]! + b[2]! > s[0]! + s[1]! + s[2]! ? s : b);
  },
  "lighter color"(b, s, out) {
    pick(out, b[0]! + b[1]! + b[2]! < s[0]! + s[1]! + s[2]! ? s : b);
  },
};

/** Modes the compositor draws. Dissolve is drawn as normal. */
export const RENDERED_BLEND_MODES = new Set<string>([
  "normal",
  "pass through",
  ...Object.keys(SEPARABLE),
  ...Object.keys(NON_SEPARABLE),
]);

const separableFns = new Map<BlendMode, BlendFn>();

/** The blend function of a mode. `undefined` means plain source-over (normal, pass through). */
export function blendFunction(mode: BlendMode): BlendFn | undefined {
  const nonSeparable = NON_SEPARABLE[mode];
  if (nonSeparable) return nonSeparable;
  const channel = SEPARABLE[mode];
  if (!channel) return undefined;
  let fn = separableFns.get(mode);
  if (!fn) {
    fn = (b, s, out) => {
      out[0] = channel(b[0]!, s[0]!);
      out[1] = channel(b[1]!, s[1]!);
      out[2] = channel(b[2]!, s[2]!);
    };
    separableFns.set(mode, fn);
  }
  return fn;
}

/** Blends one color pair. Convenience for tests and callers that are not on a hot path. */
export function blendColors(
  mode: BlendMode,
  backdrop: readonly [number, number, number],
  source: readonly [number, number, number],
): [number, number, number] {
  const fn = blendFunction(mode);
  if (!fn) return [...source];
  const out = new Float32Array(3);
  fn(Float32Array.from(backdrop), Float32Array.from(source), out);
  return [out[0]!, out[1]!, out[2]!];
}

const scratch = { b: new Float32Array(3), s: new Float32Array(3), m: new Float32Array(3) };

/**
 * Composites straight-color source pixels `[xa, xb)` of a row over a premultiplied backdrop row
 * (W3C general formula). With `atop` the backdrop alpha is kept: the source only paints where
 * the backdrop already is.
 */
export function blendRow(
  dst: Float32Array,
  dstOffset: number,
  src: Float32Array,
  xa: number,
  xb: number,
  fn: BlendFn | undefined,
  atop: boolean,
): void {
  const { b, s, m } = scratch;
  for (let x = xa; x < xb; x++) {
    const i = x * 4;
    const as = src[i + 3]!;
    if (as <= 0) continue;
    const d = dstOffset + i;
    const ab = dst[d + 3]!;
    if (atop && ab <= 0) continue;
    s[0] = src[i]!;
    s[1] = src[i + 1]!;
    s[2] = src[i + 2]!;
    if (atop) {
      // Inside the backdrop shape the backdrop is opaque: no (1 - ab) term.
      for (let c = 0; c < 3; c++) b[c] = dst[d + c]! / ab;
      if (fn) fn(b, s, m);
      else pick(m, s);
      for (let c = 0; c < 3; c++) dst[d + c] = ab * (as * m[c]! + (1 - as) * b[c]!);
      continue;
    }
    if (!fn) {
      for (let c = 0; c < 3; c++) dst[d + c] = as * s[c]! + (1 - as) * dst[d + c]!;
    } else {
      if (ab > 0) for (let c = 0; c < 3; c++) b[c] = dst[d + c]! / ab;
      else b.fill(0);
      fn(b, s, m);
      for (let c = 0; c < 3; c++) {
        const mixed = (1 - ab) * s[c]! + ab * m[c]!;
        dst[d + c] = as * mixed + (1 - as) * dst[d + c]!;
      }
    }
    dst[d + 3] = as + ab * (1 - as);
  }
}
