import type { Bounds, Layer, LayerKind, PsdDocument, Quad, Warning } from "./psd/model.ts";
import { composedAverage } from "./composite/compose.ts";
import { coverWarning } from "./psd/cover.ts";
import { walkLayers } from "./psd/selector.ts";
import type { Raster } from "./raster/buffer.ts";
import { sourceSize } from "./smart-object/content.ts";
import { unrenderable } from "./smart-object/render.ts";
import { DOCUMENT_PSNR_MIN, IDENTICAL_DB, LAYER_PSNR_MIN } from "./verify.ts";
import type { DocumentVerification, LayerVerification } from "./verify.ts";

export interface LayerNode {
  /** Pass `id:<id>` as a selector to show or hide the layer. */
  id: number;
  name: string;
  type: LayerKind;
  visible: boolean;
  bbox?: Bounds;
  /** Top to bottom, as in the Photoshop layers panel. */
  children?: LayerNode[];
}

export interface SmartObjectSummary {
  selector: string;
  id: number;
  visible: boolean;
  quad: Quad;
  /** Size in pixels of the content: draw a replacement SVG with this aspect ratio. */
  contentWidth: number;
  contentHeight: number;
  warp: string;
  filters: string[];
  /** False when a replacement would be refused: `reason` says why. */
  replaceable: boolean;
  reason?: string;
  /** Ids of the other smart objects that share the content: they change together. */
  sharedWith: number[];
  /** Mean color of the render under the quad, `#rrggbb`. Absent when nothing is drawn there. */
  averageColor?: string;
  /**
   * Mean color of the render weighted by where this layer shows (its alpha, masks, fill opacity
   * and clipping base, not its opacity or blend mode), `#rrggbb`. Absent when it shows nowhere.
   */
  composedAverageColor?: string;
  /** Size in pixels of the raster the layer draws: the content, or its rasterized replacement. */
  sourceSize?: { width: number; height: number };
  /** `sourceSize.width / contentWidth`: above 1 when an SVG replacement is drawn finer. */
  renderScale?: number;
}

/** The result of `Document.matchColor`, both `#rrggbb`. */
export interface MatchedColor {
  /** The color the layer is filled with. */
  source: string;
  /** The mean color of the render under the layer's coverage with that source. */
  composed: string;
}

export interface Replacement {
  /** The selector given by the caller. */
  selector: string;
  /** Every smart object that now shows the new content: layers that share a source change together. */
  affectedLayers: { id: number; selector: string }[];
  /** Present when the color was adjusted to compose to the target (`--match-color`). */
  matched?: MatchedColor;
}

/** What describing (`--json`) and rendering both report, in the same shape. */
export interface DocumentReport {
  document: { width: number; height: number };
  /** The layer tree, top to bottom. */
  layers: LayerNode[];
  smartObjects: SmartObjectSummary[];
  fills: { id: number; name: string; color: string; composedAverageColor?: string }[];
  replacements: Replacement[];
  warnings: Warning[];
}

/**
 * Summarizes the document as it stands. `render` is its composite: without it (describing), smart
 * objects carry no `averageColor`. `storedPixels` says that nothing can be replaced.
 */
export function buildReport(
  doc: PsdDocument,
  render: Raster | undefined,
  replacements: Replacement[],
  { storedPixels = false }: { storedPixels?: boolean } = {},
): DocumentReport {
  const smartObjects: SmartObjectSummary[] = [];
  const fills: DocumentReport["fills"] = [];
  const byId = new Map<number, Layer>();
  walkLayers(doc.layers, (layer) => byId.set(layer.id, layer));
  walkLayers(doc.layers, (layer) => {
    const smart = layer.smartObject;
    if (smart) {
      const color = render && averageColor(render, smart.quad);
      const composed = render && composedHex(doc, render, layer, storedPixels);
      const size = sourceSize(doc, smart.sourceId);
      const reason = storedPixels
        ? "the document is drawn from stored pixels"
        : replaceBlock(layer, byId);
      smartObjects.push({
        selector: layer.selector ?? `id:${layer.id}`,
        id: layer.id,
        visible: layer.visible,
        quad: roundQuad(smart.quad),
        contentWidth: round(smart.contentWidth),
        contentHeight: round(smart.contentHeight),
        warp: smart.warp.style,
        filters: smart.filters.filter((f) => f.enabled).map((f) => f.type),
        replaceable: reason === undefined,
        ...(reason && { reason }),
        sharedWith: smart.sharedWith,
        ...(color && { averageColor: color }),
        ...(composed && { composedAverageColor: composed }),
        ...(size && {
          sourceSize: size,
          renderScale: round(size.width / smart.contentWidth),
        }),
      });
    }
    if (layer.fill?.color) {
      const composed = render && composedHex(doc, render, layer, storedPixels);
      fills.push({
        id: layer.id,
        name: layer.name,
        color: layer.fill.color,
        ...(composed && { composedAverageColor: composed }),
      });
    }
  });
  const cover = coverWarning(doc);
  return {
    document: { width: doc.width, height: doc.height },
    layers: doc.layers.map(layerNode),
    smartObjects,
    fills,
    replacements,
    warnings: cover ? [...doc.warnings, cover] : doc.warnings,
  };
}

