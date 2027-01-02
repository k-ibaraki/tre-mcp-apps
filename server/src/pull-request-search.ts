import type { AuthInfo } from "@modelcontextprotocol/server";
import * as z from "zod";
import { OrgName } from "./github-verifier.js";
import { DAY_MS, jstStart, toJstDate } from "./jst-date.js";
import type { Dates, RepositoryResult } from "./pull-request-types.js";
import {
  findOutside,
  PullRequestNumbers,
  Repository,
} from "./repository-input.js";

/** 期間の指定が無いときに探す日数 */
const DEFAULT_DAYS = 90;
/** 読む件数の上限を等分しても、1 回は読める数にする */
const MAX_REPOSITORIES = 20;
/** 番号で 1 回に読める件数 */
const MAX_NUMBERS = 300;

const Name = z.string().min(1);

/** PR を探す条件と、番号で読む指定 */
export const SearchInput = z.strictObject({
  org: OrgName,
  repositories: z
    .array(Repository)
    .min(1)
    .max(MAX_REPOSITORIES)
    .optional()
    .describe("探すリポジトリ（org 名/リポジトリ名）。条件で探すときに渡す"),
  pullRequests: z
    .array(PullRequestNumbers)
    .min(1)
    .max(MAX_REPOSITORIES)
    .optional()
    .describe(
      "読む PR の番号。番号で読むときに、repositories の代わりに渡す。ほかの条件（state・from・to・exclude・summaryOnly）は一緒に渡せない",
    ),
  state: z
    .enum(["merged", "open"])
    .optional()
    .describe("merged はマージ済み（既定）、open は作業中の PR を探す"),
  from: z.iso
    .date()
    .optional()
    .describe(
      `この日以降（日本時間）にマージされたものを探す。省くと、to までの ${DEFAULT_DAYS} 日間`,
    ),
  to: z.iso
    .date()
    .optional()
    .describe("この日まで（日本時間。この日を含む）。省くと今日"),
  exclude: z
    .strictObject({
      bots: z
        .array(Name)
        .default([])
        .describe("作成した bot の名前。結果の bot の値をそのまま書く"),
      labels: z.array(Name).default([]),
      pullRequests: z.array(PullRequestNumbers).default([]),
    })
    .optional()
    .describe("除外条件。どれか 1 つに当てはまる PR を除く"),
  summaryOnly: z
    .boolean()
    .optional()
    .describe(
      "true なら、PR の一覧の代わりに、件数と、作成した bot とラベルごとの件数だけを返す",
    ),
  includeChangeSize: z
    .boolean()
    .default(true)
    .describe(
      "変更の規模（ファイル数と行数）を返すか。要らなければ false にすると速い",
    ),
  includeBody: z
    .boolean()
    .default(false)
    .describe("本文の先頭も返すか。番号で読むときだけ使える"),
  after: z
    .string()
    .regex(/^[\w-]+\/[\w.-]+#\d+$/)
    .optional()
    .describe("続きを読むときに、前の結果の next を、同じ条件と一緒に渡す"),
});
export type SearchInput = z.infer<typeof SearchInput>;

/** from から to まで。どちらの日も含む */
export function readPeriod({ from, to }: SearchInput, now: number) {
  const last = to ?? toJstDate(now);
  const until = jstStart(last) + DAY_MS;
  const first = from ?? toJstDate(until - DEFAULT_DAYS * DAY_MS);
  return {
    first,
    last,
    from: new Date(jstStart(first)),
    until: new Date(until),
  };
}

/** 上限まで読んでも足りないときに、読める件数を増やす方法。100 件ずつ読むので、半分以下にすれば必ず増える */
export const describeFewer = (count: number) =>
  `completeFrom のあるリポジトリだけを、1 回に渡す数を今回（${count} 個）の半分以下にして読み直すと、1 つあたりに読める件数が増える。`;

/** GitHub を読むのに使うトークン */
export function readToken(auth: AuthInfo | undefined): string {
  if (!auth?.scopes.includes("repo")) {
    throw new Error(
      "GitHub のリポジトリを読む権限（repo）がありません。このコネクタの接続を解除して、つなぎ直すよう、ユーザーに頼んでください。",
    );
  }
  return auth.token;
}

/** 引数の不足と矛盾を、分かったものをまとめてエラーにする */
export function assertInput(
  input: SearchInput,
  orgName: string,
  now: number,
): void {
  const problems = findProblems(input, orgName, now);
  if (problems.length > 0) {
    throw new Error(`引数を直してください:\n- ${problems.join("\n- ")}`);
  }
}

function findProblems(
  input: SearchInput,
  orgName: string,
  now: number,
): string[] {
  const problems: string[] = [];
  const { repositories, pullRequests, exclude } = input;
  if (!repositories === !pullRequests) {
    problems.push("repositories か pullRequests の、どちらか 1 つだけを渡す");
  }
  const targets =
    repositories ?? pullRequests?.map(({ repository }) => repository) ?? [];
  const names = targets.map((name) => name.toLowerCase());
  const excluded = exclude?.pullRequests.map((r) => r.repository) ?? [];
  const outside = findOutside(orgName, [...targets, ...excluded]);
  if (outside.length > 0) {
    problems.push(
      `${orgName} の外のリポジトリは読めない: ${outside.join(", ")}`,
    );
  }
  if (new Set(names).size < names.length) {
    problems.push("同じリポジトリは 1 回だけ書く");
  }
  if (pullRequests) {
    const unused = (
      ["state", "from", "to", "exclude", "summaryOnly"] as const
    ).filter((key) => input[key] !== undefined);
    if (unused.length > 0) {
      problems.push(`番号で読むときは渡せない: ${unused.join(", ")}`);
    }
    if (pullRequests.flatMap((r) => r.numbers).length > MAX_NUMBERS) {
      problems.push(`1 回に読める番号は、合わせて ${MAX_NUMBERS} 件まで`);
    }
  } else {
    const unknown = excluded.filter((r) => !names.includes(r.toLowerCase()));
    if (unknown.length > 0) {
      problems.push(
        `exclude に、repositories に無いリポジトリがある: ${unknown.join(", ")}`,
      );
    }
    if (input.includeBody) {
      problems.push("includeBody は、番号で読むときだけ使える");
    }
  }
  if (input.state === "open" && (input.from ?? input.to) !== undefined) {
    problems.push("作業中の PR は、期間（from・to）で絞れない");
  }
  if (input.summaryOnly && input.after !== undefined) {
    problems.push("summaryOnly のときは、続き（after）は無い");
  }
  const period = readPeriod(input, now);
  if (period.from >= period.until) {
    problems.push(
      `from（${period.first}）が to（${period.last}）より後になっている`,
    );
  }
  return problems;
}

/** 案件の時期は、時刻を落として日付だけを返す。PR ごとの日数は返さない（決定22） */
export function toOutput({
  firstStartedAt,
  lastMergedAt,
  completeFrom,
  ...rest
}: RepositoryResult) {
  const toDate = (at: string) =>
    at === "none" || at === "unknown" ? at : toJstDate(at);
  const toDates = ({ bots, ...views }: Dates) => ({
    ...mapValues(views, toDate),
    bots: mapValues(bots, toDate),
  });
  return {
    ...rest,
    ...(completeFrom !== undefined && {
      // その日は途中までしか読んでいないので、そろっている最初の日は次の日になる
      completeFrom: toJstDate(Date.parse(completeFrom) + DAY_MS),
    }),
    ...(firstStartedAt && { firstStartedOn: toDates(firstStartedAt) }),
    ...(lastMergedAt && { lastMergedOn: toDates(lastMergedAt) }),
  };
}

function mapValues(values: object, change: (value: string) => string) {
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [key, change(value)]),
  );
}
