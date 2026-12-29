#!/bin/sh
# server/.env の GITHUB_CLIENT_SECRET を、AWS の Secrets Manager に入れる。もうあれば、新しい値に置き換える。
# 値は、画面にもコマンドの引数にも出さない。自分だけが読める一時ファイルで渡し、終わったら消す
set -eu
cd "$(dirname "$0")/.."

name=tre-mcp-apps/github-client-secret
export AWS_REGION=ap-northeast-1

expected=$(node -p 'require("./parameter.json").account')
actual=$(aws sts get-caller-identity --query Account --output text)
if [ "$actual" != "$expected" ]; then
  echo "ログイン中の AWS アカウントが、parameter.json の account と違います。" >&2
  exit 1
fi

file=$(mktemp)
trap 'rm -f "$file"' EXIT
node --env-file=../server/.env -e '
  const value = process.env.GITHUB_CLIENT_SECRET;
  if (!value) throw new Error("server/.env に GITHUB_CLIENT_SECRET がありません");
  require("node:fs").writeFileSync(process.argv[1], value);
' "$file"

found=$(aws secretsmanager list-secrets --filters "Key=name,Values=$name" --query 'length(SecretList)' --output text)
if [ "$found" = 0 ]; then
  aws secretsmanager create-secret --name "$name" --secret-string "file://$file" >/dev/null
else
  aws secretsmanager put-secret-value --secret-id "$name" --secret-string "file://$file" >/dev/null
fi
echo "シークレット $name を入れました。動いているサーバーに反映するには、デプロイし直してください。"
