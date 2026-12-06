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
const NUMBER = String.raw`-?(?:\d+\.?\d*|\.\d+)`;
const START = new RegExp(String.raw`^\s*${NUMBER}\s*,`);
const ITEM = new RegExp(String.raw`^(w|bg)=(${NUMBER}|#[0-9a-f]{6})$`, "i");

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
  if (!START.test(suffix)) return { source: value };
  const fail = (why: string) =>
    new Error(`Invalid placement "@${suffix}": ${why}. Expected ${SYNTAX}`);
  const [x, y, ...rest] = suffix.split(",").map((part) => part.trim());
  if (!new RegExp(`^${NUMBER}$`).test(y ?? "")) throw fail("the center needs two numbers");
  const placement: Placement = { x: Number(x), y: Number(y), width: NaN };
  const seen = new Set<string>();
  for (const part of rest) {
    const item = ITEM.exec(part);
    if (!item) throw fail(`unknown part "${part}"`);
    const key = item[1]!.toLowerCase();
    if (seen.has(key)) throw fail(`"${key}=" is given twice`);
    seen.add(key);
    if (key === "bg") {
      if (!item[2]!.startsWith("#")) throw fail("bg= takes a #rrggbb color");
      placement.background = item[2]!.toLowerCase();
    } else {
      if (item[2]!.startsWith("#")) throw fail("w= takes a number");
      placement.width = Number(item[2]);
    }
  }
  if (!seen.has("w")) throw fail("w= is required");
  if (!(placement.width > 0)) throw fail("w= must be greater than 0");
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
