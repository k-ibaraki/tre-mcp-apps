import type { GitHubRecord, RecordStore } from "../src/records.js";
import { createToolApp } from "./tool-app.js";

/** 保存済みの実績と下書きだけを扱うツールを呼ぶ。GitHub を読む権限は無くてよい */
export const createRecordApp = (records: RecordStore, logs: string[] = []) =>
  createToolApp({ records, logs, scopes: ["read:org"] });

export const pullRequest = (
  number: number,
  rest: Partial<GitHubRecord> = {},
): GitHubRecord => ({
  source: "github",
  project: "org-a/app",
  title: `PR ${number}`,
  repositoryId: 7,
  number,
  url: `https://github.com/org-a/app/pull/${number}`,
  startedAt: "2026-12-01T00:00:00Z",
  endedAt: "2026-12-02T00:00:00Z",
  labels: ["bug", "顧客 X"],
  ...rest,
});
