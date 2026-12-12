# grokeven の構成と通信の流れ（記事用の図）

Even G2（スマートグラス）に向かって話した質問を、既存の Grok Bot「オギコ」に中継し、回答をグラスに表示する仕組みの図をまとめる。
図はすべて 2026-12-12 時点の実装（`apps/relay` と `apps/glasses`、アプリ 0.1.4）を読んで描いた。エンドポイント、フィールド名、status の名前、画面の名前、HTTP ステータスはコードのとおり。
秘密の値（Webhook の URL、キー、トークン）は書かず、`DEVICE_TOKEN` のような名前だけで示す。
実機（iPhone + Even G2 + リング）の数字は、2026-12-12 にアプリ 0.1.1〜0.1.3 で測った値である。保証された値ではない。

読者の 4 つの疑問と、答えが載っている場所は次のとおり。

| 疑問 | 見る場所 |
| --- | --- |
| 声はどこで文字になるか | [1. 構成図](#1-構成図)、[2. 音声で質問する一往復](#2-音声で質問する一往復シーケンス図) |
| Cloudflare（D1）への書き込みは何をきっかけに起きるか | [7. どのタイミングで D1 に書き込まれるか](#7-どのタイミングで-d1-に書き込まれるか)、[3. 依頼から回答までの一往復](#3-依頼から回答までの一往復シーケンス図) |
| Cloudflare から Grok Bot へはどう届くか | [1. 構成図](#1-構成図)、[3. 依頼から回答までの一往復](#3-依頼から回答までの一往復シーケンス図) の Webhook の部分 |
| Bot の回答はどの経路でグラスに戻るか | [3. 依頼から回答までの一往復](#3-依頼から回答までの一往復シーケンス図) の後半（`POST /v1/bot-results` とポーリング） |

質問は利用者の声で入力する。スマホ側の画面にある入力方法の設定（`inputMode`）の既定は `voice` である。
`voice` では、長押ししている間に話すか、タップして話してもう一度タップする。どちらも実機で確かめた（長押しはリング）。
声は Cloudflare の Worker が Workers AI を呼んで文字にし、グラスの確認画面に出す。確認画面でタップするまで、質問は Bot に送られない。
設定を `fixed` にすると、音声を使わず、タップ 1 回で固定文（既定は「今日の予定を教えて」）を送る。
以下の図と説明は、断りがなければ `voice` の場合である。`fixed` との違いは [6-2](#6-2-グラスの画面状態) にまとめた。

---

## 1. 構成図

登場するのは、グラス、iPhone の Even Realities アプリ、Cloudflare、Grok Bot の 4 か所である。
私たちのアプリ（`apps/glasses`）は Even Realities アプリの中の WebView で動き、グラスの操作とマイクの音声を同じブリッジで受け取る。
WebView は録音を Cloudflare の Worker（`apps/relay`）に送り、Worker が Workers AI を呼んで文字にする。
利用者が確認した質問は、Worker が D1 に保存して Grok Bot のルーチンの Webhook に渡し、Bot は回答ができたら自分から Worker に POST する。
Bot がほかの Bot に確認するような時間のかかる質問では、Bot は先に途中経過を POST し、返事を受け取ってから最終回答を POST する。

```mermaid
flowchart LR
  subgraph hand["利用者の手元"]
    g2["Even G2<br/>スマートグラス<br/>画面とマイク"]
    subgraph phone["iPhone の Even Realities アプリ"]
      host["アプリ本体<br/>ホストのストレージ"]
      web["WebView<br/>apps/glasses<br/>TypeScript + Even Hub SDK"]
    end
    phoneSecret["ここにある秘密<br/>端末トークン (DEVICE_TOKEN と同じ値)<br/>スマホ側の画面で入力し、ホストのストレージと<br/>WebView の localStorage に保存"]
    voiceNote["録音した音声と、確認前の認識結果は<br/>WebView のメモリにだけある<br/>(ストレージには書かない)"]
  end

  subgraph cf["Cloudflare"]
    worker["Worker grokeven<br/>apps/relay"]
    ai["Workers AI<br/>@cf/openai/whisper-large-v3-turbo"]
    d1[("D1<br/>requests テーブル<br/>request_updates テーブル")]
    cfSecret["ここにある秘密 (Workers Secrets)<br/>DEVICE_TOKEN<br/>RESULT_URL<br/>ROUTINE_WEBHOOK_URL<br/>ROUTINE_WEBHOOK_SECRET"]
    d1Secret["D1 に置くのは result_token の<br/>SHA-256 ハッシュと期限だけ"]
    aiNote["音声と認識結果は保存しない<br/>D1 にもログにも書かない"]
  end

  subgraph grok["Grok Bot (Cursor の基盤)"]
    hook["ルーチン「G2テスト」の Webhook<br/>api2.cursor.sh"]
    bot["オギコ<br/>Bot のクラウド上のコンピューター"]
    other["ほかの Bot<br/>(例: ハッカソンマン)"]
    botSecret["Webhook の URL とキーは Bot 側が発行<br/>result_token は依頼ごとに<br/>Webhook の本文で受け取る"]
  end

  g2 <-->|"BLE<br/>操作 (タップ / 長押し / スワイプ)<br/>画面の文字"| host
  g2 -->|"BLE<br/>マイクの音声<br/>16 kHz, 16 bit, モノラルの PCM"| host
  host <-->|"WebView ブリッジ<br/>Even Hub SDK"| web
  host -->|"同じブリッジ<br/>audioEvent.audioPcm"| web
  web -->|"HTTPS + Bearer 端末トークン<br/>POST /v1/transcriptions<br/>本文は録音した PCM"| worker
  worker -->|"AI バインディング AI<br/>env.AI.run (キーなし)"| ai
  web -->|"HTTPS + Bearer 端末トークン<br/>POST /v1/requests<br/>GET /v1/requests/{id}<br/>POST /v1/requests/{id}/abandon"| worker
  worker <-->|"D1 バインディング DB<br/>SQL"| d1
  worker -->|"HTTPS POST<br/>Bearer ROUTINE_WEBHOOK_SECRET"| hook
  hook -->|"ルーチンを起動"| bot
  bot -->|"HTTPS + Bearer result_token<br/>POST /v1/bot-progress (途中経過)<br/>POST /v1/bot-results (最終回答)"| worker
  bot <-->|"時間のかかる質問のとき<br/>質問と返事"| other

  web -.- phoneSecret
  web -.- voiceNote
  worker -.- cfSecret
  worker -.- aiNote
  d1 -.- d1Secret
  bot -.- botSecret
```

補足:

- グラスがするのは、操作（タップ、2 回タップ、長押し、スワイプ）を送ること、マイクの音声を送ること、文字を表示することである。文字起こしは、グラスでも iPhone でも行わない。
- インターネットとの通信は、すべて iPhone（WebView）が行う。
- リングの操作も、同じ種類のイベントとして WebView に届く。イベントには入力元（`eventSource`）が付き、リングは 2、グラスの右のつるは 1、左のつるは 3 である。リングから iPhone までの経路は、このリポジトリのコードからは分からないので、図には描いていない。
- 音声は 16 kHz・16 bit・モノラルの PCM で届く。実機では 50 ミリ秒ごとに 1,600 バイトのイベントだった（2026-12-12 の実測）。公式ドキュメントとシミュレーターは 100 ミリ秒ごとに 3,200 バイトなので、アプリは 1 イベントの大きさを決め打ちしていない。
- 録音は WebView のメモリにためる。Worker は受け取った音声を WAV にして Workers AI に渡し、文字を返すだけである。音声も認識結果も、D1 にもログにも書かない。ログに出すのは、音声の長さ、所要時間、結果が空だったかどうか、失敗の種類だけである。
- 確認前の認識結果は WebView のメモリにだけある。確認画面でタップして送ると決めた文だけが、質問として保存される。保存先は、スマホの保留（ホストのストレージと localStorage）と、D1 の `text` 列である。
- Workers AI は、`wrangler.jsonc` の `ai` バインディング（名前は `AI`）で呼ぶ。API キーは使わない。モデルは `@cf/openai/whisper-large-v3-turbo` である。
- Worker 名は `grokeven` で、本番は `production` 環境としてデプロイしている。本番のオリジンは `https://grokeven-production.na2kera.workers.dev` になる。
- `app.json` の権限は 2 つある。`network`（`whitelist` には本番 Worker のオリジンだけ）と、グラスのマイクを使う `g2-microphone` である。実機では、マイクの許可を求める表示は出なかった（2026-12-12）。
- Worker から Bot への呼び出し方は `BOT_ADAPTER` で切り替える。本番は `routine-webhook`。ローカル検証用の `manual` は Webhook を送らず、応答に `manual_dispatch`（`result_url`、`progress_url`、`result_token`）を付けて人が手で渡す。本番では使わない。
- `POST /v1/bot-progress` は、Bot が回答の前に途中経過を送るための受け口である。Worker 側も Bot 側のルーチンも対応済みで、別の Bot に確認するような時間のかかる質問で使われる（2026-12-12 深夜に本番で確認。17 秒で途中経過、50 秒で最終回答。`docs/routine-instruction.md`）。途中経過は D1 の `request_updates` テーブルに入り、グラスは待機画面にそれを表示する（アプリ 0.1.5。実機でも表示を確認、2026-12-12）。流れは 3-1 にある。
- ほかの Bot とやり取りするのはオギコだけである。Worker もグラスも、ほかの Bot とは直接つながらない。結果トークンは、ほかの Bot には渡さない取り決めにしている（`docs/routine-instruction.md`）。オギコとほかの Bot のあいだの通信手段は、このリポジトリのコードからは分からない。
- `api2.cursor.sh` というホスト名と、Bot が POST するときの `User-Agent: grokeven-bot/1.0` は、Worker のコードではなくルーチンの指示（`docs/routine-instruction.md`）と検証報告（`docs/phase0-report.md`）に基づく。

---

## 2. 音声で質問する一往復（シーケンス図）

リングを長押しして話し、指を離し、確認画面でタップするまでの流れである。
WebView は「録音中」の画面を先に描き、描き終わってからマイクを開く。音声を受け取っている間は、画面を書き換えない。
文字起こしの結果は確認画面に出るだけで、タップで送ると決めるまで、Bot にも D1 にも何も届かない。

```mermaid
sequenceDiagram
  autonumber
  actor U as 利用者
  participant G as G2 グラス
  participant H as Even アプリ<br/>iPhone
  participant W as WebView<br/>apps/glasses
  participant R as Worker<br/>apps/relay
  participant A as Workers AI<br/>Whisper

  Note over U,H: リングを長押し (idle 画面)
  H->>W: ブリッジ経由で LONG_PRESS_EVENT<br/>入力元はリング
  Note over W: 画面は recording
  W->>H: rebuildPageContainer
  H->>G: BLE で「録音中… 話してください」を表示
  H-->>W: true (描画できた)
  W->>H: audioControl(true, Glasses)
  H->>G: マイクを開く
  H-->>W: true

  loop 録音中 (実測では 50 ミリ秒ごと)
    G->>H: マイクの音声
    H->>W: audioEvent.audioPcm<br/>実測では 1,600 バイト
  end
  Note over W: 音声を WebView のメモリにためる<br/>30 秒ぶん (960,000 バイト) で自動停止<br/>音声が届かなくても 31 秒で停止

  Note over U,H: 指を離す
  H->>W: LONG_PRESS_RELEASE_EVENT<br/>入力元はリング
  Note over W: 画面は transcribing
  W->>H: audioControl(false, Glasses)
  H->>G: マイクを閉じる
  H-->>W: true
  Note over W: 0.3 秒ぶん (9,600 バイト) 未満なら<br/>Worker を呼ばずに idle へ戻る

  W->>R: POST /v1/transcriptions?vad=1<br/>Authorization Bearer 端末トークン<br/>本文は生の PCM (application/octet-stream)
  Note over R: 44 バイトの WAV ヘッダーを付け、base64 にする
  R->>A: env.AI.run<br/>audio, task = transcribe, language = ja, vad_filter = true
  A-->>R: text
  R-->>W: 200<br/>text, audio_seconds, elapsed_ms, model, vad
  Note over W: text が空なら「聞き取れませんでした」と出して idle へ戻る<br/>空でなければ画面は confirm<br/>文は WebView のメモリにだけ置く
  W->>H: rebuildPageContainer
  H->>G: BLE で認識した文と、選択肢「送信 / 録り直し」を表示

  Note over U,H: タップ (「送信」を選択中)
  H->>W: ブリッジ経由で CLICK_EVENT
  Note over W: ここで初めて保留を保存する<br/>client_request_id を新しく作り、text は確認した文<br/>画面は sending
  W->>R: POST /v1/requests<br/>Authorization Bearer 端末トークン<br/>本文 conversation_id, client_request_id, text
  R-->>W: 202<br/>request_id, status = accepted, answer = null
  Note over W,R: 202 を返すまでの Worker の処理 (D1 への INSERT、Webhook) と<br/>このあとのポーリングと回答の表示は、3 章の図と同じ
```

リングの操作が iPhone に届くまでの経路は、コードからは分からない。そのため、利用者の操作は矢印ではなく注記で描いた。

タップで話すこともできる。idle 画面でタップすると録音が始まり、もう一度タップすると止まる。そのあとの流れは図と同じである。
長押しで始めた録音も、タップで止められる。指を離して止まるのは、長押しで始めた録音と、録音中に長押しの通知が届いた録音だけである。
`POST /v1/transcriptions` の `vad=1` は、無音を取り除いてから文字にする指定である。グラスからの質問では、いつも付ける。

実機（iPhone + Even G2 + リング）で 2026-12-12 に測った値は次のとおり。件数が少ないので、目安として読んでほしい。

| 項目 | 測った値 |
| --- | --- |
| 音声のイベント | 50 ミリ秒ごとに 1,600 バイト（16 kHz・16 bit・モノラル） |
| 長押しの通知を受けてから、最初の音声が届くまで | 488 ミリ秒。うち 117 ミリ秒は「録音中」の画面の表示 |
| 停止してから、文字起こしの結果が届くまで | 1.1〜2.8 秒。スマホ側の検証画面での計測を含む。その日の最初の 1 回だけ 5.0 秒かかった |
| リングの操作の通知 | 長押しと解除は、どちらも入力元「リング」が付いて届いた。長押しや 2 回タップの前に、1 回タップの通知は届かなかった |
| マイクの許可を求める表示 | 出なかった |

長さと時間の制限は次のとおり。

| 制限 | 値 | 決めている場所 | 超えたとき |
| --- | --- | --- | --- |
| 録音の長さ | 30 秒ぶん（960,000 バイト） | WebView（`MAX_RECORDING_BYTES`） | 自動で止まり、そのまま文字起こしへ進む |
| 録音の期限 | 録音の開始から 31 秒 | WebView（`MAX_WALL_MS`） | 音声が届いていなくても止まる |
| 短すぎる録音 | 0.3 秒ぶん（9,600 バイト）未満 | WebView（`MIN_QUESTION_BYTES`）。Worker にも同じ下限がある | Worker を呼ばずに idle へ戻り、「短すぎました」と出す |
| Worker が受け取る音声 | 32 秒ぶん（1,024,000 バイト）まで | Worker（`MAX_PCM_BYTES`） | 413 `audio_too_long` |
| モデルの呼び出しの期限 | リクエストの開始から 30 秒 | Worker（`DEADLINE_MS`） | 504 `transcription_timeout` |
| 文字起こしの応答を待つ時間 | 40 秒 | WebView（`TRANSCRIBE_TIMEOUT_MS`） | idle へ戻り、「通信できませんでした」と出す |
| 文字起こしの回数 | 同時に 2 件、1 分に 60 回まで（Worker の 1 インスタンスごと） | Worker（`limiter`） | 429 `rate_limited` |
| 質問の長さ | 2000 文字 | WebView（`MAX_QUESTION_LENGTH`）。確認画面に出す前に切り詰める。Worker も `POST /v1/requests` で確かめる | WebView が切り詰めるので超えない。Worker に直接送った場合は 400 `text_too_long` |

`POST /v1/transcriptions` が返す JSON のフィールドは、`text`、`audio_seconds`、`elapsed_ms`、`model`、`vad` の 5 つである。
エラーは、ほかのエンドポイントと同じ `{"error": {"code": ..., "message": ...}}` の形で返る。

| HTTP | `error.code` | 起きる場面 |
| --- | --- | --- |
| 400 | `audio_too_short` / `invalid_audio` | 0.3 秒ぶん未満、バイト数が奇数（16 bit のサンプルになっていない） |
| 401 | `unauthorized` | 端末トークンが違う |
| 404 | `not_found` | `POST` 以外のメソッド（CORS の事前確認の `OPTIONS` は 204 を返す） |
| 413 | `audio_too_long` | 32 秒ぶんを超える |
| 429 | `rate_limited` | 回数の制限を超えた |
| 502 | `transcription_failed` | モデルの呼び出しが失敗した（早い失敗は 1 回やり直したあと） |
| 504 | `transcription_timeout` | モデルが 30 秒の期限までに結果を返さなかった |

---

## 3. 依頼から回答までの一往復（シーケンス図）

確認画面のタップで送信が決まってから、回答がグラスに出るまでの流れである。
入力方法が `fixed` のときは、idle 画面のタップから同じ流れが始まり、`text` は固定文になる。
Worker は Webhook を呼んだらすぐ 202 を返し、Bot の回答を待たない。
回答は Bot が別の HTTP リクエストで届けるので、WebView は `GET /v1/requests/{id}` を繰り返して回答の到着を確認する。

```mermaid
sequenceDiagram
  autonumber
  actor U as 利用者
  participant G as G2 グラス
  participant H as Even アプリ<br/>iPhone
  participant W as WebView<br/>apps/glasses
  participant R as Worker<br/>apps/relay
  participant D as D1
  participant K as ルーチンの Webhook<br/>api2.cursor.sh
  participant B as オギコ<br/>Bot

  U->>G: タップ (confirm 画面で「送信」を選択中)
  G->>H: BLE でクリックイベント
  H->>W: ブリッジ経由で CLICK_EVENT
  Note over W: text は確認した文<br/>client_request_id を新しく作り、保留として保存<br/>画面は sending
  W->>R: POST /v1/requests<br/>Authorization Bearer 端末トークン<br/>本文 conversation_id, client_request_id, text
  Note over R: result_token を乱数で作る
  R->>D: INSERT<br/>status = accepted<br/>result_token_hash, result_token_expires_at
  R->>K: POST (ROUTINE_WEBHOOK_URL)<br/>Authorization Bearer ROUTINE_WEBHOOK_SECRET<br/>本文 text, request_id, result_url, progress_url, result_token
  K-->>R: 2xx
  K->>B: ルーチンを起動
  R->>D: UPDATE external_run_ref<br/>status は accepted のまま
  R-->>W: 202<br/>request_id, status = accepted, answer = null
  Note over W: 保留に request_id を追記<br/>画面は waiting
  W->>H: rebuildPageContainer
  H->>G: BLE で「Botに送信しました」を表示
  Note over B: text を質問として処理し、回答を作る

  loop 2 秒ごと (60 秒以降は 5 秒ごと、120 秒で停止)
    W->>R: GET /v1/requests/{id}<br/>Authorization Bearer 端末トークン
    R->>D: SELECT
    R-->>W: 200<br/>status = accepted, answer = null
  end

  B->>R: POST /v1/bot-results<br/>Authorization Bearer result_token<br/>User-Agent grokeven-bot/1.0<br/>本文 request_id, answer
  R->>D: SELECT<br/>id と result_token_hash で照合し、期限を確認
  R->>D: UPDATE<br/>answer, status = completed, result_received_at
  R-->>B: 200<br/>ok = true, request_id, kind = final

  W->>R: GET /v1/requests/{id}
  R->>D: SELECT
  R-->>W: 200<br/>status = completed, answer
  Note over W: 回答を 8 行ごとのページに分ける<br/>画面は answer
  W->>H: rebuildPageContainer
  H->>G: BLE で回答を表示
```

ポーリングは 2 秒ごとで、待ち始めから 60 秒を過ぎると 5 秒ごとになる。120 秒で自動のポーリングは止まり、タップで 1 回ずつ再確認する形に変わる。
検証時の実測では、依頼の作成から回答の保存まで 11〜19 秒だった。

各ホップで実際に送っている JSON のフィールドは次のとおり。

| ホップ | 本文のフィールド |
| --- | --- |
| WebView → Worker `POST /v1/requests` | `conversation_id`, `client_request_id`, `text`（2000 文字まで） |
| Worker → Webhook | `text`, `request_id`, `result_url`, `progress_url`, `result_token` |
| Bot → Worker `POST /v1/bot-results` | `request_id`, `answer` |
| Bot → Worker `POST /v1/bot-progress`（途中経過。時間のかかる質問のときだけ） | `request_id`, `message`（500 文字まで。省略すると「処理中です」）, `partial_answer`（省略できる。20000 文字まで） |
| Worker → WebView（202 / 200 の応答） | `request_id`, `conversation_id`, `client_request_id`, `text`, `status`, `answer`, `progress`, `error`, `result_token_expires_at`, `created_at`, `updated_at` |
| Worker → Bot（200 の応答） | `ok`, `request_id`, `kind`（`final` か `progress`。途中経過では `seq` も付く。同じ内容の再送なら `duplicate` も付く） |

本番（`BOT_ADAPTER` が `routine-webhook`）では、`result_token` そのものは Webhook の本文にしか載らない。WebView への応答にも `GET` の結果にも含まれない。
`progress` は、Bot が最後に送った途中経過（`seq`、`message`、`partial_answer`、`at`）で、なければ `null` である。グラスのアプリは、`seq` が増えたら新しい途中経過として待機画面に表示する（3-1）。

Worker が返すエラーは `{"error": {"code": ..., "message": ...}}` の形である。依頼と回答のエンドポイントが返すものは次のとおり。文字起こしのエラーは 2 章の表にある。

| HTTP | `error.code` | 起きる場面 |
| --- | --- | --- |
| 400 | `invalid_json` / `missing_field` / `text_too_long` | 本文が読めない、必須フィールドがない、`text` が 2000 文字を超える |
| 401 | `unauthorized` | 端末トークンが違う、結果トークンが違う・期限切れ |
| 404 | `not_found` | 存在しない依頼、未定義のパス |
| 409 | `request_in_flight` | 未完了で、結果トークンの期限が切れていない依頼がすでに 1 件ある |
| 409 | `result_already_stored` | 保存済みの回答と違う内容が届いた。回答の保存後に途中経過が届いた |
| 400 | `invalid_status` / `invalid_field` / `message_too_long` / `partial_answer_too_long` | Bot の POST で、`status` が `final` でも `progress` でもない、項目の型が違う、途中経過が長すぎる |
| 409 | `request_not_active` | 中断または失敗した依頼に、途中経過が届いた |
| 409 | `too_many_updates` | 1 件の依頼への途中経過が 50 件を超えた |

### 3-1. 時間のかかる質問: 途中経過をはさむ

オギコがほかの Bot に確認してから答える質問では、回答までに数十秒から数分かかる。
そのあいだ、オギコは「いま何をしているか」と「いま分かっている範囲の答え」を途中経過として Worker に送る。
Worker は途中経過を別の表に追記し、依頼を完了させずに `processing` にする。グラスは待機画面にそれを表示し、最終回答が届いたら回答の画面に切り替える。
すぐ答えられる質問では、この流れは起きない。上の図のとおり、最終回答が 1 回届くだけである。

```mermaid
sequenceDiagram
  autonumber
  participant W as WebView<br/>apps/glasses
  participant R as Worker<br/>apps/relay
  participant D as D1
  participant B as オギコ<br/>(ルーチンと本体)
  participant O as ほかの Bot<br/>(例 ハッカソンマン)

  W->>R: POST /v1/requests (確認済みの質問)
  R->>D: INSERT (status accepted)
  R->>B: Webhook<br/>text, request_id, result_url, progress_url, result_token
  R-->>W: 202 request_id
  Note over W: waiting 画面「Botに送信しました」<br/>2 秒ごとに GET
  B->>R: POST /v1/bot-progress<br/>Bearer result_token<br/>message, partial_answer
  R->>D: request_updates に追記 (seq 1)<br/>status を processing に
  R-->>B: 200 kind progress, seq 1
  B->>O: 質問を伝える
  W->>R: GET /v1/requests/{id}
  R-->>W: 200 status processing<br/>progress (seq, message, partial_answer)
  Note over W: 待機画面に途中経過を表示<br/>状況の文と、途中の回答<br/>同じ seq のあいだは書き換えない
  O-->>B: 返事
  B->>R: POST /v1/bot-results<br/>Bearer result_token<br/>request_id, answer
  R->>D: UPDATE (status completed, answer)
  R-->>B: 200 kind final
  W->>R: GET /v1/requests/{id}
  R-->>W: 200 status completed, answer
  Note over W: answer 画面に切り替える
```

補足:

- 2026-12-12 に本番で確かめたときは、送信から 17 秒で途中経過、50 秒で最終回答が届いた（Mac からの確認。`docs/phase0-research.md`）。同じ日に、グラスの実機でも途中経過の表示を確認した。
- 途中経過は何回でも送れる（50 回まで）。Worker は届いた順に `seq` を 1、2、3 と振り、`GET` では最新の 1 件だけを返す。同じ内容の再送は、何も書かずに 200 を返す。
- 途中経過の `message` は状況の短い文、`partial_answer` は途中の回答である。あとの途中経過で `partial_answer` を省くと、前の値が引き継がれる。最終回答は `requests.answer` に入り、途中経過とは別に持つ。
- グラスは、状況の文を【】で囲んで先頭に出し、途中の回答があればその下に続ける。8 行を超えるとスワイプでページを送れる。新しい `seq` が届くと、表示を入れ替えて 1 ページ目に戻す。
- 待機画面は、途中経過が出ているあいだ、内容が変わったときだけ書き換える。読んでいる途中に書き直されないようにするためである。
- 待ち方は途中経過の有無で変わる。途中経過がないときは、送信から 120 秒で自動の確認をやめる。途中経過が届いたあとは、最新の途中経過を最初に見た時刻から 10 分のあいだ自動で確認を続ける。どちらも、過ぎたあとはタップで 1 回ずつ再確認でき、新しい途中経過が届くと自動の確認に戻る。確認の間隔は、送信から 60 秒までは 2 秒、5 分までは 5 秒、そのあとは 15 秒である。
- 途中経過を最初に見た時刻は、スマホの保留と一緒に保存する。アプリを開き直しても、同じ途中経過で 10 分を数え直さない。
- 最終回答を送ったのがルーチンか、依頼を引き継いだオギコ本体かは、Worker からは区別できない。どちらも同じ結果トークンを使う。引き継ぎの取り決めは `docs/routine-instruction.md` にある。
- 待っているあいだも、処理中の依頼は 1 件までである。次の質問をするには、2 回タップで中断する。中断したあとに届いた最終回答は D1 に保存されるが、グラスには出ない（5-3）。
- 結果トークンは依頼から 2 時間で切れる。切れたあとに次の質問が来ると、Worker は古い依頼を `failed`（`expired`）にして閉じる。

---

## 4. 音声入力の例外系（シーケンス図）

音声入力の途中で起きることを、場面ごとに小さな図に分けた。
どの場面でも、確認画面でタップするまで `POST /v1/requests` は送らない。
うまくいかなかったときは、理由を 1〜2 行で添えて idle 画面に戻る。再試行つきのエラー画面（error）には行かない。error 画面のタップは「依頼を送り直す」という意味で、この段階ではまだ依頼がないためである。

### 4-1. 録音・文字起こし・確認の途中でやめる

recording、transcribing、confirm のどの画面でも、2 回タップでやめられる。
グラスのアプリが背面に移ったとき（`FOREGROUND_EXIT_EVENT`）と、スマホ側の画面で設定を保存したときも、同じ処理でやめる。
どの場合も質問は送られず、認識済みの文は捨てる。マイクが開いていれば閉じる。

```mermaid
sequenceDiagram
  actor U as 利用者
  participant H as Even アプリ<br/>iPhone
  participant W as WebView<br/>apps/glasses
  participant R as Worker<br/>apps/relay

  Note over W: 画面は recording、transcribing、confirm のどれか
  alt 2 回タップ
    H->>W: DOUBLE_CLICK_EVENT
  else グラスのアプリが背面に移る
    H->>W: FOREGROUND_EXIT_EVENT
  else スマホ側の画面で設定を保存
    U->>W: 保存ボタン
  end
  Note over W: 進行中の音声入力を無効にする<br/>認識済みの文は捨てる
  opt マイクを閉じ終えていない
    W->>H: audioControl(false, Glasses)
    H-->>W: true
  end
  opt 文字起こしの通信中
    W--xR: POST /v1/transcriptions を中止する<br/>結果が返っても使わない
  end
  Note over W: 画面は idle。やめた理由を表示する
  Note over W,R: POST /v1/requests は送らない。保留も作らない
```

idle 画面に出る理由は、きっかけごとに決まっている。

| きっかけ | idle 画面に出る文 |
| --- | --- |
| recording で 2 回タップ | 録音をやめました |
| transcribing で 2 回タップ | 音声入力をやめました |
| confirm で 2 回タップ | 送信をやめました |
| グラスのアプリが背面に移った | アプリが背面に移ったため、音声入力をやめました |
| スマホ側の画面で設定を保存した | 設定を変更したため、音声入力をやめました |

補足:

- transcribing の途中でやめた場合、音声はすでに Worker に送られていることがある。Worker は何も保存しないので残らないが、音声が外に出ないわけではない。送られないのは、Bot への質問（`POST /v1/requests`）である。
- スマホの画面が消えただけでは、グラスからの音声入力は止めない。スマホはポケットに入っている前提で、状態はグラスに出ており、確認画面でタップするまで何も送らないためである。このとき止めるのは、スマホ側の検証画面（9 章）の録音だけである。スマホをロックした状態でも一往復できることは、実機で確かめた（2026-12-12）。
- 確認画面の 2 回タップで、送信されずに idle 画面へ戻ることは、実機で確かめた（2026-12-12）。リングでは、2 回タップの前に 1 回タップの通知は届かなかった。

### 4-2. 文字起こしが失敗する、または空で返る

文字にできなかったときも、理由を添えて idle 画面に戻る。
無音だけの録音は、無音の除去（`vad_filter`）が効いて空文字で返る。このときは Bot に何も送らない。
Worker は、モデルの呼び出しがすぐ失敗したときだけ、1 回やり直す。

```mermaid
sequenceDiagram
  participant W as WebView<br/>apps/glasses
  participant R as Worker<br/>apps/relay
  participant A as Workers AI<br/>Whisper

  Note over W: 画面は transcribing
  W->>R: POST /v1/transcriptions?vad=1

  alt 声が入っていない (無音など)
    R->>A: env.AI.run
    A-->>R: text は空文字
    R-->>W: 200<br/>text は空文字
    Note over W: idle「聞き取れませんでした」
  else モデルの呼び出しが失敗する
    R->>A: env.AI.run
    A--xR: エラー
    Note over R: 開始から 5 秒以内の失敗なら<br/>0.3 秒待って 1 回だけやり直す
    R->>A: env.AI.run (2 回目)
    A--xR: エラー
    R-->>W: 502<br/>error.code = transcription_failed
    Note over W: idle「文字起こしに失敗しました」
  else 端末トークンが違う
    R-->>W: 401<br/>error.code = unauthorized
    Note over W: idle「認証に失敗しました」
  else 応答が届かない (通信断、40 秒のタイムアウト)
    R--xW: 応答なし
    Note over W: idle「通信できませんでした」
  end
  Note over W,R: どの場合も error 画面にはならない<br/>POST /v1/requests は送らない
```

Worker を呼ぶ前に idle 画面へ戻る場合もある。理由の一覧は次のとおり。

| 段階 | 起きたこと | idle 画面に出る文 |
| --- | --- | --- |
| 録音の開始 | 「録音中」の画面を表示できなかった（マイクは開かない） | 画面を更新できなかったため 録音を始めませんでした |
| 録音の開始 | スマホ側の検証画面がマイクを使っている | スマホ側でマイクを使用中です |
| 録音の開始 | マイクを開けなかった | マイクを開始できませんでした |
| 録音の停止 | 録音が残っていなかった | 録音できませんでした |
| 録音の停止 | 音声のイベントが 1 件も届かなかった | 音声が届きませんでした |
| 録音の停止 | 0.3 秒ぶん未満だった（Worker は呼ばない） | 短すぎました（続けて「押している間に話してください」か「もう一度話してください」） |
| 文字起こし | 結果が空文字だった | 聞き取れませんでした |
| 文字起こし | 401 | 認証に失敗しました スマホ側で端末トークンを確認してください |
| 文字起こし | 通信できない、40 秒のタイムアウト | 通信できませんでした |
| 文字起こし | そのほかのエラー（400、413、429、502、504 など） | 文字起こしに失敗しました |

無音の除去は、完全な無音には効くが、周囲の雑音を声として通すことがある。そのときは定型文のような誤った文が返ることがあるので、送る前に文を見せる確認画面を置いている。

### 4-3. マイクを閉じた確認が取れない

マイクを閉じる要求（`audioControl(false)`）に、ホストが成功を返さないことがある。
`recorder.ts` は、閉じた結果を `host`、`quiet`、`streaming` の 3 つに分ける。
「閉じた」と扱うのは、ホストが成功を返した `host` だけである。音声が届いていないだけ（`quiet`）では、閉じた証拠にしない。

```mermaid
sequenceDiagram
  participant G as G2 グラス
  participant H as Even アプリ<br/>iPhone
  participant W as WebView<br/>apps/glasses

  loop 最大 3 回
    W->>H: audioControl(false, Glasses)
    alt ホストが成功を返す
      H-->>W: true
      Note over W: 結果は host。ここで終わる
    else 成功が返らない
      H-->>W: false、または例外
      Note over W: 0.5 秒待つ
      alt 直近の 0.3 秒に音声が届いていない
        Note over W: 結果は quiet。ここで終わる
      else 音声がまだ届いている
        G->>H: マイクの音声
        H->>W: audioEvent.audioPcm
        Note over W: もう一度頼む
      end
    end
  end
  Note over W: 3 回とも音声が届き続けたら、結果は streaming
  Note over G,W: streaming のときだけ、グラスのヘッダーに「⚠マイク未停止」を出す
```

| 結果 | 意味 | グラスの表示 | そのあとの扱い |
| --- | --- | --- | --- |
| `host` | ホストが成功を返した | なし | 閉じたと扱う |
| `quiet` | 成功は返らないが、音声は届いていない | なし。スマホ側の画面の「グラスの状態」には「マイク停止: 未確認」と出る | 「開いているかもしれない」と覚えておく。次の録音の開始前、アプリの終了時、録音していないのに音声が届いたときに、閉じ直す |
| `streaming` | 3 回頼んでも音声が届き続けている | どの画面でも、ヘッダーに「⚠マイク未停止」。文字起こしに進めず idle 画面に戻ったときは、本文にも「⚠ マイクを閉じられませんでした アプリを開き直してください」 | 警告は、次の停止で `host` か `quiet` が返ったとき、または次の録音を開始できたときに消える |

補足:

- 警告を出すかどうかは、音声入力をやめたかどうかと関係なく決める。マイクが閉じたかどうかは端末についての事実なので、やめた直後でもグラスに出す。
- 次の録音は、前のマイクを閉じ直してから開く。閉じ直しても音声が届き続ける場合は開かず、idle 画面に「マイクを開始できませんでした」と出す。
- 実機のホストは、測った範囲では毎回成功を返した（`host`、2026-12-12）。シミュレーターは、音声が止まっていても成功を返さない（`quiet` になる）。

### 4-4. 確認画面から録り直す

確認画面の文が違っていたら、送らずに録り直せる。方法は 2 つある。
1 つは、スワイプで「録り直し」を選んでタップする方法である。
もう 1 つは長押しで、どちらが選ばれていても録り直しになり、押している間が次の録音になる。

```mermaid
sequenceDiagram
  actor U as 利用者
  participant W as WebView<br/>apps/glasses
  participant H as Even アプリ<br/>iPhone

  Note over W: 画面は confirm。最初の選択は「送信」
  alt スワイプで選んでタップ
    U->>W: 上または下にスワイプ
    Note over W: 選択が「録り直し」に変わる
    U->>W: タップ
    Note over W: リングのタップはすぐ確定する<br/>それ以外のタップは 0.8 秒待ってから確定する
  else 長押し
    U->>W: 長押し
    Note over W: 選択に関係なく録り直す
  end
  Note over W: 認識済みの文を捨てる。画面は recording
  W->>H: rebuildPageContainer
  H-->>W: true (描画できた)
  W->>H: audioControl(true, Glasses)
  Note over W,H: 以降は 2 章の図と同じ<br/>タップで始めた録音はタップで終わる<br/>長押しで始めた録音は、指を離すかタップで終わる
```

確認画面のタップは、送信でも録り直しでも同じ決め方をする。

- 入力元がリングのタップは、届いた時点で確定する。
- 入力元がリング以外（グラスのつる）のタップと、入力元が付いていないタップは、0.8 秒待つ。その間に 2 回タップも長押しも届かなければ確定する。待っている間のスワイプは無視する。
- 待つ理由は、指を置いた時点でまず 1 回タップと通知し、2 回タップや長押しをあとから通知する機種があるかもしれないためである。リングでは、そうならないことを実機で確かめた（2026-12-12）。グラスのつるはまだ測っていないので、待ち時間を残している。

長押しでの録り直しには注意がある。実機の記録では、確認画面で長押しと判定された 208 ミリ秒後に指を離していて、その録音は「短すぎました」で捨てられた。元の文も残らない。録り直すときは、押したまま話す必要がある。

---

## 5. 依頼と回答の例外系（シーケンス図）

質問を送ったあとで、うまくいかない場合の動きを、場面ごとに小さな図に分けた。
どの場面でも、判定の最後のよりどころは D1 の制約と行の状態である。WebView 側のガードは無駄な通信を減らすためのものと考えるとわかりやすい。

### 5-1. 同じ `client_request_id` で送り直す（冪等）

WebView は送信の前に `client_request_id` を保留として保存する。
応答を受け取れなかったときは、同じ `client_request_id` と同じ `text` で送り直す。
D1 には `(owner_id, client_request_id)` の UNIQUE 制約があるので、2 回目の INSERT は失敗する。
Worker は既存の行をそのまま 200 で返し、Webhook は呼ばないので、Bot に同じ質問が 2 回届くことはない。

```mermaid
sequenceDiagram
  participant W as WebView<br/>apps/glasses
  participant R as Worker<br/>apps/relay
  participant D as D1
  participant K as ルーチンの Webhook

  Note over W: 保留を保存<br/>client_request_id = K1, request_id なし
  W->>R: POST /v1/requests<br/>client_request_id = K1
  R->>D: INSERT (status = accepted)
  R->>K: POST (Webhook を 1 回だけ呼ぶ)
  K-->>R: 2xx
  R--xW: 202 が届かない<br/>(通信断、10 秒のタイムアウト、アプリ終了など)
  Note over W: エラー画面でタップ、またはアプリを開き直す<br/>保留に request_id がないので同じ K1 で送り直す
  W->>R: POST /v1/requests<br/>client_request_id = K1 (text も同じ)
  R->>D: INSERT
  D-->>R: UNIQUE (owner_id, client_request_id) 違反
  R->>D: SELECT (owner_id と client_request_id で検索)
  D-->>R: 既存の行
  R-->>W: 200<br/>既存の request_id と現在の status
  Note over R,K: 新しい Webhook 送信はしない
  Note over W: 保留に request_id を追記し、<br/>status に応じて waiting か answer へ
```

グラスの連打だけでは、この再送は起きない。新しい質問の送信が始まるのは confirm 画面でのタップ（入力方法が `fixed` のときは idle 画面でのタップ）だけで、sending 中の入力はすべて無視される。confirm での 2 回タップは「やめる」、idle での 2 回タップは「終了」の操作である。

エラー画面で 2 回タップして idle に戻ったときの扱いは、入力方法で違う。`voice` では、その質問をあきらめたものとして保留を消すので、次のタップは新しい録音になる。`fixed` では保留を残すので、次のタップは同じ `client_request_id` で送り直す。

### 5-2. 未完了の依頼があるのに、もう 1 件送る（409）

同時に進められる依頼は 1 件だけである。
D1 の部分 UNIQUE インデックス `uq_requests_one_active` が、未完了の status（`accepted` / `processing` / `awaiting_approval` / `delivery_unknown`）の行を 1 件に制限している。
グラスは waiting 中に新しい依頼を出せないので、409 が起きるのは別の場面である。
たとえば PC の curl から出した依頼が残っているとき、または WebView が保留の情報を失ったときに起きる。

```mermaid
sequenceDiagram
  participant P as 別のクライアント<br/>(PC の curl など)
  participant W as WebView<br/>apps/glasses
  participant R as Worker<br/>apps/relay
  participant D as D1

  P->>R: POST /v1/requests<br/>client_request_id = A
  R->>D: INSERT (status = accepted)
  R-->>P: 202<br/>status = accepted
  Note over D: 依頼 A が未完了のまま残っている

  W->>R: POST /v1/requests<br/>client_request_id = B
  R->>D: INSERT
  D-->>R: UNIQUE 違反 (uq_requests_one_active)
  R->>D: SELECT (client_request_id = B で検索)
  D-->>R: 該当なし
  R-->>W: 409<br/>error.code = request_in_flight
  Note over W: 保留を消してエラー画面<br/>「前の依頼がまだ処理中です」<br/>タップで新しい client_request_id を作って再送

  P->>R: POST /v1/requests/{id}/abandon (依頼 A)
  R->>D: UPDATE status = failed, error_code = abandoned
  R-->>P: 200
  Note over D: 枠が空く。次の POST は 202 になる
```

未完了の行は、回答が届く（`completed`）か、中断する（`failed`）まで枠を占める。結果トークンの期限（2 時間）が切れた未完了の行は、次の `POST /v1/requests` が枠にぶつかったときに、Worker が `failed`（`error_code` は `expired`）に変える。そのときは 409 にならず、新しい依頼がそのまま受け付けられる。
グラスは 409 の原因になった依頼の `request_id` を知らないので、自分では中断できない。PC から中断を呼ぶか、回答が届くのを待つか、結果トークンの期限が切れるのを待つことになる。

### 5-3. 中断したあとに、遅れて回答が届く

waiting 画面で 2 回タップすると中断になる。
中断は Worker 側の枠を空けるだけで、Bot の処理は止まらない。
そのため、中断のあとで Bot が回答を POST してくることがある。
Worker はこの回答を捨てずに保存し、行は `failed` から `completed` に変わる。

```mermaid
sequenceDiagram
  actor U as 利用者
  participant W as WebView<br/>apps/glasses
  participant R as Worker<br/>apps/relay
  participant D as D1
  participant B as オギコ<br/>Bot

  Note over W,B: 依頼は送信済みで、Bot は処理中 (status = accepted)
  U->>W: 2 回タップ (waiting 画面)
  Note over W: ポーリングを止める
  W->>R: POST /v1/requests/{id}/abandon<br/>Authorization Bearer 端末トークン
  R->>D: UPDATE status = failed, error_code = abandoned
  R-->>W: 200<br/>status = failed, error = abandoned
  Note over W: 保留を消す。画面は idle<br/>次の依頼を出せる

  Note over B: Bot には中断が伝わらない。処理を続ける
  B->>R: POST /v1/bot-results<br/>Authorization Bearer result_token<br/>本文 request_id, answer
  R->>D: UPDATE<br/>answer, status = completed, error_code = NULL
  R-->>B: 200<br/>ok = true
  Note over W: この回答は表示されない (保留がもうない)
```

WebView は中断の時点で保留を消して idle に戻っているので、この回答はグラスには表示されない。D1 に残るだけである。別の行なので、次の依頼にも影響しない。

中断の通信自体が失敗した場合は、保留を残したままエラー画面になる。タップで同じ依頼の確認（`GET`）に戻れる。

### 5-4. Webhook の送信に失敗する（`failed` と `delivery_unknown`）

Worker は Webhook の失敗を、「確実に届いていない」と「届いたかどうかわからない」の 2 種類に分けて記録する。
前者は `failed` になり、枠がすぐ空く。
後者は `delivery_unknown` になり、Bot が動いている可能性があるので枠を空けず、自動の再送もしない。

```mermaid
sequenceDiagram
  participant W as WebView<br/>apps/glasses
  participant R as Worker<br/>apps/relay
  participant D as D1
  participant K as ルーチンの Webhook

  W->>R: POST /v1/requests
  R->>D: INSERT (status = accepted)
  R->>K: POST (Webhook)

  alt 確実に届いていない (2xx 以外で 500 未満、URL 未設定など)
    K-->>R: 4xx
    R->>D: UPDATE status = failed, error_code = dispatch_failed
    R-->>W: 202<br/>status = failed, error = dispatch_failed
    Note over W: 保留を消してエラー画面 (再試行なし)<br/>「Botへの送信に失敗しました」<br/>2 回タップで idle に戻る
  else 届いたかどうか不明 (接続エラー、5xx)
    K--xR: 応答なし、または 5xx
    R->>D: UPDATE status = delivery_unknown, error_code = dispatch_failed
    R-->>W: 202<br/>status = delivery_unknown, error = dispatch_failed
    Note over W: waiting 画面のままポーリングを続ける<br/>「送信結果が確認できません」
    Note over R,K: 自動では再送しない<br/>回答が届けば completed、利用者が中断すれば failed
  end
```

どちらの場合も `POST /v1/requests` の HTTP ステータスは 202 のままで、違いは本文の `status` に出る。

### 5-5. 結果トークンの期限切れと使い回し

Bot が回答を届けるときの認証は、依頼ごとに発行する `result_token` で、期限は発行から 7200 秒（2 時間、`RESULT_TOKEN_TTL_SECONDS`）である。
同じトークンでの 2 回目の POST は、内容で扱いが分かれる。
同じ回答なら何も変えずに 200 を返し、違う回答なら 409 で拒否する。
期限を過ぎると、同じ回答の再送でも 401 になる。

```mermaid
sequenceDiagram
  participant B as オギコ<br/>Bot
  participant R as Worker<br/>apps/relay
  participant D as D1

  B->>R: POST /v1/bot-results<br/>Bearer result_token, 本文 request_id, answer
  R->>D: SELECT (id と result_token_hash)
  R->>D: UPDATE answer, status = completed
  R-->>B: 200<br/>ok = true

  Note over B,R: 同じトークンで同じ回答をもう一度送る
  B->>R: POST /v1/bot-results (同じ answer)
  R->>D: SELECT
  R-->>B: 200<br/>ok = true, duplicate = true
  Note over D: 書き込みなし

  Note over B,R: 同じトークンで違う回答を送る
  B->>R: POST /v1/bot-results (違う answer)
  R->>D: SELECT
  R-->>B: 409<br/>error.code = result_already_stored
  Note over D: 書き込みなし

  Note over B,R: result_token_expires_at を過ぎたあと
  B->>R: POST /v1/bot-results
  R->>D: SELECT
  R-->>B: 401<br/>error.code = unauthorized
  Note over D: 書き込みなし。status も変わらない

  Note over B,R: トークンなし、値が違う、別の依頼のトークン
  B->>R: POST /v1/bot-results
  R-->>B: 401<br/>error.code = unauthorized
```

同じ回答を 200 で受けるのは、Bot の再送を想定しているためである（ルーチンの指示では、失敗時に 1 回だけ再送する）。最初に保存した回答は上書きされない。
期限の確認は、重複の確認より先に行う。

期限が切れた時点では、行の status は変わらない。回答が届かないまま期限を過ぎた依頼は、未完了のまま残る。次に新しい依頼が届いたときに、Worker がその行を `failed`（`error_code` は `expired`）に変え、枠が空く（5-2）。

### 5-6. 待機中にアプリを開き直す（保留の復元）

WebView は作り直されることがある。
そこで保留（`client_request_id`、`request_id`、`text`、開始時刻）を、ホストのストレージと WebView の localStorage の両方に保存し、読むときは新しい方を使う。
起動時に保留があり `request_id` もわかっていれば、送り直さずに `GET` で状態を取り直す。
Bot に同じ質問をもう一度送ることはない。

```mermaid
sequenceDiagram
  actor U as 利用者
  participant H as Even アプリ<br/>iPhone
  participant W as WebView<br/>apps/glasses
  participant R as Worker<br/>apps/relay
  participant D as D1

  Note over W: waiting 中。保留は保存済み<br/>(client_request_id, request_id, 開始時刻)
  U->>H: アプリを閉じる
  Note over W: WebView が破棄される。ポーリングも止まる
  U->>H: アプリを開き直す
  H->>W: WebView を作り直す
  W->>H: 保留を読む (ホストのストレージ)
  Note over W: localStorage の値と比べ、新しい方を使う<br/>request_id があるので waiting 画面から始める<br/>POST /v1/requests は送らない
  W->>R: GET /v1/requests/{id} (すぐに 1 回)
  R->>D: SELECT
  alt 回答が届いていた
    R-->>W: 200<br/>status = completed, answer
    Note over W: 画面は answer
  else まだ未完了
    R-->>W: 200<br/>status = accepted
    Note over W: ポーリングを再開<br/>間隔と 120 秒の上限は最初の開始時刻から数える
  else 中断済み、または送信失敗
    R-->>W: 200<br/>status = failed
    Note over W: 保留を消してエラー画面
  else 依頼が存在しない
    R-->>W: 404<br/>error.code = not_found
    Note over W: 保留を消して「依頼が見つかりません」
  end
```

回答を表示したあとも、利用者がタップか長押しで次の質問に進むまで保留は残す。だから回答画面で閉じても、開き直せば同じ回答が出る。

保留に `request_id` がない場合（`POST` の応答を受け取る前に閉じた場合）は、起動時に 5-1 の送り直しを自動で行う。
アプリが前面に戻っただけのとき（`FOREGROUND_ENTER_EVENT`）は、waiting 中ならすぐに 1 回 `GET` する。

保存して復元するのは、送ると決めた質問だけである。録音、文字起こし、確認の途中の状態は保存しない。確認画面でタップする前に WebView が作り直されると、認識済みの文は消え、idle 画面から始まる。

---

## 6. 状態遷移図

### 6-1. D1 の `status`（依頼の状態）

`requests` テーブルの 1 行が 1 件の依頼で、`status` 列に状態が入る。
コードと DDL には 6 つの値が定義されていて、実際に書き込まれるのは `awaiting_approval` を除く 5 つである。
`processing` は、Bot が途中経過（`POST /v1/bot-progress`）を送ったときに入る。別の Bot に確認するような、時間のかかる質問のときである。
Webhook が成功しても status は `accepted` のまま変わらない。

```mermaid
stateDiagram-v2
  direction LR
  state "processing<br/>(Bot の途中経過で入る)" as processing
  state "awaiting_approval<br/>(定義のみ。書き込むコードなし)" as awaiting_approval

  [*] --> accepted: POST /v1/requests で INSERT
  accepted --> accepted: Webhook が 2xx (external_run_ref だけ更新)
  accepted --> processing: POST /v1/bot-progress (有効な result_token)
  delivery_unknown --> processing: POST /v1/bot-progress (error_code を消す)
  accepted --> completed: POST /v1/bot-results (有効な result_token)
  processing --> completed: POST /v1/bot-results (有効な result_token)
  accepted --> failed: Webhook が確実に不達 (error_code = dispatch_failed)
  accepted --> delivery_unknown: Webhook が届いたか不明 (error_code = dispatch_failed)
  accepted --> failed: abandon (error_code = abandoned) / 期限切れ後の次の依頼 (expired)
  processing --> failed: abandon (error_code = abandoned) / 期限切れ後の次の依頼 (expired)
  delivery_unknown --> completed: POST /v1/bot-results (有効な result_token)
  delivery_unknown --> failed: abandon (error_code = abandoned) / 期限切れ後の次の依頼 (expired)
  failed --> completed: 遅れて届いた回答 (result_token が期限内)
  completed --> [*]
```

読み方の補足:

- Bot が承認待ちや安全チェックで止まっても、Worker には通知が来ない（`docs/phase0-report.md`）。そのため `awaiting_approval` を書き込む場面がまだない。
- 未完了として枠を占めるのは `accepted`、`processing`、`delivery_unknown`（定義上は `awaiting_approval` も含む）。`completed` と `failed` になると次の依頼を出せる。
- 途中経過で `processing` に変わるのは、`accepted` と `delivery_unknown` の行だけである。`completed` と `failed` の行は、途中経過では動かない（409 で断る）。
- `completed` からはどこにも動かない。回答は一度保存したら上書きしない。
- `failed` から `completed` への遷移は、回答を保存する UPDATE が status を条件にしていないために起きる。条件はトークンの一致、期限内、回答が未受信の 3 つである。
- 時間の経過だけで status が変わることはない。120 秒の待ち時間超過は、D1 に何も書かない。結果トークンの期限が切れた未完了の行も、そのまま残る。その行は、次に新しい依頼（`POST /v1/requests`）が枠にぶつかったときに、`failed`（`error_code` は `expired`）に変わる。図の「期限切れ後の次の依頼」がこれである。

### 6-2. グラスの画面状態

グラスの画面は 9 種類で、WebView の中の状態機械（`apps/glasses/src/glasses/state.ts` と `app.ts`）が切り替える。
入力は次の 6 つである。図と表では、コードの中の名前で書く。

| 入力 | 操作 | SDK のイベント |
| --- | --- | --- |
| click | タップ | `CLICK_EVENT` |
| double | 2 回タップ | `DOUBLE_CLICK_EVENT` |
| up | 上スワイプ | `SCROLL_TOP_EVENT` |
| down | 下スワイプ | `SCROLL_BOTTOM_EVENT` |
| hold | 長押しの開始 | `LONG_PRESS_EVENT` |
| release | 長押しの解除 | `LONG_PRESS_RELEASE_EVENT` |

これに、マイクと文字起こしの結果、Worker からの応答、スマホ側の画面での設定保存が加わる。
1 枚に描くと読めないので、図を 2 つに分けた。どちらも入力方法が `voice` の場合で、ラベルは短くしてある。正確な条件は図の下の表を見てほしい。

図 A は、idle 画面から送信を決めるまでの部分である。
recording、transcribing、confirm のどこからでも、やめれば idle に戻る。
answer と sending は図 B の画面で、つながる先だけを描いた。

```mermaid
stateDiagram-v2
  direction TB
  state "answer<br/>(図 B)" as answer
  state "sending<br/>(図 B へ)" as sending

  idle --> recording: click / hold
  answer --> recording: hold
  recording --> transcribing: click / release / 30 秒
  recording --> idle: double / 背面 / 開始の失敗
  transcribing --> confirm: 文が返った
  transcribing --> idle: 空 / 失敗 / double / 背面
  confirm --> confirm: up / down (選択)
  confirm --> sending: click (送信を選択中)
  confirm --> recording: hold / click (録り直しを選択中)
  confirm --> idle: double / 背面
```

図 B は、起動してから、依頼を送り、回答を読むまでの部分である。
音声入力の 3 画面（図 A）は、1 つの箱にまとめた。
unconfigured、idle、answer での double は、アプリの終了を求める操作である。線が増えるので図には描かず、表に書いた。

```mermaid
stateDiagram-v2
  direction LR
  state "音声入力 (図 A)<br/>recording, transcribing, confirm" as voice

  [*] --> unconfigured: 起動 (未設定)
  [*] --> idle: 起動 (保留なし)
  [*] --> waiting: 起動 (保留あり)

  unconfigured --> idle: 設定を保存
  idle --> voice: click / hold
  voice --> idle: やめる / 失敗
  voice --> sending: confirm で click
  idle --> sending: click (未送信の保留あり)
  sending --> waiting: 応答が未完了
  sending --> answer: 応答が completed
  sending --> error: 送信の失敗

  waiting --> waiting: ポーリング
  waiting --> answer: completed を取得
  waiting --> error: 失敗を取得
  waiting --> idle: double (中断)

  answer --> answer: up / down
  answer --> idle: click
  answer --> voice: hold

  error --> waiting: click (依頼あり)
  error --> sending: click (依頼なし)
  error --> idle: double (戻る)
```

図 A の遷移:

| 遷移 | きっかけ | 条件と動作 |
| --- | --- | --- |
| idle → recording | click、hold | 入力方法が `voice` で、`request_id` のない保留が残っていないとき。「録音中」の画面を描き終えてから、マイクを開く |
| answer → recording | hold | 保留を消し、idle を経てすぐ録音を始める。次の質問を長押し 1 回で始められる |
| recording → transcribing | click、release、30 秒の上限、31 秒の期限 | release で止まるのは、hold で始めた録音と、録音中に hold が届いた録音だけ。hold と release の入力元が両方わかっていて違うときは、止めない。マイクを開いている途中に届いた停止は覚えておき、開き終わってから止める |
| recording → idle | double、背面への移動、設定の保存、開始の失敗 | 何も送らず、マイクを閉じる。開始の失敗は、「録音中」の画面を表示できなかった、マイクを開けなかった、スマホ側の検証画面がマイクを使っている、のどれか（4-1、4-2） |
| transcribing → confirm | Worker の応答 | `text` が空でない。2000 文字までに切り詰める。最初の選択は「送信」 |
| transcribing → idle | 録音の結果、Worker の応答、double、背面への移動、設定の保存 | 音声が届かなかった、0.3 秒ぶん未満だった、`text` が空だった、文字起こしに失敗した、のどれか。理由を idle 画面に出す（4-2） |
| confirm → confirm | up、down | 選択を「送信」と「録り直し」の間で切り替える。タップの確定を待っている間は無視する |
| confirm → sending | click | 「送信」を選択中。リングのタップはすぐ確定し、それ以外は 0.8 秒待つ（4-4）。保留を保存してから `POST /v1/requests` を送る |
| confirm → recording | hold、または「録り直し」を選択中の click | 認識済みの文を捨てて、録音し直す（4-4） |
| confirm → idle | double、背面への移動、設定の保存 | 認識済みの文を捨てる。何も送らない |

図 B の遷移:

| 遷移 | きっかけ | 条件と動作 |
| --- | --- | --- |
| 起動 → unconfigured | アプリの起動 | 接続先の URL か端末トークンが未設定 |
| 起動 → idle | アプリの起動 | 設定済みで、保留に `request_id` がない。`request_id` のない保留が残っていれば、同じ `client_request_id` ですぐ送り直す（5-1） |
| 起動 → waiting | アプリの起動 | 保留に `request_id` がある。すぐ `GET` する（5-6） |
| unconfigured → idle | スマホ側の画面で設定を保存 | 保留に `request_id` があれば、idle ではなく waiting になる |
| idle → 音声入力 | click、hold | 図 A の idle → recording |
| 音声入力 → idle | やめる、失敗 | 図 A の recording / transcribing / confirm → idle |
| 音声入力 → sending | confirm 画面で click | 図 A の confirm → sending |
| idle → sending | click | `request_id` のない保留が残っているときだけ。録音はせず、その質問を同じ `client_request_id` で送り直す。このときの hold は何もしない |
| sending → waiting | Worker の応答 | 202 または 200 で、`status` が未完了（`accepted`、`delivery_unknown` など） |
| sending → answer | Worker の応答 | `status` が `completed`（送り直しで、完了済みの依頼が返ったとき） |
| sending → error | Worker の応答、または通信の失敗 | 401、409、通信できない（10 秒のタイムアウトを含む）、そのほかの HTTP エラー、`status` が `failed` |
| waiting → waiting | ポーリングの結果、click、up、down | `status` が未完了のまま。通信の一時的な失敗でも waiting に留まる。Bot の途中経過（`progress`）が届いたら、待機画面にそれを表示する。up と down は、途中経過が 2 ページ以上あるときのページ送り。自動の確認が止まったあとの click は 1 回だけ再確認する（3-1） |
| waiting → answer | ポーリングの結果 | `status` が `completed` |
| waiting → error | ポーリングの結果、または double | `status` が `failed`、401、404、そのほかの HTTP エラー。double を受けたが中断を送れなかったときも error になる |
| waiting → idle | double | `POST /v1/requests/{id}/abandon` が成功。保留を消す |
| answer → answer | up、down | ページ送り |
| answer → idle | click | 保留を消して、新しい質問を出せる状態に戻る |
| answer → 音声入力 | hold | 図 A の answer → recording |
| error → waiting | click、または double | click は、再試行できるエラーで `request_id` がわかっているとき。double は、保留に同じ `request_id` が残っているとき。どちらも `GET` で確認し直す |
| error → sending | click | 再試行できるエラーで `request_id` がないとき。error 画面が覚えている質問の文を、idle を経てすぐ送り直す |
| error → idle | double | 再開できる依頼が残っていないとき。`request_id` のない保留が残っていれば消す。次の click は新しい録音になる |
| unconfigured / idle / answer → 終了（図には描いていない） | double | アプリの終了を求める（`shutDownPageContainer(1)`）。実機の記録では、answer 画面での double のあとに、前面に戻った通知（ENTER）と背面に移った通知（EXIT）が続けて届いた（2026-12-12） |

各画面でグラスに出る文字（`voice` の場合）:

| 画面 | ヘッダー | 本文 | フッター |
| --- | --- | --- | --- |
| unconfigured | Bot Relay 未設定 | スマホ側の画面で接続先と端末トークンを設定してください | 2回タップ: 終了 |
| idle | Bot Relay | 長押ししている間、またはタップして質問を話してください（直前の音声入力をやめた理由があれば、その上に出す） | 長押し/タップ: 録音 2回: 終了 |
| recording | Bot Relay 録音中 | 録音中… 話してください。終わったら指を離す、またはタップ（最長30秒） | 離す/タップ: 完了 2回: やめる |
| transcribing | Bot Relay 文字起こし中 | 文字にしています… | 2回タップ: やめる |
| confirm | Bot Relay 確認 | 認識した文（6 行まで。入りきらない分は「…」で省くが、送るのは全文）と、選択肢「送信」「録り直し」 | スワイプ: 選択 タップ: 決定 2回: やめる |
| sending | Bot Relay 送信中 | 送信しています… | なし |
| waiting（途中経過なし） | Bot Relay 送信済み（`delivery_unknown` のときは「送信結果不明」、120 秒を過ぎると「時間超過」） | Botに送信しました、回答を待っています… と経過秒数 | 2回タップ: 中断（時間超過のあとは、タップ: 再確認 2回: 中断） |
| waiting（途中経過あり） | 途中経過 とページ番号（例: 途中経過 1/2。10 分を過ぎると「時間超過」が付く） | 【状況の文】、空行、途中の回答（8 行ごとのページ） | スワイプ: ページ 2回タップ: 中断（1 ページだけのときは 2回タップ: 中断。時間超過のあとは、タップ: 再確認 2回: 中断） |
| answer | 回答 とページ番号（例: 回答 1/3） | 回答（8 行ごとのページ） | スワイプ:ページ 長押し/タップ:新規 2回:終了 |
| error | Bot Relay エラー | エラーの内容 | タップ: 再試行 2回: 戻る（再試行できないときは、2回タップ: 戻る） |

読み方の補足:

- sending 中は入力をすべて無視する。waiting 中の click は、自動の確認が止まったあとだけ「再確認」として効く。
- hold が効くのは idle、recording、confirm、answer の 4 つ。release が効くのは recording だけである。
- 文字起こしの失敗では error 画面にならない。error 画面になるのは、`POST /v1/requests` を送ったあとの失敗だけである。
- recording 中は画面を書き換えない。そのため「録音中」の画面には経過秒数を出していない。
- unconfigured への遷移は図に描いていないが、どの画面からでも起きる。設定を保存したとき、またはアプリが前面に戻ったときに、設定が欠けていれば unconfigured になる。進行中の音声入力は捨てる。
- アプリが前面に戻ったとき、recording 中なら時計を見て、31 秒を過ぎていれば録音を止めて文字起こしへ進む。背面ではタイマーが止まることがあるためである。
- error 画面には「再試行できるもの」と「できないもの」がある。`status` が `failed` の場合と 404 の場合は再試行できず、double で戻るだけになる。
- 途中経過のない waiting は 120 秒、途中経過のある waiting は最新の途中経過から 10 分を過ぎると、ヘッダーに「時間超過」が出て、自動のポーリングが止まる。画面の種類は waiting のままである。一度止まると、新しい途中経過が届くまで自動では再開しない。
- Worker の応答に入る `progress`（Bot の途中経過）は、waiting 画面に表示する。新しいかどうかは `seq` で判定する（3-1）。図 B では、waiting から waiting への線に含まれる。
- マイクを閉じられなかったときは、どの画面でもヘッダーの末尾に「⚠マイク未停止」が付く（4-3）。

入力方法が `fixed`（固定文）のときの違い:

- recording、transcribing、confirm の 3 画面には入らない。図 A の遷移は起きない。
- idle 画面の click は、スマホ側の画面で設定した固定文をすぐ送る（idle → sending）。確認画面は挟まない。
- hold と release は、どの画面でも何もしない。
- error 画面から double で idle に戻ったとき、`request_id` のない保留を消さない。次の click は、同じ `client_request_id` で同じ文を送り直す。
- idle 画面の本文は「タップで送信:」と固定文になる。フッターは、idle が「タップ: 送信 2回タップ: 終了」、answer が「スワイプ: ページ タップ: 新規 2回: 終了」になる。

---

## 7. どのタイミングで D1 に書き込まれるか

D1 への書き込みは 8 種類ある。きっかけは、WebView からの HTTP リクエストが 2 つ（依頼の作成と中断）、Bot からの HTTP リクエストが 2 つ（回答と途中経過）である。途中経過は、1 回の処理で 2 つの書き込みをまとめて行う。残りの 3 つは、依頼の作成の処理の中で起きる。Webhook の結果の記録が 2 つ、期限切れの依頼の片付けが 1 つである。
Worker が自分から定期的に動くことはない。cron もキューもなく、すべての書き込みは誰かの HTTP リクエストの処理中に起きる。
文字起こし（`POST /v1/transcriptions`）と比較（`POST /v1/transcriptions/compare`）は、D1 に何も書き込まない。どちらの処理も D1 のバインディング（`DB`）を使っていない。

| # | きっかけ（誰が） | エンドポイント | SQL の内容 | 書き込み後の status |
| --- | --- | --- | --- | --- |
| 1 | 利用者が confirm 画面でタップして送信を決めた（WebView が送信。入力方法が `fixed` のときは idle 画面でタップ） | `POST /v1/requests` | `INSERT` 1 行。質問の `text`（確認した文）、`result_token_hash`、`result_token_expires_at` を含む | `accepted` |
| 2 | Webhook が 2xx を返した（Worker 自身） | 同じ `POST /v1/requests` の処理の中 | `UPDATE external_run_ref`（Webhook 応答の `x-request-id`。なければ NULL のまま） | `accepted` のまま |
| 3 | Webhook の送信が失敗した（Worker 自身） | 同じ `POST /v1/requests` の処理の中 | `UPDATE status, error_code = 'dispatch_failed'`。対象は `accepted` で回答が未受信の行だけ | `failed` または `delivery_unknown` |
| 4 | 利用者が waiting 画面で 2 回タップ（WebView が送信） | `POST /v1/requests/{id}/abandon` | `UPDATE status = 'failed', error_code = 'abandoned'`。対象は未完了の行だけ | `failed` |
| 5 | Bot が回答を POST | `POST /v1/bot-results` | `UPDATE answer, status = 'completed', error_code = NULL, result_received_at`。条件はトークンのハッシュ一致、期限内、回答が未受信 | `completed` |
| 6 | Bot が途中経過を POST（Bot 側のルーチンは未対応） | `POST /v1/bot-progress`（`POST /v1/bot-results` に `status` = `progress` を付けた場合も同じ） | `request_updates` テーブルに `INSERT` 1 行（`seq`、`message`、`partial_answer`）。条件はトークンのハッシュ一致、期限内、回答が未受信、status が `accepted` / `processing` / `delivery_unknown` のどれか、50 件未満、直前と同じ内容でない | この書き込みでは変わらない |
| 7 | 6 と同じ POST（同じバッチの中） | 同じ処理の中 | `UPDATE status = 'processing', error_code = NULL`。対象は、6 の INSERT ができた依頼のうち `accepted` か `delivery_unknown` の行だけ | `processing` |
| 8 | 新しい依頼が、期限切れの未完了の依頼に枠をふさがれていた（Worker 自身） | 同じ `POST /v1/requests` の処理の中。1 の INSERT が UNIQUE 制約で失敗したあと | `UPDATE status = 'failed', error_code = 'expired'`。対象は、未完了で、回答が未受信で、結果トークンの期限が切れた行。変わった行があれば、1 の INSERT をもう一度だけ試す | `failed` |

書き込まないもの:

- `POST /v1/transcriptions`（文字起こし）と `POST /v1/transcriptions/compare`（比較）。音声も認識結果も、どのテーブルにも入らない。認識した文が D1 に入るのは、利用者が確認して `POST /v1/requests` で送ったときだけである。
- `GET /v1/requests/{id}`（ポーリング）、`GET /v1/whoami`（接続テスト）、`GET /healthz`。読むだけである。
- 同じ `client_request_id` での再送（200）と、枠がふさがっているときの 409。INSERT は試みるが、UNIQUE 制約で失敗して何も残らない。409 になるのは、枠をふさいでいる依頼の期限が切れていないときで、8 の UPDATE は 0 行になる。
- `POST /v1/bot-results` のうち、同じ回答の再送（200, `duplicate`）、違う回答（409）、認証の失敗（401）。
- `POST /v1/bot-progress` のうち、直前と同じ内容の再送（200, `duplicate`）、回答の保存後や中断後に届いたもの（409）、50 件を超えたもの（409）、認証の失敗（401）。
- すでに完了または失敗している依頼への中断。UPDATE の対象が 0 行になり、現在の行をそのまま返す。

---

## 8. 認証の3層

通信の区間ごとに、別々の秘密で認証している。3 つとも HTTP の `Authorization: Bearer ...` ヘッダーで送り、Cookie は使わない。
文字起こしの 2 つのエンドポイント（`/v1/transcriptions` と `/v1/transcriptions/compare`）も、ほかのクライアント用のエンドポイントと同じ端末トークンで守る。
Worker から Workers AI への呼び出しはバインディング（`env.AI`）で行うのでキーがなく、認証の層は 3 つのまま増えていない。

```mermaid
flowchart LR
  web["WebView<br/>apps/glasses"]
  worker["Worker<br/>apps/relay"]
  hook["ルーチンの Webhook"]
  bot["オギコ<br/>Bot"]
  ai["Workers AI"]

  web -->|"1. 端末トークン<br/>Worker が DEVICE_TOKEN と照合<br/>依頼、文字起こし、比較で共通"| worker
  worker -->|"キーなし<br/>AI バインディング"| ai
  worker -->|"2. ルーチンの Webhook のキー<br/>ROUTINE_WEBHOOK_SECRET"| hook
  hook -->|"本文で result_token を渡す"| bot
  bot -->|"3. 依頼ごとの result_token<br/>Worker がハッシュと期限を照合"| worker
```

相手も向きも違うので、1 つの秘密を使い回していない。

| 層 | 区間 | 秘密の名前 | 置き場所 | 寿命 | 確認する側 |
| --- | --- | --- | --- | --- | --- |
| 1. 端末トークン | WebView → Worker（`/v1/requests` 系、`/v1/transcriptions`、`/v1/transcriptions/compare`、`/v1/whoami`） | `DEVICE_TOKEN` | Worker の Secrets。スマホではホストのストレージと WebView の localStorage（スマホ側の画面で入力。配布物の `.ehpk` には含めない） | 入れ替えるまで有効 | Worker。処理時間に差が出にくい比較（`timingSafeEqual`）で照合する |
| 2. ルーチンの Webhook のキー | Worker → Webhook | `ROUTINE_WEBHOOK_SECRET`（送り先は `ROUTINE_WEBHOOK_URL`、ヘッダー名は `ROUTINE_WEBHOOK_AUTH_HEADER`、既定は `Authorization`） | Worker の Secrets だけ | Bot 側で発行し直すまで有効 | Grok Bot 側 |
| 3. 依頼ごとの結果トークン | Bot → Worker（`/v1/bot-results` と `/v1/bot-progress`） | `result_token` | 平文は Webhook の本文で Bot に渡すだけ。D1 には SHA-256 のハッシュ（`result_token_hash`）と期限（`result_token_expires_at`）を保存 | 発行から 7200 秒（2 時間、`RESULT_TOKEN_TTL_SECONDS`） | Worker。`request_id` とハッシュの組で行を探し、期限を確認する |

文字起こしにも端末トークンを求めるのは、モデルの呼び出しが Cloudflare アカウントの利用量を消費するためである。Workers AI の呼び出しにはキーがないので、Secrets に足す値はない。

なぜ 3 つに分けるか:

- **相手が違う。** 端末トークンは「自分のスマホからの依頼か」を Worker が確かめるもの。Webhook のキーは「Worker からの呼び出しか」を Bot 側が確かめるもの。結果トークンは「この依頼への回答か」を Worker が確かめるもの。
- **Bot に長く使える鍵を渡さない。** Bot は Worker に POST する必要があるが、端末トークンを渡すと、依頼の作成も閲覧もできてしまう。結果トークンでできるのは、1 件の依頼に途中経過を送ることと、回答を 1 回保存することだけである。
- **漏れたときの範囲を小さくする。** 結果トークンは Bot の会話の文脈を通る。そこで依頼ごとに別の値にし、2 時間で失効させている。D1 にはハッシュしか置かないので、DB の中身が見えても回答の投稿には使えない。
- **`request_id` だけでは認証にしない。** `request_id` は応答や画面に出る値なので、知っているだけで回答を書き込めてはいけない。必ずトークンとの組で照合する。

ルーチンの指示（`docs/routine-instruction.md`）にも守りを入れている。Bot は `result_url` のホストが本番 Worker のときだけ POST し、`result_token` の値を会話に書かない。
CORS は本番で `ALLOWED_ORIGINS = *` にしている。認証が Bearer トークンだけで Cookie を使わないことと、実機の WebView のオリジンが `http://127.0.0.1:<ポート>` でポートが固定されないことが理由である。

---

## 9. 文字起こしの比較（実験用）

同じ録音を 5 つの設定で文字にして比べる、実験用の入口がある。質問の流れとは別で、グラスの操作からは呼ばれない。
スマホ側の画面の「マイク検証」で「5 つの設定で比較する」にチェックを入れて録音すると、WebView が録音を `POST /v1/transcriptions/compare` に 1 回送る。
Worker は 5 つの設定を 1 つずつ順番に呼んで結果を並べて返し、音声も結果も保存しない。

```mermaid
sequenceDiagram
  actor U as 利用者
  participant W as WebView<br/>スマホ側の画面
  participant R as Worker<br/>apps/relay
  participant A as Workers AI

  U->>W: 「5 つの設定で比較する」にチェックして録音し、止める
  Note over W: グラスのマイクで録音する (2 章と同じ経路)
  W->>R: POST /v1/transcriptions/compare<br/>Authorization Bearer 端末トークン<br/>本文は生の PCM
  loop 5 つの設定を 1 つずつ順番に (やり直しなし)
    R->>A: env.AI.run (設定ごとのモデルと入力)
    A-->>R: 認識結果
  end
  R-->>W: 200<br/>audio_seconds, audio_bytes, order, retries, hint, pricing, rows
  Note over W: 読み上げた文との差を採点して表示する<br/>結果は WebView のメモリと画面にだけ置く
  Note over R: D1 には書かない。音声も認識結果も保存しない
```

比べる設定は次の 5 つで、モデルは 3 種類である。どれも同じ `AI` バインディングで呼ぶので、新しいアカウントも API キーも要らない。

| `id` | 設定 | モデル |
| --- | --- | --- |
| `turbo-vad` | Whisper large-v3-turbo、無音の除去あり（グラスからの質問で使う設定） | `@cf/openai/whisper-large-v3-turbo` |
| `turbo` | Whisper large-v3-turbo、無音の除去なし | `@cf/openai/whisper-large-v3-turbo` |
| `turbo-hint` | 無音の除去あり + 固有名詞のヒント（`initial_prompt`） | `@cf/openai/whisper-large-v3-turbo` |
| `whisper` | Whisper（旧モデル。言語を指定できない） | `@cf/openai/whisper` |
| `nova-3` | Deepgram Nova-3 | `@cf/deepgram/nova-3` |

補足:

- 順番に呼ぶのは、同時に呼ぶと互いの所要時間が延びるかもしれないためである。
- `rows` には、設定ごとに `text`、`elapsed_ms`、定価からの概算の費用（`usd`）、失敗したときの `error` が入る。1 つの設定が失敗しても、ほかの設定の結果は返る。
- 期限は、1 つの設定につき 30 秒、全体で 75 秒である。ある設定が期限切れになったら、残りは実行しない。期限切れの呼び出しは止められず、次を始めると「1 つずつ順番に」という条件が崩れるためである。WebView は 100 秒まで待つ。
- 回数の制限（2 章の表）では、比較 1 回を 5 回ぶんに数える。
- 音声の条件は `POST /v1/transcriptions` と同じである（生の PCM、0.3〜32 秒ぶん、端末トークンが必要）。
- 採点（読み上げた文との文字の違い）は WebView で行う。結果は画面の欄にたまり、利用者が手でコピーして持ち出す。
- 実機で 11 件を録って比べた結果と判断は、`docs/transcription-options.md` の 6.7 にある。結論は「グラスからの質問で使う設定は、いまは変えない」である。
