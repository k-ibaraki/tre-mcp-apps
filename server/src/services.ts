import type { IssueReader } from "./issues.js";
import type { PullRequestReader } from "./pull-requests.js";
import type { RecordStore } from "./records.js";

/** ツールが使うもの */
export interface Services {
  records: RecordStore;
  issues: IssueReader;
  pullRequests: PullRequestReader;
  /** 失敗した理由の出力先 */
  log: (line: string) => void;
}
