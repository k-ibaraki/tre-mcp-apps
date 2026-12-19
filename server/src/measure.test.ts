import { describe, expect, test } from "vitest";
import { measureRecords } from "./measure.js";

describe("measureRecords", () => {
  test("件数と、JSON にしたときの UTF-8 のバイト数を返す", () => {
    const records = [{ title: "検索" }, { title: "a" }];

    const result = measureRecords(records);

    expect(result.count).toBe(2);
    // 日本語は 1 文字 3 バイトになるので、文字数ではなくバイト数で数えていることを確かめる
    expect(result.bytes).toBe(
      Buffer.byteLength(JSON.stringify(records), "utf8"),
    );
    expect(result.bytes).toBeGreaterThan(JSON.stringify(records).length);
  });

  test("項目ごとに、値が入っていた件数を数える。null・undefined・空文字は数えない", () => {
    const records = [
      { id: "1", merged_at: "2026-12-01", first_commit_at: null },
      { id: "2", merged_at: "", labels: ["backend"] },
      { id: "3", first_commit_at: undefined, labels: [] },
    ];

    const result = measureRecords(records);

    expect(result.fields).toEqual({ id: 3, labels: 2, merged_at: 1 });
  });

  test("項目は名前の順に並べる", () => {
    const result = measureRecords([{ b: 1, a: 1, c: 1 }]);

    expect(Object.keys(result.fields)).toEqual(["a", "b", "c"]);
  });

  test("空の配列では、件数 0・項目なしを返す", () => {
    expect(measureRecords([])).toEqual({ count: 0, bytes: 2, fields: {} });
  });
});
