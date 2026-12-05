import type { Bounds, Layer, PsdDocument } from "./psd/model.ts";
import type { DocumentVerification } from "./verify.ts";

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

export function formatVerify(result: DocumentVerification): string {
  const lines: string[] = [];
  if (!result.available) {
    lines.push(`Document: no usable preview (${result.caveat ?? "none stored"})`);
  } else {
    const psnr = result.psnr === null ? "identical" : `${result.psnr.toFixed(1)} dB`;
    lines.push(`Document: ${psnr} (max error ${result.maxError.toFixed(1)}, ${result.pixels} px)`);
    if (result.caveat) lines.push(`Caveat: ${result.caveat}`);
  }
  if (result.missing.length > 0) {
    lines.push("Not rendered:");
    for (const { feature, count } of result.missing) lines.push(`  ${feature} (${count})`);
  }
  return lines.join("\n");
}
