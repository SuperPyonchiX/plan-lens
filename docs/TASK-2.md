# 第2段の改修（SPEC.md の絶対条件はすべて維持）

1. 図の可読性: 「構成（見出しの階層）」は flowchart TD（縦）で生成し、ノード文言は40字で省略（全文は title 属性）。全ての mermaid 図（計画に書かれた図を含む）に「拡大」ボタンを付け、全画面のオーバーレイでホイール拡大・ドラッグ移動できるようにする。「手順（記載順）」もノード文言を60字で省略。
2. 版の控え: 抽出した版を `~/.plan-lens/archive/<agent>/<sessionId>.json`（metadata と versions）に保存し、起動時はアーカイブとログを統合する。ログが消えても過去の版を表示できること。アーカイブは追記型で、同一本文は重複させない。PLAN_LENS_DAYS は「ログを読む範囲」であり、アーカイブは全件読む。
3. フックの高速化と発火点の変更:
   - claude: hook_event_name が SessionStart なら ensure だけ（ブラウザは開かない）。PreToolUse か PostToolUse で tool_name が ExitPlanMode のときだけ ensure＋初回オープン（計画の有無判定は tool_input.plan の有無で行い、transcript を読まない）。それ以外は即 exit 0。
   - codex: SessionStart なら ensure だけ。Stop で last_assistant_message に `<proposed_plan>` が含まれないなら即 exit 0。含まれるなら ensure＋初回オープン。
   - 共通: 標準出力に何も書かない・常に exit 0・1.8秒以内。
4. `plan-lens install [--claude] [--codex] [--dry-run]` と `plan-lens uninstall`: ~/.claude/settings.json と ~/.codex/hooks.json に、上記フック（claude: SessionStart と PreToolUse matcher "ExitPlanMode"、codex: SessionStart と Stop）を追記する。既存のフックは一切変更しない。既に登録済みなら何もしない（冪等）。書き換え前に `<file>.plan-lens-backup-<日時>` を作る。コマンドは `node "<このリポジトリの絶対パス>/bin/plan-lens.js" hook <agent>`、timeout は 5。--dry-run は変更後の JSON 差分を表示するだけ。uninstall は自分が足したエントリ（コマンド文字列に `plan-lens.js" hook` を含むもの）だけを取り除く。JSON にコメントや BOM があっても壊さないこと（BOM は保持、コメント付きならエラーで中止）。
   hooks/ の例も新しい発火点に合わせて更新。
5. テスト: `node --test test/` で、合成した JSONL フィクスチャ（実ログは使わない）から Claude（下書き・提出・承認・同一本文の統合）と Codex（Plan item・proposed_plan 保険・重複排除）の抽出を検証。install/uninstall を一時ホーム（HOME/USERPROFILE を差し替え）で検証。フックが条件外で即終了することも検証。
6. `package.json`（name: plan-lens, bin, engines node>=18, 依存なし, scripts.test）と `README.md`（目的・導入3手順・使い方・対応エージェントと読む場所・外部送信しないことの根拠・新エージェントのアダプタ追加方法・アンインストール）を作る。README は日本語。

完了時に: 変更ファイル一覧、`node --test test/` の結果、`node bin/plan-lens.js install --dry-run` の出力（実ホームに対する dry-run。実際の書き込みはしない）を報告。実ホームの設定ファイルには書き込まないこと。サーバは 47321 で既に動いているので、検証には別ポートを使うこと。
