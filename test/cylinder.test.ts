import assert from "node:assert/strict";
import { test } from "node:test";
import type { Quad } from "../src/psd/model.ts";
import type { Lattice } from "../src/smart-object/draw.ts";
import { cylinderLattice, cylinderRecordOf } from "../src/smart-object/cylinder.ts";

const content = { width: 950, height: 919 };
const values = [28.26, 855.1, 1195.65, 75.06, 0.0554, 0.1382, 0.9];
const record = cylinderRecordOf({ values })!;
const rect: Quad = [
  [100, 50],
  [300, 50],
  [300, 250],
  [100, 250],
];

const at = (lattice: Lattice, column: number, row: number) => {
  const i = (row * lattice.width + column) * 2;
  return { x: lattice.xy[i]!, y: lattice.xy[i + 1]!, u: lattice.uv![i]!, v: lattice.uv![i + 1]! };
};

test("the outermost columns lie on the left and right sides of the quad", () => {
  const trapezoid: Quad = [
    [120, 40],
    [280, 60],
    [300, 260],
    [100, 240],
  ];
  const lattice = cylinderLattice(record, trapezoid, content);
  const last = lattice.width - 1;
  const side = (a: readonly [number, number], b: readonly [number, number], x: number, y: number) =>
    (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);
  for (let row = 0; row < lattice.height; row++) {
    const l = at(lattice, 0, row);
    const r = at(lattice, last, row);
    // Both sides are about 200 px long: the cross product over 200 is the distance to the line.
    assert.ok(Math.abs(side(trapezoid[3], trapezoid[0], l.x, l.y)) / 200 < 1e-6);
    assert.ok(Math.abs(side(trapezoid[1], trapezoid[2], r.x, r.y)) / 200 < 1e-6);
  }
});

test("positive depths put the top corners on the top edge and the bottom of the front on the bottom edge", () => {
  const lattice = cylinderLattice(record, rect, content);
  const last = lattice.width - 1;
  const middle = last / 2;
  assert.ok(Math.abs(at(lattice, 0, 0).y - 50) < 1e-6);
  assert.ok(Math.abs(at(lattice, last, 0).y - 50) < 1e-6);
  assert.ok(Math.abs(at(lattice, middle, lattice.height - 1).y - 250) < 1e-6);
  assert.ok(at(lattice, middle, 0).y > 50);
});

test("at distance 0 the visible band spans two thirds of the content around the middle", () => {
  const lattice = cylinderLattice({ ...record, distance: 0 }, rect, content);
  const last = lattice.width - 1;
  assert.ok(Math.abs(at(lattice, 0, 0).u / content.width - 1 / 6) < 1e-9);
  assert.ok(Math.abs(at(lattice, last, 0).u / content.width - 5 / 6) < 1e-9);
});

test("values that cannot describe a cylinder give no record", () => {
  assert.equal(cylinderRecordOf(undefined), undefined);
  assert.equal(cylinderRecordOf({ values: values.slice(0, 6) } as never), undefined);
  assert.equal(cylinderRecordOf({ values: [...values, 0] } as never), undefined);
  assert.equal(cylinderRecordOf({ values: [100, 855, 100, 75, 0, 0, 0.5] } as never), undefined);
  assert.equal(cylinderRecordOf({ values: [28, 855, 1195, 75, 0, 0, 1.5] } as never), undefined);
  assert.deepEqual(cylinderRecordOf({ values }), {
    left: 28.26,
    bottom: 855.1,
    right: 1195.65,
    top: 75.06,
    topDepth: 0.0554,
    bottomDepth: 0.1382,
    distance: 0.9,
  });
});
