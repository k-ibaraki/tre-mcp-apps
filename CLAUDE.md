# CLAUDE.md

## プロジェクト概要

claude.ai のカスタムコネクタとして動く MCP Apps。GitHub の実績と、ユーザーが渡す追加情報から、タスクや案件にかかる日数と工数を確率分布で見積もる。
MCP サーバーは LLM を持たず、他のサービスともつながない。データの収集や読み解きなどの判断は claude.ai のエージェントに任せ、その動きはサーバーが配るスキル（Skills over MCP）で制御する。

設計は `docs/DESIGN.md` が正。作業は `docs/plan.md` の順に進める。

## 必ず守ること（作業記録）

- 設計を変えたら `docs/DESIGN.md` の本文を直し、判断の経緯を末尾の設計決定録に番号付きで追記・更新する（項目は消さず、変更の経緯は理由に残す）
- 作業のたびに `docs/implementation-log/` の、その日の日付のファイル（例: `2026-12-19.md`）に記録する。無ければ作る（やったこと・判断・つまずき。決定1）
- `docs/plan.md` のチェックは、終えた作業ごとに更新する。項目は 1 行で「何ができたら済みか」だけを書き、そのステップに入って必要になったときだけ足す（決定20）
- 未決論点（U 番号）に触れる実装は、先に確かめて結果を DESIGN.md に反映してから進める
- 着工後に、DESIGN.md で決めていない設定や書き方の選択が出てきたら、自分で決めずに手を止めてユーザーに確認する
- 決定番号（決定N）と未決論点の番号（U N）は、DESIGN.md・implementation-log・plan.md・CLAUDE.md とコードのコメントにだけ書く。
  README・スキル・ツールの説明文のように、そのファイルだけを読む人やエージェントに向けた文には書かず、理由が要るなら本文に書く

## 公開リポジトリとしての注意

- このリポジトリは PUBLIC。AWS アカウント ID・メールアドレス・個人名・エンドポイント URL・Cognito のプール ID など、
  環境や個人を特定できる値をコミットしない（決定17）

## 言語

- ドキュメント・コードコメント・コミットメッセージは日本語

## 開発の進め方

- TDD（レッド→グリーン）で進める
- 作業ごとにブランチを切り、PR でマージする（決定16）

## 規約

- Node 24 / pnpm 10（`mise.toml`）
- TypeScript。サーバーは Hono。Biome（lint / format）+ Vitest（決定15）
- MCP は SDK v2 系（`@modelcontextprotocol/server`）+ `@modelcontextprotocol/ext-apps` 2.x

## コマンド

### はじめに

- `mise install` / `pnpm install`（ルート）

### ルート

- `pnpm test` / `pnpm typecheck` / `pnpm lint` — コミット前に必ず全て通すこと

### server/

- `pnpm dev` — 手元で起動する（`127.0.0.1:3000`）。`PATH_TOKEN` を省くと起動ごとに作って表示する。`PORT` でポートを変えられる
