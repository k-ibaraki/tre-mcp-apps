import { expect, test } from "vitest";
import { createRandom } from "./random.js";

const COUNT = 200_000;
const draw = (next: () => number) => Array.from({ length: COUNT }, next);
const mean = (values: number[]) => values.reduce((a, b) => a + b) / COUNT;
const variance = (values: number[]) => {
  const center = mean(values);
  return mean(values.map((value) => (value - center) ** 2));
};
const shareBelow = (values: number[], limit: number) =>
  values.filter((value) => value < limit).length / COUNT;

test("種が同じなら同じ並び、違えば違う並びになる", () => {
  const take = (seed: number) => {
    const random = createRandom(seed);
    return [random.uniform(), random.normal(), random.gamma(2)];
  };
  expect(take(1)).toEqual(take(1));
  const seeds = [0, 1, 2, -1, 2 ** 31];
  expect(new Set(seeds.map((seed) => take(seed)[0])).size).toBe(seeds.length);
});

test("一様乱数は、0 と 1 を含まずに均等に散らばり、前の値とつながらない", () => {
  const values = draw(createRandom(1).uniform);
  expect(values.every((value) => value > 0 && value < 1)).toBe(true);
  expect(mean(values)).toBeCloseTo(0.5, 2);
  expect(variance(values)).toBeCloseTo(1 / 12, 2);
  const products = values.map((value, i) => value * (values[i - 1] ?? 0.5));
  expect(mean(products)).toBeCloseTo(0.25, 2);
});

test("標準正規分布に従う", () => {
  const values = draw(createRandom(2).normal);
  expect(mean(values)).toBeCloseTo(0, 1);
  expect(variance(values)).toBeCloseTo(1, 1);
  expect(shareBelow(values, -1)).toBeCloseTo(0.1587, 2);
  expect(shareBelow(values, 2)).toBeCloseTo(0.9772, 2);
  const products = values.map((value, i) => value * (values[i - 1] ?? 0));
  expect(mean(products)).toBeCloseTo(0, 1);
});

test("平均 1 の指数分布に従う", () => {
  const values = draw(createRandom(3).exponential);
  expect(mean(values)).toBeCloseTo(1, 1);
  expect(shareBelow(values, 1)).toBeCloseTo(1 - Math.exp(-1), 2);
});

test.each([1, 2.5, 40])("形が %d のガンマ分布に従う", (shape) => {
  const { gamma } = createRandom(4);
  const values = draw(() => gamma(shape) / shape);
  expect(mean(values)).toBeCloseTo(1, 1);
  expect(variance(values) * shape).toBeCloseTo(1, 1);
  expect(values.every((value) => value > 0)).toBe(true);
});
