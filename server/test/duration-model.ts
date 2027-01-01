import {
  createDurationSampler,
  type DurationDraw,
  type DurationWorkUnit,
} from "../src/duration-model.js";
import type { Random } from "../src/random.js";

// 1 件ごとの日数のテストで、共通に使うもの

export const unit = (
  durationDays: number,
  rest: Partial<DurationWorkUnit> = {},
): DurationWorkUnit => ({
  project: "A",
  sizeClass: 1,
  isScheduledPr: false,
  durationDays,
  endedAt: "2026-12-01T00:00:00Z",
  ...rest,
});

/** 15・50・85% の値 */
export const quantiles = (values: number[]) => {
  const sorted = values.toSorted((a, b) => a - b);
  return [0.15, 0.5, 0.85].map((p) => sorted[Math.floor(p * sorted.length)]);
};

/** order 番目の対象の日数を、組ごとに 1 つずつ選ぶ。project が無ければ、新規案件にする */
export function predict(
  draws: DurationDraw[],
  random: Random,
  {
    project,
    sizeClass = 1,
    order = 1,
  }: { project?: string; sizeClass?: number; order?: number } = {},
): number[] {
  return draws.map((draw) => {
    const next = createDurationSampler(draw, random, project);
    for (let i = 1; i < order; i++) next(sizeClass);
    return next(sizeClass);
  });
}
