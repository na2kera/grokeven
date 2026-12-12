# ローカル起動・検証手順

リポジトリは npm workspaces 構成: `apps/relay`（Cloudflare Workers + D1）と `apps/glasses`（Even Hub G2 アプリ）。ルートで `npm install` すると両方入る。

## apps/glasses（G2 アプリ）

```
npm run glasses -- dev        # Vite dev server (http://localhost:5173)
npm run glasses -- simulate   # Even Hub シミュレーター
npm run glasses -- test       # vitest（レイアウト・状態機械の単体テスト）
npm run glasses -- build      # tsc + vite build
npm run glasses -- pack       # .ehpk 作成（evenhub pack）
```

初回はスマホ側画面（Even アプリ内のページ）で中継 URL と端末トークンを保存する。トークンは `apps/relay/.dev.vars.production` の `DEVICE_TOKEN`。

## apps/relay（中継 API）

以下は `apps/relay` 内で実行する（またはルートから `npm run relay -- <script>`）。

## 前提

- Node 22（`volta` で `package.json` の `volta.node` が自動適用される）
- `npm install`

## 設定

1. `.dev.vars.example` を `.dev.vars` にコピーし値を埋める（git 管理外）
2. `wrangler.jsonc` の `BOT_ADAPTER`
   - `manual`: Bot には何も送らない。`POST /v1/requests` の応答に `manual_dispatch`（result_url, progress_url, result_token）が付くので、それを手動でルーチンに送る
   - `routine-webhook`: 依頼作成時に `ROUTINE_WEBHOOK_URL` へ POST する。認証は `Authorization: Bearer <ROUTINE_WEBHOOK_SECRET>`（Phase 0 で確認済み）

## 起動

```
npm run db:migrate:local
npm run dev        # http://localhost:8787
npm test           # vitest (workers pool)
npm run typecheck
```

### Phase 0 チェック #2: ルーチン Webhook へ 1 件送る

```
node scripts/send-to-routine.mjs "今日の東京の天気は？" test-001
# 既定は Standard Webhooks 署名。AUTH_MODE=bearer / header / none も可
```

## API（MVP）

| メソッド・パス | 認証 | 用途 |
| --- | --- | --- |
| POST /v1/requests | Bearer DEVICE_TOKEN | 依頼作成。202 + request_id。同じ client_request_id は既存を 200 で返す。未完了が 1 件あれば 409 |
| GET /v1/requests/{id} | Bearer DEVICE_TOKEN | 状態・回答取得 |
| POST /v1/requests/{id}/abandon | Bearer DEVICE_TOKEN | 依頼の中断。枠を空ける |
| POST /v1/transcriptions?vad=0\|1 | Bearer DEVICE_TOKEN | 文字起こし。本文は生の PCM（16 kHz・16 bit LE・モノラル、0.3〜32 秒）。`{text, audio_seconds, elapsed_ms, model, vad}` を返す。保存なし |
| POST /v1/transcriptions/compare?only=id,id | Bearer DEVICE_TOKEN | 実験用。同じ PCM を 5 つの設定（turbo-vad, turbo, turbo-hint, whisper, nova-3）に順番に通し、`{audio_seconds, hint, pricing, rows:[{id,label,model,text,elapsed_ms,usd,error}]}` を返す。保存なし |
| GET /v1/whoami | Bearer DEVICE_TOKEN | 診断。WebView の Origin と User-Agent を返す |
| POST /v1/bot-results | Bearer 依頼ごとの result_token | Bot からの回答投稿 `{request_id, answer}`。同一回答の再送は 200、異なる回答は 409 |
| POST /v1/bot-progress | Bearer 依頼ごとの result_token | Bot からの途中経過 `{request_id, message, partial_answer?}`。依頼は完了せず `processing` になる。同じ内容の再送は 200（重複）、完了後は 409。`GET /v1/requests/{id}` の `progress: {seq, message, partial_answer, at}` に最新の 1 件が出る |

## Even Hub への導入（実機）

