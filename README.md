# tre-mcp-apps

GitHub の実績から、作業や案件にかかる日数と工数を見積もる MCP Apps です。claude.ai のカスタムコネクタとして使います。

**開発中です。** 進み具合は [作業計画](docs/plan.md) にあります。

いまできること:

- GitHub でログインし、ホームの画面を開く。
- GitHub の PR を探して実績として集め、確かめてから保存する。工数表などの資料から集めた実績も、確かめてから保存する。保存した実績を読む・削除する。
- 見積もる対象の GitHub の Issue を読む。
- 保存した実績から、日数を見積もる。見積りが当たるかは、これから確かめます。
- 実績の集め方と見積もり方を、スキルで Claude に教える。

まだできないこと:

- 資料から集めた実績を使った見積り
- 工数の見積り
- 見積りの保存

## 目指しているもの

AI を使った開発では、作業の速さが変わり続けていて、人の感覚では見積もりにくくなっています。そこで、過去の実績から確率分布を作り、「中央値は何日、85% の確率で何日以内、95% の確率で何日以内」のように見積もります。このやり方を Track-Record Estimation（TRE）と呼んでいます。

次の 2 つの場面で使えるようにします。

- **継続案件:** 次に着手する Issue 群が、いつ終わるかを見積もる。
- **新規案件:** まだ Issue になっていない機能の一覧を、同じ org のほかの案件の実績から見積もる。

## しくみ

完成したときの形です。

- **Claude:** どの実績を集めるかを決め、作業の大きさを判断し、結果を説明します。
- **MCP サーバー（このリポジトリ）:** GitHub の実績の読み取り、実績の保存、確率分布の計算、画面の表示を受け持ちます。進め方を書いたスキルも、Claude に配ります。LLM は持ちません。
- **ログイン:** GitHub のアカウントを使います。求める権限は、org の所属を読む `read:org` と、非公開のリポジトリの PR と Issue を読むための `repo` です。`repo` には書き込みも含まれますが、サーバーが GitHub に書き込むことはありません。
- **データ:** GitHub の org ごとに分け、ほかの org からは見えないようにします。

## 手元で動かす

[mise](https://mise.jdx.dev/) と Docker を使います。Node.js と pnpm は、mise が決まった版を入れます。Docker は、実績の保存先（DynamoDB local）を手元で動かすのに使うので、起動しておいてください。

1. 依存パッケージを入れます。

   ```sh
   mise install
   pnpm install
   ```

2. GitHub の [OAuth App](https://docs.github.com/ja/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app) を 1 つ作ります。Authorization callback URL は `https://claude.ai/api/mcp/auth_callback` にします。

3. 設定ファイルを作り、OAuth App のクライアント ID とシークレット、使わせる org の名前を書きます。

   ```sh
   cp server/.env.example server/.env
   ```

4. サーバーを起動します。`http://127.0.0.1:3000/mcp` で待ち受けます。

   ```sh
   cd server
   pnpm dev
   ```

claude.ai からつなぐには、インターネットから HTTPS で届く URL が要ります。手元で試すときは、[cloudflared](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/) などのトンネルを使います。コネクタには、末尾に `/mcp` を付けた URL と、同じクライアント ID・シークレットを登録します。

## 開発

コミットの前に、ルートで次を実行します。型検査・lint・テストをまとめて確かめ、カバレッジが 100% でなければ失敗します。

```sh
pnpm check
```

同じ確認は、`git push` の前と GitHub Actions でも走ります。

## ドキュメント

- [設計書](docs/DESIGN.md): いまの設計。[計算のしかた](docs/calculation.md)と、[そう決めた理由](docs/decisions.md)は別のファイルに分けている
- [ユビキタス言語](docs/ubiquitous-language.md): 会話・設計書・コード・画面で共通して使う言葉
- [作業計画](docs/plan.md): 済んだことと、これからすること
- [実装記録](docs/implementation-log/): 日ごとの作業と、つまずいたこと
- [CLAUDE.md](CLAUDE.md): 開発の決まり

## ライセンス

[FSL-1.1-ALv2](LICENSE)（Functional Source License）です。ソースは公開していますが、オープンソースではありません。次は要点で、正式な条件は LICENSE の文面によります。

- 社内での利用や、コードの改変・再配布は、会社でも自由にできます。
- このアプリの代わりになるものや、ほぼ同じ機能のものを、商用の製品やサービスとして他人に提供することはできません。
- それぞれの版は、公開から 2 年たつと、Apache License 2.0 でも使えるようになります。

外部からの変更（プルリクエスト）は受け付けていません。
