import { DAY_MS } from "./jst-date.js";
import { botOf, type Details, type Light } from "./pull-request-queries.js";
import type { Dates } from "./pull-request-types.js";

/** 最初のコミットがこれより古ければ、使い回したコミットとみなす */
export const OLD_COMMIT_MS = 30 * DAY_MS;

type Started = Pick<Details, "createdAt" | "commits">;
/** 着手日時に使える、最初のコミットの日時。無いか、古すぎるか、PR の作成より後なら使わない（決定35） */
export function firstCommitAt(pr: Started): string | undefined {
  const commit = pr.commits.nodes[0]?.commit.authoredDate;
  if (commit === undefined) return undefined;
  const before = Date.parse(pr.createdAt) - Date.parse(commit);
  return before < 0 || before > OLD_COMMIT_MS ? undefined : commit;
}
/** 着手日時。最初のコミットの日時を使えなければ、作成日時で代用する */
export const startedAt = (pr: Started) => firstCommitAt(pr) ?? pr.createdAt;

/** 集計の分け方。すべての PR・bot 以外が作った PR・除外条件に当たらない PR */
export type ViewName = "all" | "people" | "withoutExcluded";

/** 集計の分け方（ViewName）ごとと、bot ごとに、最も早い日時か、最も遅い日時を集める */
export class DateFinder {
  readonly #views = new Map<string, string>();
  readonly #bots = new Map<string, string>();
  #isAllRead = false;
  #limit = Number.NaN;

  constructor(
    private readonly required: ViewName[],
    private readonly isExcluded: (pr: Light) => boolean,
    private readonly isBetter: (a: number, b: number) => boolean,
  ) {}

  #put(map: Map<string, string>, key: string, at: string) {
    const best = map.get(key);
    if (best === undefined || this.isBetter(Date.parse(at), Date.parse(best))) {
      map.set(key, at);
    }
  }

  add(pr: Light, at: string): void {
    const bot = botOf(pr);
    this.#put(this.#views, "all", at);
    if (bot === undefined) this.#put(this.#views, "people", at);
    else this.#put(this.#bots, bot, at);
    if (!this.isExcluded(pr)) this.#put(this.#views, "withoutExcluded", at);
  }

  /** 1 回分を足し終えたら呼ぶ。残りの PR の日時は、limit より良くならない */
  finishPage(isAllRead: boolean, limit: number): void {
    this.#isAllRead = isAllRead;
    this.#limit = limit;
  }

  /** この日時が、まだ読んでいない PR を含めても変わらないか */
  #isSettled(at: string): boolean {
    return this.#isAllRead || !this.isBetter(this.#limit, Date.parse(at));
  }

  /** 残りを読まなくても、必要な分け方（required）の日時がすべて決まるか */
  isDone(): boolean {
    return this.required.every((view) => {
      const at = this.#views.get(view);
      return at !== undefined && this.#isSettled(at);
    });
  }

  result(): Dates {
    const view = (name: ViewName) => {
      const at = this.#views.get(name);
      if (at !== undefined && this.#isSettled(at)) return at;
      return this.#isAllRead ? "none" : "unknown";
    };
    return {
      all: view("all"),
      people: view("people"),
      bots: Object.fromEntries(
        [...this.#bots].filter(([, at]) => this.#isSettled(at)),
      ),
      ...(this.required.includes("withoutExcluded") && {
        withoutExcluded: view("withoutExcluded"),
      }),
    };
  }
}
