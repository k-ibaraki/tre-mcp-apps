import * as z from "zod";
import { isSameOrg as isSameName, OrgName } from "./github-verifier.js";
import {
  findOutside,
  PullRequestNumbers,
  Repository,
} from "./repository-input.js";

/** 1 回に見積もれる対象の数。暫定の目安で、claude.ai で試して決め直す（決定43） */
const MAX_TARGETS = 200;

/** 桁違いの値を受け取ると、計算が終わらなかったり、数でない値になったりする */
const People = z.number().min(0.1).max(1_000);
const Days = z.number().min(0).max(3_650);

/** 結果の文にそのまま入れるので、改行を除く。残すと、ツールの案内に見える行を作れる */
const Name = z
  .string()
  .overwrite((text) => text.replace(/[\n\v\f\r\u0085\u2028\u2029]+/g, " "))
  .trim()
  .min(1);
const WorkType = z.enum(["planned", "scheduledPr", "other"]);
export type WorkType = z.infer<typeof WorkType>;

const WorkUnit = z.strictObject({
  pullRequests: z
    .array(PullRequestNumbers)
    .min(1)
    .describe(
      "この作業単位に入れる、保存済みの PR。list_records が返したリポジトリ名で渡す",
    ),
  sizeClass: Name.describe("大きさの区分。sizeClasses のどれか"),
  workType: WorkType.describe(
    "作業の種類。planned は計画した作業、scheduledPr は依存更新などの定期的な自動 PR、other は突発の不具合対応など",
  ),
});

const StartRateSource = z.strictObject({
  repositories: z
    .array(Repository)
    .min(1)
    .optional()
    .describe(
      "PR の件数を数えるリポジトリ。ふつうは省き、案件のすべてのリポジトリで数える。件数が多くて数えきれないときだけ、数える期間に案件の PR が無いリポジトリを除いて渡す",
    ),
  startedOn: z.iso
    .date()
    .describe(
      "案件の始まりの日（日本時間）。26 週より前なら、おおよその日でよい",
    ),
  endedOn: z.iso
    .date()
    .optional()
    .describe(
      "終わった案件なら、最後に終わった日（日本時間）。数えない PR を除いて見た日付を渡す。進行中なら省く",
    ),
  exclude: z
    .strictObject({
      bots: z
        .array(Name)
        .default([])
        .describe("作成した bot の名前。find_pull_requests の bot の値"),
      labels: z.array(Name).default([]),
      pullRequests: z.array(PullRequestNumbers).default([]),
    })
    .describe(
      "数えない PR。どれか 1 つに当てはまるものを除く。除くものが無ければ {}",
    ),
  weekCount: z
    .union([z.literal(8), z.literal(26)])
    .describe(
      "さかのぼって数える週の数。ふつうは 8。除いた後の 8 週の PR が 20 件以下なら 26",
    ),
  remainingWorkTypes: z
    .array(WorkType)
    .min(1)
    .describe("除いた後に残る PR の、作業の種類"),
  people: People.optional().describe(
    "案件に同時に関わっていた人の数。ふつうは省く。サーバーが数えた人数が実際と違うときと、数えられなかったときだけ渡す",
  ),
});

const Project = z.strictObject({
  name: Name.describe("案件名"),
  repositories: z
    .array(Repository)
    .min(1)
    .describe(
      "案件のリポジトリ。保存したときの名前（list_records が返した名前）で渡す。名前が変わり、前の名前と今の名前の両方で保存されていたら、どちらか 1 つだけを渡す",
    ),
  workUnits: z
    .array(WorkUnit)
    .describe("この案件の実績をまとめた作業単位。無ければ []"),
  startRateSource: StartRateSource.optional().describe(
    "着手のペースの元にする案件にだけ付ける。週ごとの PR の件数と人数は、サーバーが GitHub で数える",
  ),
});

/** 倍率で合わせるより、対象の漏れや実績の選び方を見直すほうがよい範囲の、境目。暫定の目安（決定45） */
const CORRECTION_RANGE = { min: 0.5, max: 3 };

const CorrectionFactor = z
  .strictObject(
    {
      min: z.number(),
      median: z
        .number()
        .describe("倍率がそれより小さい確率と大きい確率が、半分ずつになる値"),
      max: z.number(),
      reason: Name.max(300).describe(
        "そう決めた理由。1〜2 文で書く。結果にそのまま出す。金額・単価・契約条件・個人名・認証情報・顧客から口外しないよう求められている内容は書かない",
      ),
    },
    {
      error: ({ input }) =>
        input === undefined
          ? "補正の倍率（correctionFactor）が無い。資料と会話から決めて渡す。ユーザーが補正を望まないときだけ null にする"
          : undefined,
    },
  )
  .nullable()
  .describe(
    `補正の倍率。GitHub の実績に表れない作業（要件の整理、設計、受け入れ確認など）の分を足すために、実績から出した日数に掛ける。資料と会話から、${CORRECTION_RANGE.min}〜${CORRECTION_RANGE.max} 倍の範囲で決める。手がかりが無くても省かず、1.0・1.25・2.0 から始める。null は「補正なし」で、ユーザーが補正を望まないときだけ渡す`,
  );

