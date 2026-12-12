# grokeven の構成と通信の流れ（記事用の図）

Even G2（スマートグラス）で出した質問を、既存の Grok Bot「オギコ」に中継し、回答をグラスに表示する仕組みの図をまとめる。
図はすべて 2026-12-12 時点の実装（`apps/relay` と `apps/glasses`）を読んで描いた。エンドポイント、フィールド名、status の名前、HTTP ステータスはコードのとおり。
秘密の値（Webhook の URL、キー、トークン）は書かず、`DEVICE_TOKEN` のような名前だけで示す。

読者の 3 つの疑問と、答えが載っている場所は次のとおり。

| 疑問 | 見る場所 |
| --- | --- |
| Cloudflare（D1）への書き込みは何をきっかけに起きるか | [5. どのタイミングで D1 に書き込まれるか](#5-どのタイミングで-d1-に書き込まれるか)、[2. 正常系](#2-正常系の一往復シーケンス図) |
| Cloudflare から Grok Bot へはどう届くか | [1. 構成図](#1-構成図)、[2. 正常系](#2-正常系の一往復シーケンス図) の Webhook の部分 |
| Bot の回答はどの経路でグラスに戻るか | [2. 正常系](#2-正常系の一往復シーケンス図) の後半（`POST /v1/bot-results` とポーリング） |

現時点で送る質問は、スマホ側の画面で設定した固定文である（既定は「今日の予定を教えて」）。音声入力は未着手。

---

## 1. 構成図

登場するのは、グラス、iPhone の Even Realities アプリ、Cloudflare、Grok Bot の 4 か所である。
私たちのアプリ（`apps/glasses`）は Even Realities アプリの中の WebView で動き、インターネットとの通信はすべて iPhone が行う。
Cloudflare の Worker（`apps/relay`）は依頼を D1 に保存し、Grok Bot のルーチンの Webhook を呼ぶ。
Bot は回答ができたら、自分から Worker に POST する。

```mermaid
flowchart LR
  subgraph hand["利用者の手元"]
    g2["Even G2<br/>スマートグラス"]
    subgraph phone["iPhone の Even Realities アプリ"]
      host["アプリ本体<br/>ホストのストレージ"]
      web["WebView<br/>apps/glasses<br/>TypeScript + Even Hub SDK"]
    end
    phoneSecret["ここにある秘密<br/>端末トークン (DEVICE_TOKEN と同じ値)<br/>スマホ側の画面で入力し、ホストのストレージと<br/>WebView の localStorage に保存"]
  end

  subgraph cf["Cloudflare"]
    worker["Worker grokeven<br/>apps/relay"]
    d1[("D1<br/>requests テーブル")]
    cfSecret["ここにある秘密 (Workers Secrets)<br/>DEVICE_TOKEN<br/>RESULT_URL<br/>ROUTINE_WEBHOOK_URL<br/>ROUTINE_WEBHOOK_SECRET"]
    d1Secret["D1 に置くのは result_token の<br/>SHA-256 ハッシュと期限だけ"]
  end

  subgraph grok["Grok Bot (Cursor の基盤)"]
    hook["ルーチン「G2テスト」の Webhook<br/>api2.cursor.sh"]
    bot["オギコ<br/>Bot のクラウド上のコンピューター"]
    botSecret["Webhook の URL とキーは Bot 側が発行<br/>result_token は依頼ごとに<br/>Webhook の本文で受け取る"]
  end

  g2 <-->|"BLE<br/>タップ / 画面の文字"| host
  host <-->|"WebView ブリッジ<br/>Even Hub SDK"| web
  web -->|"HTTPS + Bearer 端末トークン<br/>POST /v1/requests<br/>GET /v1/requests/{id}<br/>POST /v1/requests/{id}/abandon"| worker
  worker <-->|"D1 バインディング DB<br/>SQL"| d1
  worker -->|"HTTPS POST<br/>Bearer ROUTINE_WEBHOOK_SECRET"| hook
  hook -->|"ルーチンを起動"| bot
  bot -->|"HTTPS + Bearer result_token<br/>POST /v1/bot-results"| worker

  web -.- phoneSecret
  worker -.- cfSecret
  d1 -.- d1Secret
  bot -.- botSecret
```

補足:

- グラスがするのは、タップを送ることと、文字を表示することだけである。
- Worker 名は `grokeven` で、本番は `production` 環境としてデプロイしている。本番のオリジンは `https://grokeven-production.na2kera.workers.dev` になる。
- `app.json` の `network` 権限の `whitelist` には、本番 Worker のオリジンだけを書いている。
- Worker から Bot への呼び出し方は `BOT_ADAPTER` で切り替える。本番は `routine-webhook`。ローカル検証用の `manual` は Webhook を送らず、応答に `manual_dispatch`（`result_url` と `result_token`）を付けて人が手で渡す。本番では使わない。
- `api2.cursor.sh` というホスト名と、Bot が POST するときの `User-Agent: grokeven-bot/1.0` は、Worker のコードではなくルーチンの指示（`docs/routine-instruction.md`）と検証報告（`docs/phase0-report.md`）に基づく。

---

## 2. 正常系の一往復（シーケンス図）

タップ 1 回で始まり、回答がグラスに出るまでの流れである。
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

  U->>G: タップ (idle 画面)
  G->>H: BLE でクリックイベント
  H->>W: ブリッジ経由で CLICK_EVENT
  Note over W: client_request_id を新しく作り、保留として保存<br/>画面は sending
  W->>R: POST /v1/requests<br/>Authorization Bearer 端末トークン<br/>本文 conversation_id, client_request_id, text
  Note over R: result_token を乱数で作る
  R->>D: INSERT<br/>status = accepted<br/>result_token_hash, result_token_expires_at
  R->>K: POST (ROUTINE_WEBHOOK_URL)<br/>Authorization Bearer ROUTINE_WEBHOOK_SECRET<br/>本文 text, request_id, result_url, result_token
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
  R-->>B: 200<br/>ok = true, request_id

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
| Worker → Webhook | `text`, `request_id`, `result_url`, `result_token` |
| Bot → Worker `POST /v1/bot-results` | `request_id`, `answer` |
| Worker → WebView（202 / 200 の応答） | `request_id`, `conversation_id`, `client_request_id`, `text`, `status`, `answer`, `error`, `result_token_expires_at`, `created_at`, `updated_at` |
| Worker → Bot（200 の応答） | `ok`, `request_id`（同じ回答の再送なら `duplicate` も付く） |

本番（`BOT_ADAPTER` が `routine-webhook`）では、`result_token` そのものは Webhook の本文にしか載らない。WebView への応答にも `GET` の結果にも含まれない。

Worker が返すエラーは `{"error": {"code": ..., "message": ...}}` の形である。

| HTTP | `error.code` | 起きる場面 |
| --- | --- | --- |
| 400 | `invalid_json` / `missing_field` / `text_too_long` | 本文が読めない、必須フィールドがない、`text` が 2000 文字を超える |
| 401 | `unauthorized` | 端末トークンが違う、結果トークンが違う・期限切れ |
| 404 | `not_found` | 存在しない依頼、未定義のパス |
| 409 | `request_in_flight` | 未完了の依頼がすでに 1 件ある |
| 409 | `result_already_stored` | 保存済みの回答と違う内容が届いた |

---

## 3. 例外系（シーケンス図）

うまくいかない場合の動きを、場面ごとに小さな図に分けた。
どの場面でも、判定の最後のよりどころは D1 の制約と行の状態である。WebView 側のガードは無駄な通信を減らすためのものと考えるとわかりやすい。

### 3-1. 同じ `client_request_id` で送り直す（冪等）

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

グラスの連打だけでは、この再送は起きない。送信が始まるのは idle 画面でのタップだけで、sending 中のタップは無視される。idle での 2 回タップは「終了」の操作である。

### 3-2. 未完了の依頼があるのに、もう 1 件送る（409）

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

未完了の行は、回答が届く（`completed`）か、中断する（`failed`）まで枠を占める。結果トークンの期限が切れても status は変わらないので、そのときは中断が必要になる。
グラスは 409 の原因になった依頼の `request_id` を知らないので、自分では中断できない。PC から中断を呼ぶか、回答が届くのを待つことになる。

### 3-3. 中断したあとに、遅れて回答が届く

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

### 3-4. Webhook の送信に失敗する（`failed` と `delivery_unknown`）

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

### 3-5. 結果トークンの期限切れと使い回し

Bot が回答を届けるときの認証は、依頼ごとに発行する `result_token` で、期限は発行から 1800 秒（`RESULT_TOKEN_TTL_SECONDS`）である。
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

期限が切れても、行の status を変える処理はない。回答が届かないまま期限を過ぎた依頼は `accepted` のまま残り、中断するまで枠を占める。

### 3-6. 待機中にアプリを開き直す（保留の復元）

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

回答を表示したあとも、利用者がタップして次の質問に進むまで保留は残す。だから回答画面で閉じても、開き直せば同じ回答が出る。

保留に `request_id` がない場合（`POST` の応答を受け取る前に閉じた場合）は、起動時に 3-1 の送り直しを自動で行う。
アプリが前面に戻っただけのとき（`FOREGROUND_ENTER_EVENT`）は、waiting 中ならすぐに 1 回 `GET` する。

---

## 4. 状態遷移図

### 4-1. D1 の `status`（依頼の状態）

`requests` テーブルの 1 行が 1 件の依頼で、`status` 列に状態が入る。
コードと DDL には 6 つの値が定義されているが、実際に書き込まれるのは `accepted`、`completed`、`failed`、`delivery_unknown` の 4 つだけである。
`processing` と `awaiting_approval` は名前だけあり、そこへ遷移させるコードはまだない。
Webhook が成功しても status は `accepted` のまま変わらない。

```mermaid
stateDiagram-v2
  direction LR
  state "processing<br/>(定義のみ。書き込むコードなし)" as processing
  state "awaiting_approval<br/>(定義のみ。書き込むコードなし)" as awaiting_approval

  [*] --> accepted: POST /v1/requests で INSERT
  accepted --> accepted: Webhook が 2xx (external_run_ref だけ更新)
  accepted --> completed: POST /v1/bot-results (有効な result_token)
  accepted --> failed: Webhook が確実に不達 (error_code = dispatch_failed)
  accepted --> delivery_unknown: Webhook が届いたか不明 (error_code = dispatch_failed)
  accepted --> failed: abandon (error_code = abandoned)
  delivery_unknown --> completed: POST /v1/bot-results (有効な result_token)
  delivery_unknown --> failed: abandon (error_code = abandoned)
  failed --> completed: 遅れて届いた回答 (result_token が期限内)
  completed --> [*]
```

読み方の補足:

- Bot が承認待ちや安全チェックで止まっても、Worker には通知が来ない（`docs/phase0-report.md`）。そのため `processing` と `awaiting_approval` を書き込む場面がまだない。
- 未完了として枠を占めるのは `accepted` と `delivery_unknown`（定義上は `processing` と `awaiting_approval` も含む）。`completed` と `failed` になると次の依頼を出せる。
- `completed` からはどこにも動かない。回答は一度保存したら上書きしない。
- `failed` から `completed` への遷移は、回答を保存する UPDATE が status を条件にしていないために起きる。条件はトークンの一致、期限内、回答が未受信の 3 つである。
- 時間の経過だけで status が変わることはない。結果トークンの期限切れも、120 秒の待ち時間超過も、D1 には何も書かない。

### 4-2. グラスの画面状態

グラスの画面は 6 種類で、WebView の中の状態機械（`apps/glasses/src/glasses/state.ts` と `app.ts`）が切り替える。
入力は、タップ、2 回タップ、上スワイプ、下スワイプの 4 つである。
これに Worker からの応答と、スマホ側の画面での設定保存が加わる。
図のラベルは短くしてあるので、正確な条件は図の下の表を見てほしい。

```mermaid
stateDiagram-v2
  direction LR
  [*] --> unconfigured: 起動 (未設定)
  [*] --> idle: 起動 (保留なし)
  [*] --> waiting: 起動 (保留あり)

  unconfigured --> idle: 設定を保存
  idle --> sending: タップ
  sending --> waiting: 応答が未完了
  sending --> answer: 応答が completed
  sending --> error: 送信の失敗

  waiting --> waiting: ポーリング
  waiting --> answer: completed を取得
  waiting --> error: 失敗を取得
  waiting --> idle: 2 回タップ (中断)

  answer --> answer: スワイプ
  answer --> idle: タップ

  error --> waiting: タップ (依頼あり)
  error --> sending: タップ (依頼なし)
  error --> idle: 2 回タップ (戻る)

  unconfigured --> [*]: 2 回タップ (終了)
  idle --> [*]: 2 回タップ (終了)
  answer --> [*]: 2 回タップ (終了)
```

| 遷移 | きっかけ | 条件と動作 |
| --- | --- | --- |
| 起動 → unconfigured | アプリの起動 | 接続先の URL か端末トークンが未設定 |
| 起動 → idle | アプリの起動 | 設定済みで、保留に `request_id` がない。`request_id` のない保留が残っていれば、同じ `client_request_id` ですぐ送り直す（3-1） |
| 起動 → waiting | アプリの起動 | 保留に `request_id` がある。すぐ `GET` する（3-6） |
| unconfigured → idle | スマホ側の画面で設定を保存 | 保留に `request_id` があれば、idle ではなく waiting になる |
| idle → sending | タップ | 保留を保存してから `POST /v1/requests` を送る |
| sending → waiting | Worker の応答 | 202 または 200 で、`status` が未完了（`accepted`、`delivery_unknown` など） |
| sending → answer | Worker の応答 | `status` が `completed`（送り直しで、完了済みの依頼が返ったとき） |
| sending → error | Worker の応答、または通信の失敗 | 401、409、通信できない（10 秒のタイムアウトを含む）、そのほかの HTTP エラー、`status` が `failed` |
| waiting → waiting | ポーリングの結果、またはタップ | `status` が未完了のまま。通信の一時的な失敗でも waiting に留まる。120 秒を過ぎたあとのタップは 1 回だけ再確認する |
| waiting → answer | ポーリングの結果 | `status` が `completed` |
| waiting → error | ポーリングの結果、または 2 回タップ | `status` が `failed`、401、404、そのほかの HTTP エラー。2 回タップしたが中断を送れなかったときも error になる |
| waiting → idle | 2 回タップ | `POST /v1/requests/{id}/abandon` が成功。保留を消す |
| answer → answer | 上スワイプ、下スワイプ | ページ送り |
| answer → idle | タップ | 保留を消して、新しい質問を出せる状態に戻る |
| error → waiting | タップ、または 2 回タップ | タップは、再試行できるエラーで `request_id` がわかっているとき。2 回タップは、保留に同じ `request_id` が残っているとき。どちらも `GET` で確認し直す |
| error → sending | タップ | 再試行できるエラーで `request_id` がないとき。idle を経てすぐ送り直す |
| error → idle | 2 回タップ | 再開できる依頼が残っていないとき |
| unconfigured / idle / answer → 終了 | 2 回タップ | アプリを閉じる |

読み方の補足:

- sending 中は入力をすべて無視する。waiting 中のタップは、120 秒を過ぎたあとだけ「再確認」として効く。
- unconfigured への遷移は図に描いていないが、どの画面からでも起きる。設定を保存したとき、またはアプリが前面に戻ったときに、設定が欠けていれば unconfigured になる。
- error 画面には「再試行できるもの」と「できないもの」がある。`status` が `failed` の場合と 404 の場合は再試行できず、2 回タップで戻るだけになる。
- 120 秒を過ぎた waiting は、ヘッダーが「時間超過」になり、自動のポーリングが止まる。画面の種類は waiting のままである。

---

## 5. どのタイミングで D1 に書き込まれるか

D1 への書き込みは 5 種類しかない。きっかけは、WebView からの HTTP リクエストが 2 つ（依頼の作成と中断）、Bot からの HTTP リクエストが 1 つ（回答）である。残りの 2 つは、依頼の作成の処理の中で Webhook の結果を記録する書き込みである。
Worker が自分から定期的に動くことはない。cron もキューもなく、すべての書き込みは誰かの HTTP リクエストの処理中に起きる。

| # | きっかけ（誰が） | エンドポイント | SQL の内容 | 書き込み後の status |
| --- | --- | --- | --- | --- |
| 1 | 利用者が idle 画面でタップ（WebView が送信） | `POST /v1/requests` | `INSERT` 1 行。質問の `text`、`result_token_hash`、`result_token_expires_at` を含む | `accepted` |
| 2 | Webhook が 2xx を返した（Worker 自身） | 同じ `POST /v1/requests` の処理の中 | `UPDATE external_run_ref`（Webhook 応答の `x-request-id`。なければ NULL のまま） | `accepted` のまま |
| 3 | Webhook の送信が失敗した（Worker 自身） | 同じ `POST /v1/requests` の処理の中 | `UPDATE status, error_code = 'dispatch_failed'`。対象は `accepted` で回答が未受信の行だけ | `failed` または `delivery_unknown` |
| 4 | 利用者が waiting 画面で 2 回タップ（WebView が送信） | `POST /v1/requests/{id}/abandon` | `UPDATE status = 'failed', error_code = 'abandoned'`。対象は未完了の行だけ | `failed` |
| 5 | Bot が回答を POST | `POST /v1/bot-results` | `UPDATE answer, status = 'completed', error_code = NULL, result_received_at`。条件はトークンのハッシュ一致、期限内、回答が未受信 | `completed` |

書き込まないもの:

- `GET /v1/requests/{id}`（ポーリング）、`GET /v1/whoami`（接続テスト）、`GET /healthz`。読むだけである。
- 同じ `client_request_id` での再送（200）と、枠がふさがっているときの 409。INSERT は試みるが、UNIQUE 制約で失敗して何も残らない。
- `POST /v1/bot-results` のうち、同じ回答の再送（200, `duplicate`）、違う回答（409）、認証の失敗（401）。
- すでに完了または失敗している依頼への中断。UPDATE の対象が 0 行になり、現在の行をそのまま返す。

---

## 6. 認証の3層

通信の区間ごとに、別々の秘密で認証している。相手も向きも違うので、1 つの秘密を使い回していない。
3 つとも HTTP の `Authorization: Bearer ...` ヘッダーで送る。Cookie は使わない。

```mermaid
flowchart LR
  web["WebView<br/>apps/glasses"]
  worker["Worker<br/>apps/relay"]
  hook["ルーチンの Webhook"]
  bot["オギコ<br/>Bot"]

  web -->|"1. 端末トークン<br/>Worker が DEVICE_TOKEN と照合"| worker
  worker -->|"2. ルーチンの Webhook のキー<br/>ROUTINE_WEBHOOK_SECRET"| hook
  hook -->|"本文で result_token を渡す"| bot
  bot -->|"3. 依頼ごとの result_token<br/>Worker がハッシュと期限を照合"| worker
```

| 層 | 区間 | 秘密の名前 | 置き場所 | 寿命 | 確認する側 |
| --- | --- | --- | --- | --- | --- |
| 1. 端末トークン | WebView → Worker（`/v1/requests` 系と `/v1/whoami`） | `DEVICE_TOKEN` | Worker の Secrets。スマホではホストのストレージと WebView の localStorage（スマホ側の画面で入力。配布物の `.ehpk` には含めない） | 入れ替えるまで有効 | Worker。処理時間に差が出にくい比較（`timingSafeEqual`）で照合する |
| 2. ルーチンの Webhook のキー | Worker → Webhook | `ROUTINE_WEBHOOK_SECRET`（送り先は `ROUTINE_WEBHOOK_URL`、ヘッダー名は `ROUTINE_WEBHOOK_AUTH_HEADER`、既定は `Authorization`） | Worker の Secrets だけ | Bot 側で発行し直すまで有効 | Grok Bot 側 |
| 3. 依頼ごとの結果トークン | Bot → Worker（`/v1/bot-results`） | `result_token` | 平文は Webhook の本文で Bot に渡すだけ。D1 には SHA-256 のハッシュ（`result_token_hash`）と期限（`result_token_expires_at`）を保存 | 発行から 1800 秒（`RESULT_TOKEN_TTL_SECONDS`） | Worker。`request_id` とハッシュの組で行を探し、期限を確認する |

なぜ 3 つに分けるか:

- **相手が違う。** 端末トークンは「自分のスマホからの依頼か」を Worker が確かめるもの。Webhook のキーは「Worker からの呼び出しか」を Bot 側が確かめるもの。結果トークンは「この依頼への回答か」を Worker が確かめるもの。
- **Bot に長く使える鍵を渡さない。** Bot は Worker に POST する必要があるが、端末トークンを渡すと、依頼の作成も閲覧もできてしまう。結果トークンでできるのは、1 件の依頼に回答を 1 回保存することだけである。
- **漏れたときの範囲を小さくする。** 結果トークンは Bot の会話の文脈を通る。そこで依頼ごとに別の値にし、30 分で失効させている。D1 にはハッシュしか置かないので、DB の中身が見えても回答の投稿には使えない。
- **`request_id` だけでは認証にしない。** `request_id` は応答や画面に出る値なので、知っているだけで回答を書き込めてはいけない。必ずトークンとの組で照合する。

ルーチンの指示（`docs/routine-instruction.md`）にも守りを入れている。Bot は `result_url` のホストが本番 Worker のときだけ POST し、`result_token` の値を会話に書かない。
CORS は本番で `ALLOWED_ORIGINS = *` にしている。認証が Bearer トークンだけで Cookie を使わないことと、実機の WebView のオリジンが `http://127.0.0.1:<ポート>` でポートが固定されないことが理由である。
