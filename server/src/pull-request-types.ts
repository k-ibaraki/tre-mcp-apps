import type { Login } from "./github-verifier.js";
import type { GitHubRecord } from "./records.js";

export type Org = Login["orgs"][number];

/** 作業中の PR は、着手日時を見積りに渡すので返す。マージ済みのものの日時は返さない（決定22） */
export interface PullRequest {
  number: number;
  title: string;
  branch: string;
  /** マージ先のブランチ */
  baseBranch: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  /** PR が閉じる Issue。org/repo#番号 */
  closingIssues: string[];
  /** タイトルと本文で触れただけの、Issue か PR の番号 */
  mentionedNumbers: string[];
  labels: string[];
  bot?: string;
  changedFiles?: number;
  changedLines?: number;
  startedAt?: string;
  body?: string;
}

/** 統合ブランチの PR と、その中に見つかった PR の番号。見るのは最後のコミットだけなので、中の PR のすべてではない（決定40） */
export interface IntegrationPullRequest {
  number: number;
  contains: number[];
}

/** 日時。none は当てはまる PR が無い、unknown は上限まで読んでも決まらなかった */
export type DateOrUnknown = string | "none" | "unknown";

/** 案件の時期。どの PR を数えるかはエージェントが決めるので、作者の種別ごとに分けて出す */
export interface Dates {
  all: DateOrUnknown;
  /** bot 以外が作ったもの */
  people: DateOrUnknown;
  /** bot の名前ごと。読んだ範囲で決まったものだけを入れる */
  bots: Record<string, string>;
  withoutExcluded?: DateOrUnknown;
}

export interface RepositoryResult {
  repository: string;
  count: number;
  /** 除外条件で除いた件数 */
  excluded?: number;
  /** 上限まで読んでも終わらなかったとき。この日時より前の PR は入っていない */
  completeFrom?: string;
  /** 数えた PR のうち、統合ブランチの PR（決定40） */
  integrationPullRequests?: IntegrationPullRequest[];
  /** 最も早い着手日時 */
  firstStartedAt?: Dates;
  lastMergedAt?: Dates;
  /** 番号で頼まれたのに、無かったもの */
  notFound?: number[];
  /** 集計だけを頼まれたとき。作成した bot とラベルごとの件数 */
  bots?: Record<string, number>;
  labels?: Record<string, number>;
  pullRequests?: PullRequest[];
}

export interface Exclusion {
  bots: string[];
  labels: string[];
  pullRequests: { repository: string; numbers: number[] }[];
}

export interface Page {
  /** 前の結果の続き（org/repo#番号）。この PR の次から返す */
  after?: string | undefined;
  changeSize: boolean;
}
export interface Conditions extends Page {
  repositories: string[];
  /** 省くと、作業中の PR を探す。from 以降、until より前 */
  merged?: { from: Date; until: Date } | undefined;
  exclude?: Exclusion | undefined;
  summaryOnly: boolean;
}
export interface Numbers extends Page {
  pullRequests: { repository: string; numbers: number[] }[];
  body: boolean;
}

export interface Collection {
  repositories: string[];
  merged: { from: Date; until: Date };
  exclude?: Exclusion | undefined;
  /** 保存済みで、集めなくてよいもの */
  isSaved: (repositoryId: number, number: number) => boolean;
  /** 合わせて集める件数。リポジトリの数で等分する */
  limit: number;
}
export interface CollectedRepository extends RepositoryResult {
  alreadySaved: number;
  /** 件数の上限を超えたので、集めなかった件数。古いものから外す */
  notCollected: number;
  /** 集めなかったものがあるとき、集めた中で最も古いマージ日時 */
  collectedFrom?: string;
}
export interface Collected {
  repositories: CollectedRepository[];
  /** 案件名のほかは、保存する形にそろえたもの */
  records: (Omit<GitHubRecord, "project"> & {
    repository: string;
    /** 統合ブランチの PR のとき、中に見つかった PR の番号 */
    containedPullRequests?: number[] | undefined;
  })[];
}

/** 元にする案件の、数える範囲。日付は日本時間 */
export interface ReferenceProjectSource {
  name: string;
  repositories: string[];
  /** 始まりの日 */
  startedOn: string;
  /** 終わった案件なら、最後に終わった日。省くと、見積もる日の前日まで数える */
  endedOn?: string | undefined;
  exclude: Exclusion;
  weekCount: 8 | 26;
}
export interface ProjectCounts {
  name: string;
  /** 7 日ずつ区切った週。新しい順。最後の週だけは、7 日に満たないことがある。件数の情報が無ければ空 */
  weeks: { days: number; pullRequestCount: number }[];
  /** 同時に関わっていた人の数。数えられなければ省く */
  people?: number;
  /** 8 週では件数が少ないので、26 週分の除外条件を選び直してもらう */
  needsMoreWeeks: boolean;
  /** 読む件数の上限で、頼まれた週の途中までしか数えられなかった */
  isCut: boolean;
  /** 数えたリポジトリ。names は、渡された名前と今の名前 */
  repositories: { repositoryId: number; names: string[] }[];
  /** 読めないので、数えなかったリポジトリ。渡された名前 */
  unreadableRepositories: string[];
}

export interface Found {
  total: number;
  /** 続きがあるときの、次の after */
  next?: string;
  repositories: RepositoryResult[];
}
