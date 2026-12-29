# plan-lens PoC 仕様

Claude Code と Codex CLI の Plan Mode の計画を、ローカルのブラウザで図解表示する常駐しない小さなビューア。

## 絶対条件
- Node.js 18+ の標準モジュールだけで動く（npm 依存ゼロ）。ブラウザ側ライブラリは `vendor/` 同梱物だけを使い、CDN を一切参照しない。
- サーバは 127.0.0.1 にのみ bind。外部への通信を一切しない。
- エージェントのログは読むだけ。書き込み・移動・削除をしない。
- 計画にない情報を補わない。図はすべて「計画本文に書かれたもの」か「本文から機械的に抜いたもの」に限り、画面上で出所を明示する。

## ファイル構成
- `bin/plan-lens.js` … CLI。`serve`（既定）/ `ensure`（未起動なら detached で serve を起動して即終了。起動済みなら何もしない）/ `open`（ensure してから既定ブラウザで URL を開く）/ `dump`（抽出結果を JSON で標準出力、テスト用）
- `lib/adapters/claude.js`, `lib/adapters/codex.js` … 各エージェントのログから計画版を抽出。共通インタフェース `{ id, roots(), parseFile(path, fromOffset) }`。新しいエージェントはここに1ファイル足すだけで対応できるようにする。
- `lib/store.js` … インデックス（メモリ上）。ファイルごとに読んだバイト位置を覚えて追記分だけ読む。
- `lib/server.js` … HTTP。`GET /` UI、`GET /api/sessions`、`GET /api/session/:agent/:id`、`GET /events`（SSE、更新通知）、`GET /vendor/*`。
- `web/index.html`, `web/app.js`, `web/style.css`
- `hooks/` … 下記フック用の設定例（json/toml 片）

## 抽出仕様（実測済みの形式）
### Claude Code（~/.claude/projects/<エンコード済みcwd>/<sessionId>.jsonl。subagents 配下は除外）
各行 JSON。共通フィールド: `sessionId`, `cwd`, `gitBranch`, `slug`, `timestamp`, `version`。
- 下書き版: 行に `toolUseResult` があり、`toolUseResult.filePath` が `.claude` 配下の `plans` フォルダ内の `.md` で、`toolUseResult.type` が `create` または `update` のとき、`toolUseResult.content` を全文とする版。
- 提出版: `message.content[]` に `{type:"tool_use", name:"ExitPlanMode", input:{plan, planFilePath}}` があるとき、`input.plan` を全文とする版（status: "submitted"）。
- 直後の行の `tool_result`（同じ tool_use_id）が拒否・承認のどちらか分かれば status に反映してよい。分からなければ "submitted" のまま。

### Codex CLI（~/.codex/sessions/**/rollout-*.jsonl と ~/.codex/archived_sessions/**）
各行 `{timestamp, type, payload}`。
- `type=="session_meta"`: `payload.id`（セッションID）, `payload.cwd`, `payload.git`（あれば branch 等）
- `type=="turn_context"`: `payload.collaboration_mode.mode`（"plan" / "default"）
- 計画版: `type=="event_msg"` かつ `payload.type=="item_completed"` かつ `payload.item.type=="Plan"` のとき、`payload.item.text` を全文とする版。`payload.turn_id` を保持。
- 上記が無い古い形式への保険: `response_item` の assistant メッセージ本文に `<proposed_plan>…</proposed_plan>` があればその中身を版とする（同一 turn で Plan item と重複したら Plan item を優先）。

### 版の扱い
- セッション内で全文が直前の版と同一なら版を増やさない。
- 版ごとに: n（1始まり）, timestamp, status（draft / submitted / plan）, text, 出所（ファイルパスと行番号）。

## UI
- 左: プロジェクト（cwd ごと。表示名は末尾フォルダ名、ツールチップに完全パスと gitBranch）→ セッション（エージェント名バッジ・開始時刻・最新計画の見出し1行目）→ 版の一覧。最新更新が上。
- 右上タブ: 「図解」「Markdown」「原文」「差分」。
  - Markdown: marked + DOMPurify で描画。```mermaid ブロックは mermaid で図にする。
  - 原文: 抽出した全文をそのまま `<pre>`。出所（ログのパスと行番号）を表示。
  - 差分: 直前の版との行差分（jsdiff）。
  - 図解: 次の3つを出所ラベル付きで並べる。
    1. 「計画に書かれた図」… 本文中の mermaid ブロック（無ければ「計画に図はありません」と表示）
    2. 「構成（見出しの階層）」… 見出しから mermaid mindmap か flowchart TD を機械生成
    3. 「手順（記載順）」… 番号付きリスト・チェックリストを記載順に並べた flowchart。ラベルは「記載順であり依存関係ではない」と明記
    4. 「言及されたファイル」… バッククォート内のパスらしき文字列（`/` か `\` か拡張子を含む）の一覧と、出現した見出し。表形式。
- SSE で更新を受けたら左ツリーを更新し、表示中のセッションに新しい版が来たら自動で最新版に切り替える（ユーザーが過去版を選んでいる間は切り替えず「新しい版あり」バッジを出す）。
- URL は `/#/<agent>/<sessionId>/<n>` で直リンクできる。

## 監視
- fs.watch（recursive）を使い、通知のあったファイルだけを調べる。Windows では書き手がログを開いたままだと通知が来ないので、エージェントごとに新しい順で 100 件のログは 3 秒ごとにサイズを比べる。
- 取りこぼしに備えて、全ログのサイズ比較を 60 秒ごとに行う。監視を使えないルートがある間は 3 秒ごとに行う。
- 起動時は直近 30 日のファイルだけ読む（環境変数 PLAN_LENS_DAYS で変更可）。計画を1件も含まないセッションはツリーに出さない。

## 自動起動とブラウザ自動表示（フック用スクリプト）
- `bin/plan-lens.js hook <agent>`: 標準入力のフック JSON を読み、ensure した上で、そのセッションの計画を初めて見たときだけブラウザで `/#/<agent>/<sessionId>` を開く（既に開いたセッションは `~/.plan-lens/opened.json` に記録して二度開かない）。環境変数 PLAN_LENS_NO_OPEN=1 で開かない。必ず 2 秒以内に終了し、標準出力に何も書かず、終了コード 0 を返す（エージェントの動作に影響を与えない）。
- `hooks/claude-settings.json` に PostToolUse（matcher: "ExitPlanMode|Write|Edit"）と SessionStart の例、`hooks/codex-hooks.json` に Stop と SessionStart の例を置く。

## ポート
- 既定 47321、環境変数 PLAN_LENS_PORT。ensure は `/api/health` で自分自身か確認する。

## 確認
- `node bin/plan-lens.js dump` が実データで Claude・Codex の両方の計画版を返すこと。
- `serve` 後、`curl http://127.0.0.1:47321/api/sessions` が JSON を返すこと。
