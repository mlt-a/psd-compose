import type { Bounds, Layer, PsdDocument, Quad, Warning } from "./psd/model.ts";
import { walkLayers } from "./psd/selector.ts";
import type { Raster } from "./raster/buffer.ts";
import { coveringLayer } from "./verify.ts";
import type { DocumentVerification, LayerVerification } from "./verify.ts";

export interface LayerSummary {
  id: number;
  name: string;
  kind: Layer["kind"];
  visible: boolean;
  bounds?: Bounds;
  children?: LayerSummary[];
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
  /** Mean color of the render under the quad, `#rrggbb`. Absent when nothing is drawn there. */
  averageColor?: string;
}

export interface Replacement {
  /** The selector given by the caller. */
  selector: string;
  /** Every smart object that now shows the new content: layers that share a source change together. */
  affectedLayers: { id: number; selector: string }[];
}

export interface DocumentReport {
  document: { width: number; height: number };
  layers: LayerSummary[];
  smartObjects: SmartObjectSummary[];
  fills: { id: number; name: string; color: string }[];
  replacements: Replacement[];
  warnings: Warning[];
}

/** A top layer that hides everything under it is a mock-up instruction layer: hide it by choice. */
export function coverWarning(doc: PsdDocument): Warning | undefined {
  const name = coveringLayer(doc);
  if (!name) return undefined;
  return {
    code: "cover",
    message: `covering layer "${name}" hides the document: hide it with --hide`,
  };
}

/** Summarizes the document as it stands, with `render` the composite of its current state. */
export function buildReport(
  doc: PsdDocument,
  render: Raster,
  replacements: Replacement[],
): DocumentReport {
  const smartObjects: SmartObjectSummary[] = [];
  const fills: DocumentReport["fills"] = [];
  walkLayers(doc.layers, (layer) => {
    const smart = layer.smartObject;
    if (smart) {
      const color = averageColor(render, smart.quad);
      smartObjects.push({
        selector: layer.selector ?? `id:${layer.id}`,
        id: layer.id,
        visible: layer.visible,
        quad: smart.quad,
        contentWidth: smart.contentWidth,
        contentHeight: smart.contentHeight,
        warp: smart.warp.style,
        filters: smart.filters.filter((f) => f.enabled).map((f) => f.type),
        ...(color && { averageColor: color }),
      });
    }
    if (layer.fill?.color) fills.push({ id: layer.id, name: layer.name, color: layer.fill.color });
  });
  return {
    document: { width: doc.width, height: doc.height },
    layers: doc.layers.map(summarize),
    smartObjects,
    fills,
    replacements,
    warnings: [...doc.warnings, ...[coverWarning(doc)].filter((w) => w !== undefined)],
  };
}

function summarize(layer: Layer): LayerSummary {
  return {
    id: layer.id,
    name: layer.name,
    kind: layer.kind,
    visible: layer.visible,
    ...(layer.bounds && { bounds: layer.bounds }),
    ...(layer.children && { children: layer.children.map(summarize) }),
  };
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
  return `#${sum
    .map((v) =>
      Math.round(v / weight)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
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

export function formatInspect(report: PsdDocument): string {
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
  if (report.warnings.length > 0) {
    lines.push("Warnings:", ...report.warnings.map((warning) => `  ${warning.message}`));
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
    lines.push(`quad: ${smart.quad.map(([x, y]) => `(${round(x)}, ${round(y)})`).join(" ")}`);
    lines.push(`content: ${smart.contentWidth}x${smart.contentHeight}`);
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

function round(n: number): number {
  return Math.round(n * 10) / 10;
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
    lines.push("Not rendered:");
    for (const { feature, count } of result.missing) lines.push(`  ${feature} (${count})`);
  }
  if (layers.length > 0) {
    lines.push("Smart objects, recomputed from their content vs the stored pixels:");
    for (const layer of layers) lines.push(`  ${formatLayer(layer)}`);
  }
  return lines.join("\n");
}

function formatLayer(layer: LayerVerification): string {
  const head = `${layer.selector} [${layer.kind}]`;
  if (!layer.available) return `${head} not compared: ${layer.reason}`;
  const psnr = dbOrIdentical(layer.psnr);
  return `${head} ${psnr}, ${dbOrIdentical(layer.psnrQuarterVisible)} visible, ${dbOrIdentical(layer.psnrQuarter)} at 1/4 (max error ${layer.maxError.toFixed(1)}, ${layer.pixels} px)`;
}

function dbOrIdentical(psnr: number | null): string {
  return psnr === null ? "identical" : `${psnr.toFixed(1)} dB`;
}
