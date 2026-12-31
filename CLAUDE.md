# CLAUDE.md

## プロジェクト概要

claude.ai のカスタムコネクタとして動く MCP Apps。GitHub の実績と、ユーザーが渡す資料から、タスクや案件にかかる日数と工数を確率分布で見積もる。
MCP サーバーは LLM を持たず、他のサービスともつながない（例外は GitHub だけで、ログインした人を確かめるときと、実績を読むときに問い合わせる）。データの収集や読み解きなどの判断は claude.ai のエージェントに任せ、その動きはサーバーが配るスキル（Skills over MCP）で制御する。

設計は `docs/DESIGN.md` と `docs/calculation.md`（計算のしかた）が正。判断の経緯は `docs/decisions.md`（設計決定録）に残す。以下では、この 3 つを設計書と呼ぶ。作業は `docs/plan.md` の順に進める。

## 必ず守ること（作業記録）

- 設計を変えたら `docs/DESIGN.md` か `docs/calculation.md` を直し、判断の経緯を `docs/decisions.md` に番号付きで追記・更新する（項目は消さず、変更の経緯は理由に残す）
- 作業のたびに `docs/implementation-log/` の、その日の日付のファイル（例: `2026-12-19.md`）に記録する。無ければ作る（やったこと・判断・つまずき。決定1）
- `docs/plan.md` のチェックは、終えた作業ごとに更新する。項目は 1 行で「何ができたら済みか」だけを書き、そのステップに入って必要になったときだけ足す（決定20）
- 未決論点（U 番号）に触れる実装は、先に確かめて結果を DESIGN.md に反映してから進める
- 着工後に、設計書で決めていない設定や書き方の選択が出てきたら、自分で決めずに手を止めてユーザーに確認する
- 決定番号（決定N）と未決論点の番号（U N）は、設計書・implementation-log・plan.md・CLAUDE.md とコードのコメントにだけ書く。
  README・スキル・ツールの説明文のように、そのファイルだけを読む人やエージェントに向けた文には書かず、理由が要るなら本文に書く
- ユーザーとの会話・設計書・コード・スキル・画面では、`docs/ubiquitous-language.md`（ユビキタス言語）の言葉を使う。新しい言葉を使うときは、先にそこに足す（決定38）

## 公開リポジトリとしての注意

- このリポジトリは PUBLIC。AWS アカウント ID・メールアドレス・個人名・エンドポイント URL・Cognito のプール ID など、
  環境や個人を特定できる値をコミットしない（決定17）

## 言語

- ドキュメント・コードコメント・コミットメッセージは日本語

## 開発の進め方

- TDD（レッド→グリーン）で進める
- テストの決まり（決定27）
  - カバレッジは 100% を必須にする。除外するときは、`/* v8 ignore next -- 理由 */` のように、その場所に理由を書く
  - 除外する前に、型を実態に合わせる、関数に切り出す、テストを書く、の順で、除外せずに済まないかを確かめる
  - カバレッジを埋めるだけのテストを書かない。実装をわざと壊し、テストが落ちることを確かめる
  - 不具合は、失敗するテストで再現してから直す。同じ種類の穴がほかに無いかを調べ、まとめて直す
  - 想定外の値を黙って読み飛ばさない。必要なら、設計書に書いてから入れる
- 作業ごとにブランチを切り、PR でマージする（決定16）

## 規約

- Node 24 / pnpm 10（`mise.toml`）
- TypeScript。サーバーは Hono。Biome（lint / format）+ Vitest（決定15）
- MCP は SDK v2 系（`@modelcontextprotocol/server`）+ `@modelcontextprotocol/ext-apps` 2.x

## コマンド

### はじめに

- `mise install` / `pnpm install`（ルート）。`pnpm install` で、push 前の確認のフックも有効になる
- Docker を起動しておく。テストと `pnpm dev` が、DynamoDB local のコンテナを自動で動かす（`server/compose.yaml`）。使い終わっても動いたままなので、止めるときは `server/` で `docker compose down`

### ルート

- `pnpm check` — 型検査・lint・テスト（カバレッジ 100%）をまとめて確かめる。確認の書き忘れたパッケージが無いかも見る。コミット前に必ず通すこと
  - `git push` の前にも、フックが同じ確認を走らせる。失敗したら `--no-verify` で飛ばさず、直してから push する
  - 確認を足すときは、ルートの `package.json` の `check` に足す。GitHub Actions も同じコマンドを使う
- `pnpm test` / `pnpm typecheck` / `pnpm lint` — 1 つずつ走らせる

### server/

- `cp .env.example .env` — 最初に 1 回。ログインに使う GitHub の OAuth App の値と、使わせる org を書く（`.env` は Git に入らない）
- `pnpm dev` — AWS と同じものにまとめてから、手元で起動する（`127.0.0.1:3000/mcp`）。`src` か `skills` を変えるとやり直す。`PORT` でポートを変えられる。保存したものは、コンテナを止めるまで残る
- `pnpm exec vitest` — 書きながらテストを走らせる（カバレッジは測らない）

### infra/

- `cp parameter.sample.json parameter.json` — 最初に 1 回。デプロイ先のアカウントなどを書く（`parameter.json` は Git に入らない）
- `pnpm cdk bootstrap` — そのアカウントの東京リージョンで、CDK を初めて使うときに 1 回
- `scripts/put-github-secret.sh` — `server/.env` のシークレットを、AWS の Secrets Manager に入れる。最初のデプロイの前と、シークレットを変えたとき
- `pnpm cdk diff` / `pnpm cdk deploy` — サーバーをまとめてから、差分の確認とデプロイをする。デプロイの前に差分をユーザーに見せ、了承を得る
  - デプロイの後に、出力された `McpUrl` にトークン無しで POST し、401 が返ることを確かめる。起動に失敗しても、デプロイは成功と表示される
