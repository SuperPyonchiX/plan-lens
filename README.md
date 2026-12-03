# はじめに

plan-lens は、Claude Code と Codex CLI の Plan Mode で作った計画をブラウザで読むローカルビューア。計画の階層や手順を図で追い、修正前の版と行単位で比較できる。

# 全体像

```mermaid
flowchart LR
    Logs["Claude Code・Codex CLI のログ"] --> Store["計画を抽出"]
    Store --> Archive["計画の控え"]
    Archive --> Store
    Store --> Browser["127.0.0.1 のブラウザ画面"]
```

サーバーは起動時にログと控えを読み、本文ごとに版番号を割り当てる。控えは `~/.plan-lens/archive/<agent>/<sessionId>.json` に保存し、元のログが削除された後も表示する。

| エージェント | 読み取り先 | 抽出する内容 |
| --- | --- | --- |
| Claude Code | `~/.claude/projects/<エンコード済みcwd>/<sessionId>.jsonl`（`subagents` 配下を除く） | 計画ファイルを書いたときの本文と、`ExitPlanMode` で提出した本文 |
| Codex CLI | `~/.codex/sessions/**/rollout-*.jsonl`、`~/.codex/archived_sessions/**/*.jsonl` | Plan item の本文。同じターンに Plan item がなければ、アシスタントの `<proposed_plan>` ブロック |

サーバーの待受と CLI の起動確認は `127.0.0.1` のみ。ブラウザは [vendor/](vendor/) に同梱したライブラリをサーバーから読み込む。ブラウザのコンテンツセキュリティポリシーで接続先を同一オリジンに制限し、Markdown と Mermaid はサニタイズしてから描画する。アダプタはエージェントのログを読み取り専用で開く。実装は [lib/server.js](lib/server.js) と [web/app.js](web/app.js) を参照。

# 導入

Node.js 18 以上と、計画を読みたいエージェントが必要。以下はリポジトリのルートで実行する。

1. `node --version` で Node.js の版を確認する。npm パッケージの導入は不要。
2. `node bin/plan-lens.js install --dry-run` で追加するフックを確認し、`node bin/plan-lens.js install` で登録する。片方だけ使う場合は `--claude` または `--codex` を付ける。登録先はそれぞれ `~/.claude/settings.json`、`~/.codex/hooks.json`。既存の設定ファイルを書き換える前に `<file>.plan-lens-backup-<日時>` を作る。
3. `node bin/plan-lens.js open` でブラウザを開く。既定の URL は `http://127.0.0.1:47321/`。

本パッケージを Node.js のコマンドとして登録した環境では、`node bin/plan-lens.js` の代わりに `plan-lens` を使える。

# 使い方

1. Claude Code または Codex CLI のセッションを開始すると、フックがビューアを起動する。そのセッションで最初に Claude Code が計画を提出するか、Codex CLI が `<proposed_plan>` を含む応答を終えると、計画ページを自動で開く。
2. 左側のツリーからプロジェクト、セッション、版を選ぶ。「図解」で本文中の図・見出しの階層・記載順の手順・言及されたファイルを見る。「Markdown」「原文」「差分」で同じ版を別の形式で確認できる。
3. Mermaid 図の「拡大」を押すと、画面全体に図を表示する。ホイールで拡大・縮小し、ドラッグで移動する。`Esc` または「閉じる」で戻る。省略されたノードの全文は、ノードにカーソルを合わせると読める。

| 環境変数 | 効果 |
| --- | --- |
| `PLAN_LENS_PORT` | 待受ポートを変更する。既定は `47321`。 |
| `PLAN_LENS_DAYS` | 読むログの更新日の範囲を変更する。既定は直近30日。控えは全期間を読む。 |
| `PLAN_LENS_NO_OPEN=1` | フックによるブラウザの自動表示を止める。 |

前面でサーバーを動かすには `node bin/plan-lens.js serve`、抽出結果を JSON で読むには `node bin/plan-lens.js dump` を使う。

# アダプタを追加する

[lib/adapters/](lib/adapters/) に、新しいエージェント用の `.js` ファイルを置く。[既存の Claude アダプタ](lib/adapters/claude.js) と同じ形式で以下をエクスポートすると、[lib/store.js](lib/store.js) が自動で読み込む。

| エクスポート | 実装する内容 |
| --- | --- |
| `id` | エージェントを識別する一意な文字列。 |
| `roots()` | ログを探す絶対パスの配列。必要に応じて `acceptsFile(file, root)`、`shouldDescend(directory, root)` で対象を絞る。 |
| `parseFile(file, fromOffset, options)` | ログの指定バイト位置以降を読み、`{ cursor, session }` と次の追記を処理するための状態を返す。`options.previous` に前回の戻り値、`options.endOffset` に今回の読み取り上限が入る。 |

`session` には `id`、`cwd`、`gitBranch`、`startedAt`、累積の `candidates` を入れる。候補には `timestamp`、`status`、本文 `text`、出所 `source: { path, line }` を入れる。JSONL なら [lib/jsonl.js](lib/jsonl.js) の読み取り処理を再利用できる。合成ログを用意し、`node --test test/` で抽出を確かめる。

# アンインストール

`node bin/plan-lens.js uninstall` で Claude Code と Codex CLI の設定から plan-lens のフックを取り除く。