function layerNode(layer: Layer): LayerNode {
  return {
    id: layer.id,
    name: layer.name,
    type: layer.kind,
    visible: layer.visible,
    ...(layer.bounds && { bbox: layer.bounds }),
    ...(layer.children && { children: layer.children.map(layerNode) }),
  };
}

/** Why a replacement would be refused: the layer itself, or one that shares its content. */
function replaceBlock(layer: Layer, byId: Map<number, Layer>): string | undefined {
  const own = unrenderable(layer);
  if (own) return own;
  for (const id of layer.smartObject!.sharedWith) {
    const other = byId.get(id);
    const why = other && unrenderable(other);
    if (why) return `"${other.selector ?? `id:${other.id}`}" shares its content: ${why}`;
  }
  return undefined;
}

/** Alpha-weighted mean color of the pixels inside the quad, sampled on a grid of at most ~250k. */
function averageColor(render: Raster, quad: Quad): string | undefined {
  const xs = quad.map((p) => p[0]);
  const ys = quad.map((p) => p[1]);
  const left = Math.max(0, Math.floor(Math.min(...xs)));
  const right = Math.min(render.width, Math.ceil(Math.max(...xs)));
  const top = Math.max(0, Math.floor(Math.min(...ys)));
  const bottom = Math.min(render.height, Math.ceil(Math.max(...ys)));
  const step = Math.max(1, Math.ceil(Math.sqrt(((right - left) * (bottom - top)) / 250_000)));
  const sum = [0, 0, 0];
  let weight = 0;
  for (let y = top; y < bottom; y += step) {
    for (let x = left; x < right; x += step) {
      if (!inside(quad, x + 0.5, y + 0.5)) continue;
      const i = (y * render.width + x) * 4;
      const a = render.data[i + 3]!;
      for (let c = 0; c < 3; c++) sum[c] = sum[c]! + render.data[i + c]! * a;
      weight += a;
    }
  }
  if (weight === 0) return undefined;
  return hex([sum[0]! / weight, sum[1]! / weight, sum[2]! / weight]);
}

function composedHex(
  doc: PsdDocument,
  render: Raster,
  layer: Layer,
  storedPixels: boolean,
): string | undefined {
  const mean = composedAverage(doc, render, layer, { storedPixels });
  return mean && hex(mean);
}

