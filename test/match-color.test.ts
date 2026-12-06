import assert from "node:assert/strict";
import { test } from "node:test";
import { solveColor } from "../src/match-color.ts";
import type { Rgb } from "../src/match-color.ts";

/** A solver run on a channel response `f`, the same for the three channels. */
async function solve(target: number, f: (x: number) => number) {
  let calls = 0;
  const solved = await solveColor([target, target, target], async (source) => {
    calls++;
    return source.map(f) as Rgb;
  });
  return { solved, calls };
}

test("a channel that hardly answers its source still converges within the tries", async () => {
  // A multiply over a dark base: the composed channel moves 0.08 per source unit.
  const { solved, calls } = await solve(20, (x) => 5 + 0.08 * x);
  assert.ok(solved);
  assert.ok(
    solved.composed.every((v) => Math.abs(v - 20) <= 0.5),
    `${solved.composed}`,
  );
  assert.ok(calls <= 6, `${calls} tries`);
});

test("a channel that answers in reverse moves its source the right way", async () => {
  // A difference over a base of 100: the composed channel falls while the source rises.
  const { solved, calls } = await solve(40, (x) => Math.abs(100 - x));
  assert.ok(solved);
  assert.ok(
    solved.composed.every((v) => Math.abs(v - 40) <= 0.5),
    `${solved.composed}`,
  );
  assert.ok(calls <= 4, `${calls} tries`);
});
