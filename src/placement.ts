import { isHexColor } from "./psd/model.ts";

/**
 * Where a logo goes in the content of a smart object, as fractions of the content box. The
 * height follows the logo's own aspect ratio.
 */
export interface Placement {
  /** Center of the logo. 0..1 spans the content, a value outside puts the center outside. */
  x: number;
  y: number;
  /** Logo width, relative to the content width (> 0). */
  width: number;
  /** `#rrggbb` rectangle over the whole content box, under the logo. */
  background?: string;
}

const SYNTAX = `"<source>@<x>,<y>,w=<width>[,bg=#rrggbb]"`;
/** A number as option suffixes write it. */
export const NUMBER = /^-?(?:\d+\.?\d*|\.\d+)$/;

/**
 * The `key=value` items of an option suffix, by key in lower case. The values are not checked.
 * `fail` builds the error for an item whose key is not one of `keys`, or is given twice.
 */
export function parseItems<K extends string>(
  items: string[],
  keys: readonly K[],
  fail: (why: string) => Error,
): Partial<Record<K, string>> {
  const found: Partial<Record<K, string>> = {};
  for (const item of items) {
    const [key, value, ...extra] = item.trim().split("=");
    const name = key!.toLowerCase() as K;
    if (!keys.includes(name) || value === undefined || extra.length > 0) {
      throw fail(`unknown part "${item}"`);
    }
    if (found[name] !== undefined) throw fail(`"${name}=" is given twice`);
    found[name] = value;
  }
  return found;
}

/** What an option takes: a number of at least `min`, above it when `strict`. */
export interface NumberBound {
  min?: number;
  strict?: boolean;
}

/**
 * Splits the options off a `--flag` value: the text after the last `@` when it starts with one of
 * the keys and `=` (a layer name may hold an `@`), read as numbers within their bounds. The rest
 * is the head, which may not be empty.
 */
export function splitOptions<K extends string>(
  value: string,
  flag: string,
  syntax: string,
  bounds: Record<K, NumberBound>,
): { head: string; options: Partial<Record<K, number>> } {
  const keys = Object.keys(bounds) as K[];
  const at = value.lastIndexOf("@");
  const suffix = value.slice(at + 1);
  const options: Partial<Record<K, number>> = {};
  const eq = suffix.indexOf("=");
  const isOptions = at >= 0 && eq > 0 && keys.includes(suffix.slice(0, eq).toLowerCase() as K);
  const head = isOptions ? value.slice(0, at) : value;
  if (head === "") throw new Error(`${flag} takes ${syntax}, got "${value}"`);
  if (!isOptions) return { head, options };
  const fail = (why: string) =>
    new Error(`Invalid ${flag} options "@${suffix}": ${why}. Expected ${syntax}`);
  const items = parseItems(suffix.split(","), keys, fail);
  for (const name of keys) {
    const text = items[name];
    if (text === undefined) continue;
    if (!NUMBER.test(text)) throw fail(`${name}= takes a number`);
    const number = Number(text);
    const { min, strict } = bounds[name];
    if (min !== undefined && (strict ? !(number > min) : number < min)) {
      throw fail(`${name}= must be ${strict ? `above ${min}` : `${min} or more`}`);
    }
    options[name] = number;
  }
  return { head, options };
}

/**
 * Splits a `--replace` value into its source and its placement suffix, `@<x>,<y>,w=<width>`
 * with an optional `bg=#rrggbb`, `w=` and `bg=` in any order. `w=` is required: nothing else
 * says how large the logo is. The suffix is the text after the last `@`. When it does not look
 * like a placement, the whole value is a source (a path may hold an `@`). When it starts with a
 * number and a comma but is not valid, it is an error.
 */
export function parsePlacedSource(value: string): { source: string; placement?: Placement } {
  const at = value.lastIndexOf("@");
  if (at < 0) return { source: value };
  const suffix = value.slice(at + 1);
  const [x, y, ...rest] = suffix.split(",").map((part) => part.trim());
  if (y === undefined || !NUMBER.test(x!)) return { source: value };
  const fail = (why: string) =>
    new Error(`Invalid placement "@${suffix}": ${why}. Expected ${SYNTAX}`);
  if (!NUMBER.test(y)) throw fail("the center needs two numbers");
  const { w, bg } = parseItems(rest, ["w", "bg"], fail);
  if (bg !== undefined && !isHexColor(bg)) throw fail("bg= takes a #rrggbb color");
  if (w === undefined) throw fail("w= is required");
  if (!NUMBER.test(w)) throw fail("w= takes a number");
  const placement: Placement = { x: Number(x), y: Number(y), width: Number(w) };
  if (!(placement.width > 0)) throw fail("w= must be greater than 0");
  if (bg !== undefined) placement.background = bg.toLowerCase();
  return { source: value.slice(0, at), placement };
}

const escapeXml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

/**
 * The wrapper SVG that draws a logo (`href`, its own `width` x `height`) as `placement` says, in
 * a content box of `width` x `height`.
 */
export function placementSvg(
  placement: Placement,
  logo: { href: string; width: number; height: number },
  width: number,
  height: number,
): string {
  const { x, y, background } = placement;
  if (![x, y, placement.width].every(Number.isFinite) || !(placement.width > 0)) {
    throw new Error(`Invalid placement: expected ${SYNTAX}`);
  }
  if (background && !isHexColor(background)) {
    throw new Error(`Invalid placement: bg= takes a #rrggbb color, not "${background}"`);
  }
  const w = placement.width * width;
  const h = (w * logo.height) / logo.width;
  const rect = background ? `<rect width="${width}" height="${height}" fill="${background}"/>` : "";
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${rect}` +
    `<image href="${escapeXml(logo.href)}" x="${x * width - w / 2}" y="${y * height - h / 2}" width="${w}" height="${h}"/></svg>`
  );
}