function hex(color: number[]): string {
  return `#${color.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
}

/** Whether a point is inside a convex quad, whichever way its corners turn. */
function inside(quad: Quad, x: number, y: number): boolean {
  let sign = 0;
  for (const [i, [ax, ay]] of quad.entries()) {
    const [bx, by] = quad[(i + 1) % 4]!;
    const cross = (bx - ax) * (y - ay) - (by - ay) * (x - ax);
    if (cross === 0) continue;
    if (sign === 0) sign = Math.sign(cross);
    else if (Math.sign(cross) !== sign) return false;
  }
  return true;
}

export function formatInspect(report: PsdDocument, warnings: Warning[] = report.warnings): string {
  const lines = [
    `${report.width}x${report.height} ${report.colorMode} ${report.bitsPerChannel}-bit`,
    "Layers (top to bottom):",
  ];
  const walk = (layers: Layer[], depth: number) => {
    for (const layer of layers) {
      const indent = "  ".repeat(depth + 1);
      lines.push(`${indent}${describe(layer)}`);
      lines.push(...details(layer).map((line) => `${indent}    ${line}`));
      if (layer.children) walk(layer.children, depth + 1);
    }
  };
  walk(report.layers, 0);
  if (warnings.length > 0) {
    lines.push("Warnings:", ...warnings.map((warning) => `  ${warning.message}`));
  }
  return lines.join("\n");
}

function describe(layer: Layer): string {
  const parts = [`"${layer.name}"`, `[${layer.kind}]`, `id:${layer.id}`];
  if (!layer.visible) parts.push("hidden");
  if (layer.bounds) parts.push(box(layer.bounds));
  if (layer.blendMode !== "normal") parts.push(layer.blendMode);
  if (layer.opacity < 1) parts.push(`opacity ${Math.round(layer.opacity * 100)}%`);
  if (layer.fillOpacity < 1) parts.push(`fill ${Math.round(layer.fillOpacity * 100)}%`);
  if (layer.clipping) parts.push("clipped");
  if (layer.mask) parts.push(maskLabel(layer.mask));
  if (layer.vectorMask) parts.push("vector mask");
  return parts.join(" ");
}

function details(layer: Layer): string[] {
  const lines: string[] = [];
  if (layer.fill) lines.push(`fill: ${layer.fill.color ?? layer.fill.type}`);
  if (layer.adjustment) lines.push(`adjustment: ${layer.adjustment}`);
  if (layer.effects.length > 0) lines.push(`effects: ${layer.effects.join(", ")}`);
  const smart = layer.smartObject;
  if (smart) {
    lines.push(`selector: ${layer.selector}`);
    lines.push(`quad: ${smart.quad.map(([x, y]) => `(${round(x, 1)}, ${round(y, 1)})`).join(" ")}`);
    lines.push(`content: ${round(smart.contentWidth)}x${round(smart.contentHeight)}`);
    const mesh = smart.warp.meshPoints ? ` (${smart.warp.meshPoints} mesh points)` : "";
    lines.push(`warp: ${smart.warp.style}${mesh}`);
    if (smart.filters.length > 0) {
      lines.push(
        `filters: ${smart.filters.map((f) => (f.enabled ? f.type : `${f.type} (off)`)).join(", ")}`,
      );
    }
    if (smart.sharedWith.length > 0) {
      lines.push(`shared source with: ${smart.sharedWith.map((id) => `id:${id}`).join(", ")}`);
    }
  }
  return lines;
}

function box(b: Bounds): string {
  return `[${b.left},${b.top} ${b.right - b.left}x${b.bottom - b.top}]`;
}

function roundQuad(quad: Quad): Quad {
  const point = ([x, y]: Quad[number]) => [round(x), round(y)] as const;
  return [point(quad[0]), point(quad[1]), point(quad[2]), point(quad[3])];
}

/** Rounds to `digits` decimals: the report shows `1791`, not `1790.9999999999998`. */
function round(n: number, digits = 2): number {
  const scale = 10 ** digits;
  return Math.round(n * scale) / scale;
}

function maskLabel(mask: NonNullable<Layer["mask"]>): string {
  const notes: string[] = [];
  if (mask.disabled) notes.push("disabled");
  if (!mask.bounds) notes.push(`empty, default ${mask.defaultColor}`);
  return notes.length > 0 ? `mask (${notes.join(", ")})` : "mask";
}

export function formatVerify(
  result: DocumentVerification,
  layers: LayerVerification[] = [],
): string {
  const lines: string[] = [];
  if (!result.available) {
    lines.push(`Document: no usable preview (${result.caveat ?? "none stored"})`);
  } else {
    const psnr = dbOrIdentical(result.psnr);
    lines.push(
      `Document: ${psnr}, ${dbOrIdentical(result.psnrQuarter)} at 1/4 (max error ${result.maxError.toFixed(1)}, ${result.pixels} px)`,
    );
    if (result.caveat) lines.push(`Caveat: ${result.caveat}`);
  }
  if (result.missing.length > 0) {
    lines.push("Not rendered or approximated:");
    for (const { level, feature, count } of result.missing) {
      lines.push(`  ${level}: ${feature} (${count})`);
    }
  }
  if (layers.length > 0) {
    lines.push("Smart objects, recomputed from their content vs the stored pixels:");
    for (const layer of layers) lines.push(`  ${formatLayer(layer)}`);
  }
  lines.push(summary(result, layers));
  return lines.join("\n");
}

/** One line: does the render hold to the bars, for the document and for its smart objects. */
function summary(result: DocumentVerification, layers: LayerVerification[]): string {
  const document =
    result.passed === null
      ? "document not compared"
      : `document ${result.passed ? "reaches" : "is below"} ${DOCUMENT_PSNR_MIN} dB at 1/4`;
  const compared = layers.filter((layer) => layer.passed !== null);
  const failing = compared.filter((layer) => !layer.passed).map((layer) => layer.selector);
  const objects =
    layers.length === 0
      ? ""
      : compared.length === 0
        ? "; no smart object compared"
        : `; ${compared.length - failing.length} of ${compared.length} compared smart objects reach ${LAYER_PSNR_MIN} dB visible at 1/4${failing.length > 0 ? ` (below: ${failing.join(", ")})` : ""}`;
  return `Fidelity: ${document}${objects}`;
}

function formatLayer(layer: LayerVerification): string {
  const head = `${layer.selector} [${layer.kind}]`;
  if (!layer.available) return `${head} not compared: ${layer.reason}`;
  const psnr = dbOrIdentical(layer.psnr);
  return `${head} ${layer.passed ? "pass" : "FAIL"} ${psnr}, ${dbOrIdentical(layer.psnrQuarterVisible)} visible, ${dbOrIdentical(layer.psnrQuarter)} at 1/4 (max error ${layer.maxError.toFixed(1)}, ${layer.pixels} px)`;
}

function dbOrIdentical(psnr: number | null): string {
  if (psnr === null) return "not measured";
  return psnr >= IDENTICAL_DB ? "identical" : `${psnr.toFixed(1)} dB`;
}
