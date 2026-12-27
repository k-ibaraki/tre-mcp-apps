#!/bin/sh
# カバレッジの除外に理由が書かれているかを確かめる（決定27）。
# 認める形は「v8 ignore next -- 理由」（next のほかに if・else・start・file）と、範囲を閉じる「v8 ignore stop」だけ
found=$(
  git grep --untracked -nE '(v8|c8|istanbul)[[:space:]]+ignore|node:coverage' -- '*.ts' '*.tsx' '*.js' '*.mjs' |
    grep -vE 'v8 ignore ((next|if|else|start|file)( [0-9]+)? -- [^ *]|stop \*/)'
)
if [ -n "$found" ]; then
  echo "カバレッジの除外に理由がありません。「/* v8 ignore next -- 理由 */」の形で書いてください。" >&2
  echo "$found" >&2
  exit 1
fi
