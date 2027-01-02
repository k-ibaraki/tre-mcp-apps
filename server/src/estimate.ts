import type { McpServer } from "@modelcontextprotocol/server";
import { estimateDuration } from "./duration-estimate.js";
import { EstimateInput } from "./estimate-input.js";
import { prepareEstimate } from "./estimate-preparation.js";
import { toResult } from "./estimate-result.js";
import { toCounted } from "./estimate-start-rate.js";
import { findOrg, type Login } from "./github-verifier.js";
import { toJstDate } from "./jst-date.js";
import { readToken } from "./pull-request-search.js";
import type { Services } from "./services.js";
import { hideStoreError } from "./store-error.js";

/**
 * 乱数の種。見積りを保存するまでは、いつも同じ値を使う（決定43）。
 * 同じ引数なら同じ結果になる。人数だけを変えたときや、リスクを最後に足したときは、
 * 元からある分の乱数も変わらないので、差を比べやすい
 */
const SEED = 1;

export function registerEstimate(
  server: McpServer,
  login: Login,
  { records, pullRequests, log }: Services,
): void {
  server.registerTool(
    "estimate",
    {
      title: "日数を見積もる",
      description:
        "保存済みの PR の実績から、対象がすべて終わるまでの日数を見積もり、中央値と、85%・95% の確率で収まる日数を返す。GitHub の実績に表れない作業の分は、補正の倍率を掛けて足し、補正前と補正後の両方の値を返す（「補正なし」なら、補正前の値だけ）。先に list_records で実績を読み、対象と同じ粒度の作業単位にまとめて、大きさを決めておく。着手のペースの元にする週ごとの PR の件数と人数は、このツールが GitHub で数える。引数に足りないものや矛盾があると、計算せずに、直すところを返す。結果は保存しない。まだできないもの: 工数の見積り、始まって 8 週に満たない継続案件、日数の分かる実績が 1 件も無い見積り、PR を使わない案件。これらを頼まれたら、推測で埋めずに、まだできないと伝える。",
      inputSchema: EstimateInput,
      annotations: { readOnlyHint: true },
    },
    async (input, ctx) => {
      const org = findOrg(login, input.org);
      const token = readToken(ctx.http?.authInfo);
      const today = toJstDate(Date.now());
      const saved = await hideStoreError(log, "実績を読め", () =>
        records.list(org.id),
      );
      const { savedPullRequests, units, durationUnits, sources } =
        prepareEstimate(input, saved, org.name, today);
      const counts = await pullRequests.count(token, org, sources, today);
      const counted = toCounted(sources, counts, units);
      const { ongoingProject, sizeClasses, correctionFactor } = input;
      const ongoing = counted.find((c) => c.source.name === ongoingProject);
      // 新規案件で人数が無いときは、確かめたときに止めている
      const teamSize = (input.teamSize ?? ongoing?.reference.people) as number;
      const result = estimateDuration({
        targets: input.targets.map(({ sizeClass }) =>
          sizeClasses.indexOf(sizeClass),
        ),
        units: durationUnits,
        sizeClassCount: sizeClasses.length,
        referenceProjects: counted.map(({ reference }) => reference),
        teamSize,
        project: ongoing?.source.name,
        risks: input.risks.map(({ probability, days }) => ({
          probability,
          days: [days.min, days.mostLikely, days.max],
        })),
        correctionFactor: correctionFactor
          ? [
              correctionFactor.min,
              correctionFactor.median,
              correctionFactor.max,
            ]
          : undefined,
        seed: SEED,
      });
      return toResult(
        input,
        savedPullRequests,
        result,
        teamSize,
        durationUnits,
        counted,
      );
    },
  );
}
