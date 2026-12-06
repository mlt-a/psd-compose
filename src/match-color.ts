export type Rgb = [number, number, number];

/** Largest number of renders spent on one color. */
export const MAX_ITERATIONS = 6;
/** A channel this close to its target needs no further move. */
const TOLERANCE = 0.5;
/** A channel hardly answers its source below this slope (in magnitude): its sign is kept, its size floored. */
const MIN_SLOPE = 0.1;

export interface ColorSolution {
  /** The source color that came closest to the target, integers 0..255. */
  source: Rgb;
  /** What `measure` returned for it. */
  composed: Rgb;
}

const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)));

/**
 * Finds the source color whose composed color `measure` returns is the target, by the secant
 * method on each channel independently (all three are measured by one call). Starts from the
 * target, assuming a slope of 1, then follows the last two points of the channel. Stops when
 * every channel is within half a unit, when no channel can move, or after `MAX_ITERATIONS`
 * measures, and returns the measured source that was closest. `undefined` when `measure` has
 * nothing to measure.
 */
export async function solveColor(
  target: Rgb,
  measure: (source: Rgb) => Promise<Rgb | undefined>,
): Promise<ColorSolution | undefined> {
  const history: { x: number; f: number }[][] = [[], [], []];
  let source = target.map(clamp) as Rgb;
  let best: (ColorSolution & { error: number }) | undefined;
  for (let n = 0; n < MAX_ITERATIONS; n++) {
    // oxlint-disable-next-line no-await-in-loop
    const composed = await measure(source);
    if (!composed) return undefined;
    const errors = composed.map((f, c) => Math.abs(f - target[c]!));
    const error = Math.max(...errors);
    if (!best || error < best.error) best = { source, composed, error };
    if (error <= TOLERANCE) break;
    const next = source.map((x, c) => {
      history[c]!.push({ x, f: composed[c]! });
      if (errors[c]! <= TOLERANCE) return x;
      const previous = history[c]!.findLast((p) => p.x !== x);
      const slope = previous ? (composed[c]! - previous.f) / (x - previous.x) : 1;
      const floored = Math.abs(slope) < MIN_SLOPE ? (Math.sign(slope) || 1) * MIN_SLOPE : slope;
      const step = (target[c]! - composed[c]!) / floored;
      const moved = clamp(x + step);
      return moved === x ? clamp(x + Math.sign(step)) : moved;
    }) as Rgb;
    if (next.every((x, c) => x === source[c])) break;
    source = next;
  }
  return { source: best!.source, composed: best!.composed };
}
