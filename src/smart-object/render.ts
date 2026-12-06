import type { Layer, PsdDocument, Quad } from "../psd/model.ts";
import { placedData } from "../psd/pixels.ts";
import type { Pyramid } from "../raster/sample.ts";
import { contentOf, releaseContent } from "./content.ts";
import { cylinderLattice, cylinderRecordOf } from "./cylinder.ts";
import { drawLattices, marginBounds } from "./draw.ts";
import type { SmartObjectPixels } from "./draw.ts";
import {
  applyFilters,
  filterMargin,
  hasFilters,
  missingDisplacementMap,
  unfilterable,
} from "./filters.ts";
import type { RenderIssue } from "./filters.ts";
import { homography, project, rectCorners } from "./homography.ts";
import { hullOf, identityGrid, isIdentity, meshGridOf, tessellate } from "./mesh.ts";
import type { MeshGrid } from "./mesh.ts";
import type { DocumentRenderer } from "./content.ts";

export type { RenderIssue, SmartObjectPixels };

export type SmartObjectRender = { pixels: SmartObjectPixels } | { reason: string };

/** Lattice steps per patch for a plain perspective: fine enough to follow the homography. */
const PERSPECTIVE_DIVISIONS = 64;
/** Lattice steps per patch for a deformed mesh, measured rather than known: see docs/fidelity.md. */
const WARP_DIVISIONS = 8;

/** Stands for a point on or behind the horizon: its cells are not drawn. */
const OFF_HORIZON: readonly [number, number] = [NaN, NaN];

const renders = new WeakMap<Layer, SmartObjectRender>();

/** Warp styles drawn from the content. Other styles keep their stored pixels. */
export const RENDERED_WARPS = new Set(["none", "custom", "cylinder"]);

/**
 * What stops the layer from being recomputed from its content, as the file describes it. The
 * reader warns about each one.
 */
export function renderIssues(layer: Layer): RenderIssue[] {
  const smart = layer.smartObject;
  if (!smart) return [];
  const { style } = smart.warp;
  const issues: RenderIssue[] = [];
  if (!RENDERED_WARPS.has(style)) {
    issues.push({
      code: "warp",
      feature: `${style} warp`,
      reason: `${style} warp is not rendered`,
    });
  } else if (style === "custom" && !meshGridOf(placedData(layer)?.warp)) {
    issues.push({
      code: "warp",
      feature: "custom warp without a usable mesh",
      reason: "the warp mesh is not usable",
    });
  } else if (style === "cylinder" && !cylinderRecordOf(placedData(layer)?.warp)) {
    issues.push({
      code: "warp",
      feature: "cylinder warp without usable values",
      reason: "the cylinder warp values are not usable",
    });
  }
  return [...issues, ...unfilterable(layer)];
}

/**
 * Why the layer cannot be recomputed from its content, or `undefined` when it can. Its stored
 * pixels stay the better source in that case.
 */
export function unrenderable(layer: Layer): string | undefined {
  if (!layer.smartObject) return "not a smart object";
  return (renderIssues(layer)[0] ?? missingDisplacementMap(layer))?.reason;
}

/**
 * Renders a smart object from its content: the content goes through the warp mesh, then through
 * a homography that sends the hull of the mesh onto the placement quad. A cylinder warp is drawn
 * as its own lattice instead. Memoized per layer.
 */
export function renderSmartObject(
  doc: PsdDocument,
  layer: Layer,
  renderEmbedded: DocumentRenderer,
): SmartObjectRender {
  let render = renders.get(layer);
  if (!render) {
    render = compute(doc, layer, renderEmbedded);
    renders.set(layer, render);
  }
  return render;
}

/** Drops the memoized render of a layer, after its content was replaced. */
export function invalidateRender(layer: Layer): void {
  renders.delete(layer);
}

function compute(
  doc: PsdDocument,
  layer: Layer,
  renderEmbedded: DocumentRenderer,
): SmartObjectRender {
  const smart = layer.smartObject;
  const placed = placedData(layer);
  if (!smart || !placed) return { reason: "not a smart object" };
  const content = contentOf(doc, smart, renderEmbedded);
  if ("reason" in content) {
    releaseContent(doc, smart);
    return content;
  }
  const { pyramid, width, height } = content;
  try {
    // Filters work on the layer as the document shows it, and may pull in content from outside
    // the canvas, as far as their own reach.
    const filtered = hasFilters(layer);
    const margin = filtered ? filterMargin(layer, doc) : 0;
    const record = smart.warp.style === "cylinder" ? cylinderRecordOf(placed.warp) : undefined;
    const pixels = record
      ? drawLattices(
          pyramid,
          width,
          height,
          [cylinderLattice(record, smart.quad, { width, height })],
          marginBounds(doc, margin),
        )
      : // Styles without a mesh of their own draw the content flat, in the quad.
        warpToDocument(
          pyramid,
          width,
          height,
          meshGridOf(placed.warp) ?? identityGrid(),
          smart.quad,
          doc,
          margin,
        );
    return { pixels: filtered ? applyFilters(layer, pixels, doc, margin) : pixels };
  } catch (error) {
    // A degenerate quad or hull has no homography: draw the stored pixels instead of failing.
    return { reason: error instanceof Error ? error.message : String(error) };
  } finally {
    releaseContent(doc, smart);
  }
}

/**
 * Draws a texture through a mesh onto a quad. Photoshop stores the placement of a warped layer
 * as the quad that the hull of the control points (their bounding box) is mapped to.
 *
 * The mesh is tessellated into cells, each split into two triangles from its top-left to its
 * bottom-right corner, filled with affine texture mapping. Two models place the vertices, and
 * the stored pixels decide which applies:
 * - no warp, or a custom mesh that is the identity grid, is a plain perspective: the surface
 *   goes through the homography point by point. Drawing the identity mesh as a cage instead
 *   loses 9 dB;
 * - a deformed mesh is a cage drawn in the document: the homography moves the control points
 *   and the Bezier surface is built from those. Projecting the surface instead misses by
 *   several pixels.
 */
export function warpToDocument(
  texture: Pyramid,
  width: number,
  height: number,
  grid: MeshGrid,
  quad: Quad,
  canvas: { width: number; height: number },
  /** How far outside the canvas the surface is drawn, in pixels. */
  margin = 0,
): SmartObjectPixels {
  const limit = marginBounds(canvas, margin);
  const hull = hullOf(grid);
  const map = homography(rectCorners(hull.left, hull.top, hull.right, hull.bottom), quad);
  let mesh;
  if (isIdentity(grid, hull)) {
    mesh = tessellate(grid, PERSPECTIVE_DIVISIONS);
    for (let i = 0; i < mesh.xy.length; i += 2) {
      const p = project(map, mesh.xy[i]!, mesh.xy[i + 1]!) ?? OFF_HORIZON;
      mesh.xy[i] = p[0];
      mesh.xy[i + 1] = p[1];
    }
  } else {
    const points = grid.points.map(([x, y]) => project(map, x, y) ?? OFF_HORIZON);
    mesh = tessellate({ ...grid, points }, WARP_DIVISIONS);
  }
  return drawLattices(texture, width, height, [mesh], limit);
}
