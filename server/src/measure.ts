/**
 * 計測用ツール measure_records の中身（決定21。U1・U2 を確かめ終えたら外す）。
 * 件数・大きさ・項目ごとの件数だけを数え、実績の値そのものは返さない
 */
export interface Measurement {
  /** 受け取った実績の件数 */
  count: number;
  /** 実績の配列を JSON にしたときの大きさ（UTF-8 のバイト数） */
  bytes: number;
  /** 項目の名前ごとの、値が入っていた件数。名前の順に並べる */
  fields: Record<string, number>;
}

/** null・undefined・空文字は、項目が取れなかったとみなす（Claude は取れなかった項目を null で埋めることがある） */
function hasValue(value: unknown): boolean {
  return value !== null && value !== undefined && value !== "";
}

export function measureRecords(
  records: Record<string, unknown>[],
): Measurement {
  const counts = new Map<string, number>();
  for (const record of records) {
    for (const [key, value] of Object.entries(record)) {
      if (hasValue(value)) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return {
    count: records.length,
    bytes: Buffer.byteLength(JSON.stringify(records), "utf8"),
    fields: Object.fromEntries(
      [...counts].sort(([a], [b]) => a.localeCompare(b)),
    ),
  };
}
