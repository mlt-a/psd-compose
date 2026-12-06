/**
 * Gaussian blur of `channels` floats per pixel (premultiplied RGBA by default), in place, as three
 * successive box blurs: close to a Gaussian of deviation `sigma`, in a time that does not depend
 * on it. Pixels outside the image count as transparent. The Gaussian blur filter passes
 * Photoshop's radius as `sigma`: see docs/fidelity.md.
 */
export function gaussianBlur(
  data: Float32Array,
  width: number,
  height: number,
  sigma: number,
  channels = 4,
  scratch = new Float32Array(data.length),
) {
  if (!(sigma > 0)) return;
  for (const radius of boxRadii(sigma)) {
    if (radius === 0) continue;
    boxPass(data, scratch, height, width, width * channels, channels, channels, radius);
    boxPass(scratch, data, width, height, channels, width * channels, channels, radius);
  }
}

/** `gaussianBlur` of planes of `width * height` values each, in place. */
export function blurPlanes(planes: Float32Array[], width: number, height: number, sigma: number) {
  if (!(sigma > 0)) return;
  const scratch = new Float32Array(width * height);
  for (const plane of planes) gaussianBlur(plane, width, height, sigma, 1, scratch);
}

/**
 * Radii of three boxes whose combined variance is that of a Gaussian of deviation `sigma`
 * (a box of width `w` has a variance of `(w^2 - 1) / 12`). The widths are odd: the nearest
 * one under the ideal width, and two more than that, mixed so the variance comes out right.
 */
export function boxRadii(sigma: number): number[] {
  const ideal = Math.sqrt((12 * sigma * sigma) / 3 + 1);
  let low = Math.floor(ideal);
  if (low % 2 === 0) low--;
  const high = low + 2;
  const wide = Math.round((12 * sigma * sigma - 3 * low * low - 12 * low - 9) / (-4 * low - 4));
  return [0, 1, 2].map((i) => ((i < wide ? low : high) - 1) / 2);
}

/**
 * Averages a window of `2 * radius + 1` samples along every line of `src` into `dst`. There are
 * `lines` lines of `length` samples; `lineStep` and `step` are the distances between lines and
 * between samples of a line, in array elements (`channels` per sample).
 */
function boxPass(
  src: Float32Array,
  dst: Float32Array,
  lines: number,
  length: number,
  lineStep: number,
  step: number,
  channels: number,
  radius: number,
): void {
  const scale = 1 / (2 * radius + 1);
  for (let line = 0; line < lines; line++) {
    const base = line * lineStep;
    for (let c = 0; c < channels; c++) {
      let sum = 0;
      for (let i = 0; i <= Math.min(radius, length - 1); i++) sum += src[base + i * step + c]!;
      for (let i = 0; i < length; i++) {
        dst[base + i * step + c] = sum * scale;
        const gone = i - radius;
        const came = i + radius + 1;
        if (gone >= 0) sum -= src[base + gone * step + c]!;
        if (came < length) sum += src[base + came * step + c]!;
      }
    }
  }
}
