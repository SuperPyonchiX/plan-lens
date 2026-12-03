# plan-lens

Claude Code と Codex CLI の Plan Mode の計画を、ローカルのブラウザで図解表示するツール。仕様の正本は `docs/SPEC.md`、追加改修は `docs/TASK-2.md`。

## 守ること

- npm の依存を追加しない。Node.js 18 以上の標準モジュールだけで動かす。
- ブラウザ側のライブラリは `vendor/` の同梱物だけを使い、CDN を参照しない。版を上げたら `vendor/NOTICE.md` も直す。
- サーバの待ち受けは `127.0.0.1` だけにする。外部への通信を足さない。
- 各エージェントのログ（`~/.claude`・`~/.codex` など）は読むだけにする。書き込み・移動・削除をしない。書き込み先は `~/.plan-lens/` だけ。
- 計画に無い情報を補わない。機械的に作った図には出所を表示し、依存関係を推定しない。
- フック（`plan-lens.js hook`）は標準出力に何も書かず、常に終了コード 0 で返し、2 秒以内に終える。

## 構成

- `lib/adapters/<agent>.js`: エージェントごとのログ読み取り。新しいエージェントへの対応はここにファイルを1つ足す。ログ形式が変わったときに直すのもここだけ。
- `lib/store.js`・`lib/archive.js`: 版の索引と `~/.plan-lens/archive` への控え。
- `lib/server.js`・`web/`: ローカルの HTTP サーバと、SSE で更新する画面。
- `lib/hook-settings.js`: `install` と `uninstall` の処理。既存のフックには触れない。

## 確認

- `npm test` を通す。テストに実際のログは使わず、合成した JSONL を使う。
- 画面を変えたら、実データで「図解・Markdown・原文・差分」の4タブを目視で確認する。
