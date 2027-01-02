import type { DurationWorkUnit } from "./duration-model.js";
import { type EstimateInput, findProblems } from "./estimate-input.js";
import { toStartRateSources } from "./estimate-start-rate.js";
import { collectWorkUnits, toDurationUnits } from "./estimate-work-units.js";
import { DAY_MS, jstStart } from "./jst-date.js";
import type { SavedRecord } from "./records.js";

// GitHub に問い合わせる前の準備と、まだ見積もれないものの判定

/** 始まってからの日数がこれに満たない継続案件は、終わった作業だけで計算すると日数が短く出る */
const MIN_ONGOING_DAYS = 8 * 7;

/** まだ見積もれないもの。誤った値を出さずに、できないと返す（決定43） */
function assertSupported(
  { ongoingProject, projects }: EstimateInput,
  units: DurationWorkUnit[],
  today: string,
): void {
  const ongoing = projects.find(({ name }) => name === ongoingProject);
  const startedOn = ongoing?.startRateSource?.startedOn;
  if (
    startedOn !== undefined &&
    jstStart(today) - jstStart(startedOn) < MIN_ONGOING_DAYS * DAY_MS
  ) {
    throw new Error(
      `${ongoingProject} は始まって 8 週に満たないので、まだ見積もれません。終わった作業だけで計算すると、日数が実際より短く出るためです。ユーザーにそう伝えてください。`,
    );
  }
  // 進行中の案件は、見積もる日の前日まで数える。見積もる日に始まっていれば、数える日が無い
  const isCountable = ({
    startRateSource: source,
  }: (typeof projects)[number]) =>
    source !== undefined &&
    (source.startedOn < today || source.endedOn !== undefined);
  if (!projects.some(isCountable)) {
    throw new Error(
      "着手のペースの元にできる案件がありません。前の日までに始まっていた似た案件に、startRateSource を付けてください。GitHub の PR を数えられる案件が 1 つも無い見積りは、まだできません。",
    );
  }
  if (units.length === 0) {
    throw new Error(
      "日数の分かる作業単位がありません。似た案件のものも含めて、保存済みの実績を作業単位にまとめて渡すか、先に実績を集めて保存してください。日数の分かる実績が 1 件も無い見積りは、まだできません。",
    );
  }
}

/** GitHub に問い合わせる前に引数を確かめ、計算に使う作業単位と、件数を数える案件にする */
export function prepareEstimate(
  input: EstimateInput,
  saved: SavedRecord[],
  orgName: string,
  today: string,
) {
  const savedPullRequests = saved.filter(
    (record) => record.source === "github",
  );
  const problems = findProblems(input, orgName, today);
  const units = collectWorkUnits(input, savedPullRequests, problems);
  if (problems.length > 0) {
    throw new Error(`引数を直してください:\n- ${problems.join("\n- ")}`);
  }
  const durationUnits = toDurationUnits(units);
  assertSupported(input, durationUnits, today);
  return {
    savedPullRequests,
    units,
    durationUnits,
    sources: toStartRateSources(input),
  };
}