export const EstimateInput = z.strictObject({
  org: OrgName,
  name: Name.describe("見積りの名前"),
  targets: z
    .array(
      z.strictObject({
        name: Name,
        sizeClass: Name.describe("大きさの区分。sizeClasses のどれか"),
        splitFrom: Name.optional().describe("分けた対象なら、元の対象の名前"),
      }),
    )
    .min(1)
    .max(MAX_TARGETS)
    .describe("見積もる対象。着手する順に並べる"),
  sizeClasses: z
    .array(Name)
    .min(1)
    .max(10)
    .describe('大きさの区分。小さい順に並べる。例: ["小", "中", "大"]'),
  ongoingProject: Name.nullable().describe(
    "継続案件なら、projects に入れたその案件の名前。新規案件なら null",
  ),
  projects: z
    .array(Project)
    .min(1)
    .describe("実績を使う案件と、着手のペースの元にする案件"),
  teamSize: People.optional().describe(
    "今回の人数。見積もる作業に同時に関わる人の数で、一部の時間だけ関わる人は 0.5 人のように数える。新規案件では必ず渡す。継続案件で省くと、その案件の人数と同じとみなす",
  ),
  correctionFactor: CorrectionFactor,
  risks: z
    .array(
      z.strictObject({
        name: Name,
        probability: z.number().min(0).max(1).describe("起きる確率。0〜1"),
        days: z
          .strictObject({ min: Days, mostLikely: Days, max: Days })
          .describe("起きたときに延びる日数（土日を含む）"),
      }),
    )
    .max(100)
    .default([])
    .describe(
      "個別のリスク。実績に含まれていない遅れや、「受け入れ試験に 2 週間」のように日数の決まっている作業（起きる確率は 1）を入れる。いつものレビュー待ちなど、実績に含まれているものと、対象か補正の倍率に入れたものは入れない",
    ),
});
export type EstimateInput = z.infer<typeof EstimateInput>;

const hasRepeated = (repositories: string[]) =>
  new Set(repositories.map((name) => name.toLowerCase())).size <
  repositories.length;

/** 引数の不足と矛盾。分かったものをまとめて返す */
export function findProblems(
  input: EstimateInput,
  orgName: string,
  today: string,
): string[] {
  const { projects, sizeClasses, ongoingProject, targets, risks } = input;
  const problems: string[] = [];
  const names = projects.map(({ name }) => name);
  if (new Set(names).size < names.length) {
    problems.push("projects に、同じ名前の案件がある");
  }
  if (new Set(sizeClasses).size < sizeClasses.length) {
    problems.push("sizeClasses に、同じ区分がある");
  }
  for (const { name, repositories, startRateSource } of projects) {
    const counted = startRateSource?.repositories ?? [];
    if ([repositories, counted].some(hasRepeated)) {
      problems.push(`${name} に、同じリポジトリが 2 回以上書かれている`);
    }
    const unlisted = counted.filter(
      (repository) => !repositories.some((r) => isSameName(r, repository)),
    );
    if (unlisted.length > 0) {
      problems.push(
        `${name} の startRateSource の repositories に、案件の repositories に無いものがある: ${unlisted.join(", ")}`,
      );
    }
  }
  const unknown = [...targets, ...projects.flatMap((p) => p.workUnits)]
    .map(({ sizeClass }) => sizeClass)
    .filter((sizeClass) => !sizeClasses.includes(sizeClass));
  if (unknown.length > 0) {
    problems.push(
      `sizeClasses に無い大きさの区分がある: ${[...new Set(unknown)].join(", ")}`,
    );
  }
  const outside = findOutside(
    orgName,
    projects.flatMap(({ repositories, startRateSource }) => [
      ...repositories,
      ...(startRateSource?.exclude.pullRequests ?? []).map((r) => r.repository),
    ]),
  );
  if (outside.length > 0) {
    problems.push(
      `${orgName} の外のリポジトリは読めない: ${outside.join(", ")}`,
    );
  }
  for (const { name, startRateSource } of projects) {
    if (!startRateSource) continue;
    const { startedOn, endedOn = today } = startRateSource;
    if (startedOn > endedOn || endedOn > today) {
      problems.push(
        `${name} の日付が、始まりの日・最後に終わった日・今日（${today}）の順になっていない`,
      );
    }
  }
  if (ongoingProject === null) {
    if (input.teamSize === undefined) {
      problems.push(
        "新規案件なのに、今回の人数（teamSize）が無い。分からなければ、ユーザーに尋ねる",
      );
    }
  } else {
    const ongoing = projects.find(({ name }) => name === ongoingProject);
    if (!ongoing) {
      problems.push(`projects に、継続案件の ${ongoingProject} が無い`);
    } else if (!ongoing.startRateSource) {
      problems.push(`継続案件の ${ongoingProject} に、startRateSource が無い`);
    }
  }
  if (input.correctionFactor) {
    const { min, median, max } = input.correctionFactor;
    if (min > median || median > max) {
      problems.push("補正の倍率が、min・median・max の小さい順になっていない");
    } else if (min < CORRECTION_RANGE.min || max > CORRECTION_RANGE.max) {
      problems.push(
        `補正の倍率が、${CORRECTION_RANGE.min}〜${CORRECTION_RANGE.max} 倍の範囲から外れている。対象に漏れが無いか、実績の選び方が合っているかを見直す`,
      );
    }
  }
  for (const { name, days } of risks) {
    if (days.min > days.mostLikely || days.mostLikely > days.max) {
      problems.push(
        `リスク「${name}」の日数が、min・mostLikely・max の小さい順になっていない`,
      );
    }
  }
  return problems;
}
