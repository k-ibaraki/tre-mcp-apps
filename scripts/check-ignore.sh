#!/bin/sh
# カバレッジの除外に理由が書かれているかを確かめる（決定27）。
# 認める形は「v8 ignore next -- 理由」（next のほかに if・else・start・file）と、範囲を閉じる「v8 ignore stop」だけ
pattern='(v8|c8|istanbul)[[:space:]]+ignore|node:coverage'

lines=$(git grep --no-color --untracked -nE "$pattern" -- '*.ts' '*.tsx' '*.mts' '*.cts' '*.js' '*.mjs')
# 1 は該当なし。2 以上は git の失敗なので、成功と取り違えない
[ $? -le 1 ] || exit 1

# 認める形を消し、残った除外を探す。1 行に 2 つあっても見逃さないため
found=$(
  printf '%s\n' "$lines" |
    sed -E 's/v8 ignore ((next|if|else|start|file)( [0-9]+)? -- [^ *]|stop \*\/)//g' |
    grep -E "$pattern"
)
if [ -n "$found" ]; then
  echo "カバレッジの除外に理由がありません。「/* v8 ignore next -- 理由 */」の形で書いてください。" >&2
  echo "$found" >&2
  exit 1
fi
