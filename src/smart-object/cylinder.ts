import type { Warp } from "ag-psd";
import type { Quad } from "../psd/model.ts";
import type { Lattice } from "./draw.ts";
import { homography, project, rectCorners } from "./homography.ts";
import { weights } from "./mesh.ts";

/** The seven values of a cylinder warp, in content space (y down). */
export interface CylinderRecord {
  left: number;
  bottom: number;
  right: number;
  top: number;
  topDepth: number;
  bottomDepth: number;
  distance: number;
}

type CylinderValues = [
  left: number,
  bottom: number,
  right: number,
  top: number,
  topDepth: number,
  bottomDepth: number,
  distance: number,
];

/** Steps across the visible arc, and down each column. */
const WIDTH_STEPS = 128;
const HEIGHT_STEPS = 64;

/** The cylinder record of a warp. `undefined` when the values cannot describe a cylinder. */
export function cylinderRecordOf(warp: Warp | undefined): CylinderRecord | undefined {
  const values = warp?.values;
  if (values?.length !== 7 || !values.every(Number.isFinite)) return undefined;
  const [left, bottom, right, top, topDepth, bottomDepth, distance] = values as CylinderValues;
  if (!(right > left) || !(bottom > top) || distance < 0 || distance > 1) return undefined;
  return { left, bottom, right, top, topDepth, bottomDepth, distance };
}

/**
 * The cylinder as one lattice. The content covers the front half-turn. Each column is a point
 * of the arc in front of the silhouette, placed by the projection of the cylinder. Down, each
 * column is a cubic Bezier whose control points are four projected points. The content past the
 * silhouette is not drawn.
 */
export function cylinderLattice(
  record: CylinderRecord,
  quad: Quad,
  content: { width: number; height: number },
): Lattice {
  const { left, bottom, right, top, topDepth, bottomDepth, distance } = record;
  const xc = (left + right) / 2;
  const radius = (right - left) / 2;
  const view = 1 + 50 ** distance;
  const thetaS = Math.acos(1 / view);
  const h = (theta: number) => Math.sin(theta) / (view - Math.cos(theta));
  const hEdge = h(thetaS);

  const envelopeTop = Math.min(top, top + topDepth * radius);
  const envelopeBottom = Math.max(bottom, bottom + bottomDepth * radius);
  const map = homography(rectCorners(left, envelopeTop, right, envelopeBottom), quad);

  const width = WIDTH_STEPS + 1;
  const height = HEIGHT_STEPS + 1;
  const xy = new Float64Array(width * height * 2).fill(NaN);
  const uv = new Float64Array(width * height * 2);
  const rowWeights = new Float64Array(4 * height);
  for (let k = 0; k < height; k++) weights(k / HEIGHT_STEPS, rowWeights.subarray(4 * k, 4 * k + 4));
  for (let i = 0; i < width; i++) {
    const theta = -thetaS + (2 * thetaS * i) / WIDTH_STEPS;
    const x = xc + (radius * h(theta)) / hEdge;
    const e = Math.sqrt(Math.max(0, 1 - ((x - xc) / radius) ** 2));
    const yTop = top + topDepth * radius * e;
    const yBottom = bottom + bottomDepth * radius * e;
    const [p0, p1, p2, p3] = [0, 1, 2, 3].map((j) =>
      project(map, x, yTop + ((yBottom - yTop) * j) / 3),
    );
    const projected = p0 && p1 && p2 && p3;
    const u = (0.5 + theta / Math.PI) * content.width;
    for (let k = 0; k < height; k++) {
      const at = (k * width + i) * 2;
      uv[at] = u;
      uv[at + 1] = (k / HEIGHT_STEPS) * content.height;
      if (!projected) continue;
      const w = 4 * k;
      xy[at] =
        rowWeights[w]! * p0[0] +
        rowWeights[w + 1]! * p1[0] +
        rowWeights[w + 2]! * p2[0] +
        rowWeights[w + 3]! * p3[0];
      xy[at + 1] =
        rowWeights[w]! * p0[1] +
        rowWeights[w + 1]! * p1[1] +
        rowWeights[w + 2]! * p2[1] +
        rowWeights[w + 3]! * p3[1];
    }
  }
  return { width, height, xy, uv };
}