1. `npm run glasses -- pack` → `apps/glasses/grokeven.ehpk` ができる（git 管理外）
2. https://hub.evenrealities.com/login にログインし、「Upload package +」で `.ehpk` を上げてプロジェクトを作る（App name 20 文字以内、tagline 50 文字以内、アイコンは任意）。スマホの Even Realities アプリを再起動し、Even Hub タブの「Me → Apps → Private builds」から Install する（Private build はグラス側メニューには出ないのでスマホから起動する）。または開発中は `npm run glasses -- dev` を起動し、`npx evenhub qr` で表示される QR をスマホの Even アプリで読み取ってサイドロードする
3. スマホ側画面で中継 URL（既定値のまま）と端末トークン（`apps/relay/.dev.vars.production` の `DEVICE_TOKEN`）を保存し、「接続テスト」で `origin=...` を確認する
   - 実機の Origin は `http://127.0.0.1:<ポート>`（2026-12-11 に iPhone で確認。ポートは Even アプリ側の採番で固定の保証なし）。認証がベアラートークンのみで CORS を絞っても防御がほぼ増えず、ポート固定の絞り込みは実機を壊すリスクだけが残るため、本番の `ALLOWED_ORIGINS` は `*` のまま維持する（Codex 確認済み）
4. グラス側（音声入力、既定）: 長押ししている間だけ録音（離すと完了）、またはタップで録音開始 → 話す → タップで完了 → 文字起こし → 確認画面（スワイプで「送信／録り直し」、タップで決定、2 回タップでやめる）→ 待機 → 回答。回答画面はスワイプでページ、タップで新しい質問、2 回タップで終了
   - 他の Bot に確認するような時間のかかる質問では、待機画面に Bot の途中経過（状況の文と途中の回答）が出る。長いときはスワイプでページを送る。最終回答が届くと回答の画面に切り替わる
   - スマホ側画面の「グラスのタップで行うこと」を「下の固定文を送る」にすると、タップで固定文を送る動作に戻る
   - スマホ側画面の「グラスの状態」に、直近の音声入力の統計と操作の履歴が出る

注意: `app.json` の `name`（現在 "Bot Relay"）は未決定。Even Hub の審査規則で "Even" を含めてはならない（docs/phase0-research.md 参照）。

## 文字起こしの確認（Phase 3）

- 中継だけを試す: 16 kHz・16 bit・モノラルの PCM を用意して `apps/relay/scripts/transcribe-test.sh <file.pcm> [vad:0|1]`（本番に送る。Workers AI の利用量を消費する）
  - 合成音声の作り方: `say -v Kyoko -o q.aiff "今日の天気を教えて"` → `ffmpeg -i q.aiff -f s16le -acodec pcm_s16le -ar 16000 -ac 1 q.pcm`
- シミュレーターで試す: 開発サーバーを空いているポートで起動し（5173 は他のプロジェクトと衝突しやすい）、URL の末尾に `&mic=6` を付けると 6 秒録音して結果をコンソールに出す（開発ビルドのみ）。音声は Mac のマイクから入る。`&confirm=<URL エンコードした文>` を付けると、その文で確認画面を開く（開発ビルドのみ）。グラスの操作は `curl -X POST http://127.0.0.1:9898/api/input -H "content-type: application/json" -d "{\"action\":\"click\"}"` で送れる（action は up, down, click, double_click など）
- 実機で試す: スマホ側画面の「マイク検証」で録音開始 → 話す → 停止。受信統計と文字起こし結果が表示される
- テストは偽の AI を差し込むので、モデルは呼ばれない（`remoteBindings: false`）
- 比較を試す: スマホ側画面の「マイク検証」で「5 つの設定で比較する」にチェックを入れ、読む文を選んで録音する。結果は下の欄に 1 行 1 件の JSON でたまる。シミュレーターでは URL に `&mic=5&compare=2`（2 は文の番号、0 は正解文なし）を付ける
- 長押しをシミュレーターで試す: `/api/input` に `{"action":"long_press"}` と `{"action":"long_press_release"}` を送る
