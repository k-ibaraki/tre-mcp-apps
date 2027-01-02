import type { DurationWorkUnit } from "./duration-model.js";
import type { EstimateInput, WorkType } from "./estimate-input.js";
import { DAY_MS } from "./jst-date.js";
import {
  isInRepository,
  nameOf,
  pickPullRequests,
} from "./pull-request-records.js";
import type { SavedRecord } from "./records.js";

// 保存済みの実績を、見積りに使う作業単位にまとめる

export type SavedPullRequest = Extract<SavedRecord, { source: "github" }>;

/** 保存済みの実績を、作業単位にまとめたもの */
export interface WorkUnitRecords {
  project: string;
  sizeClass: number;
  workType: WorkType;
  records: SavedPullRequest[];
}

/** 実績を作業単位にまとめる。見つからないものと、入れ方の矛盾は problems に足す */
export function collectWorkUnits(
  input: EstimateInput,
  saved: SavedPullRequest[],
  problems: string[],
): WorkUnitRecords[] {
  const missing = new Set<string>();
  const foreign = new Set<string>();
  const repeated = new Set<string>();
  const seen = new Set<string>();
  const units: WorkUnitRecords[] = [];
  for (const { name, repositories, workUnits } of input.projects) {
    // 保存した後に名前が変わったリポジトリは、前の名前の実績も、同じリポジトリのものとみなす
    const own = new Set(
      saved.flatMap((record) =>
        repositories.some((repository) => isInRepository(record, repository))
          ? [record.repositoryId]
          : [],
      ),
    );
    for (const { pullRequests, sizeClass, workType } of workUnits) {
      const picked = pickPullRequests(saved, pullRequests);
      for (const key of picked.missing) missing.add(key);
      for (const record of picked.picked) {
        if (!own.has(record.repositoryId)) {
          foreign.add(`${nameOf(record)}（${name}）`);
        }
        if (seen.has(record.id)) repeated.add(nameOf(record));
        seen.add(record.id);
      }
      units.push({
        project: name,
        sizeClass: input.sizeClasses.indexOf(sizeClass),
        workType,
        records: picked.picked,
      });
    }
  }
  const add = (what: string, items: Set<string>) => {
    if (items.size > 0) problems.push(`${what}: ${[...items].join(", ")}`);
  };
  add(
    "保存済みの実績に無い PR がある。list_records が返したリポジトリ名と番号かを確かめ、保存していないものなら、作業単位から外すか、先に collect_pull_requests で集めて保存する",
    missing,
  );
  add(
    "案件の repositories に無いリポジトリの PR が入っている。リポジトリの名前が変わっていたら、repositories には、保存したときの名前（list_records が返した名前）だけを渡す",
    foreign,
  );
  add("2 つ以上の作業単位に入っている PR がある", repeated);
  return units;
}

/** 日数は、最初の着手から最後の終了まで。日時の分かる実績が無い作業単位は、日数の推定に使わない */
export function toDurationUnits(units: WorkUnitRecords[]): DurationWorkUnit[] {
  return units.flatMap(({ records, workType, ...unit }) => {
    const times = records.flatMap(({ startedAt, endedAt }) =>
      startedAt !== undefined && endedAt !== undefined
        ? [{ start: Date.parse(startedAt), end: Date.parse(endedAt) }]
        : [],
    );
    if (times.length === 0) return [];
    const end = Math.max(...times.map((t) => t.end));
    const start = Math.min(...times.map((t) => t.start));
    return [
      {
        ...unit,
        isScheduledPr: workType === "scheduledPr",
        durationDays: (end - start) / DAY_MS,
        endedAt: new Date(end).toISOString(),
      },
    ];
  });
}
