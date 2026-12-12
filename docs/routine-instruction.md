# ルーチン「G2テスト」の指示（控え）

Grok Bot 側に保存されている指示の要約。変更したらここも更新する。

- トリガー: Webhook が発火したとき
- 入力 JSON: `text`, `request_id`, `result_url`, `result_token`
- 処理:
  1. `text` を質問として処理し回答を作る
  2. `result_url` に `POST`。ヘッダー `Authorization: Bearer <result_token>`、`Content-Type: application/json`、`User-Agent: grokeven-bot/1.0`。本文 `{"request_id": "...", "answer": "..."}`
  3. HTTP ステータスと応答本文を会話に短く報告。`result_token` の値は書かない
  4. 承認を待たずに POST。失敗時は 1 回だけ再送し、それでも失敗したら報告
  5. `result_url` のホストが `grokeven-production.na2kera.workers.dev` のときだけ送る。別ホストならトークンを送らず報告
- `text` または `request_id` が欠けている、JSON として読めない場合は会話に報告

## 途中経過の取り決め（2026-12-12 追加、Bot 側も同日に反映）

他の Bot に確認するなど、回答に時間がかかるときのための追加の取り決め。中継側は本番に入っている。Bot 側は、利用者が下の文面をオギコに渡してルーチンを更新した（2026-12-12 深夜）。同日、Mac から一往復を確認した: 17 秒で途中経過、50 秒で別の Bot の返事を含む最終回答（`phase0-research.md`）。オギコが実際に保存した指示の文面は、まだこの控えに写していない。

オギコに渡す文面（秘密の値は含まない）:

```
G2 の中継サーバーが、途中経過を受け取れるようになりました。次の取り決めでルーチン「G2テスト」の指示を更新してください。

■ Webhook の入力 JSON
text, request_id, result_url, result_token に加えて、progress_url が入ります。

■ すぐ答えられる質問（これまでどおり）
result_url に 1 回だけ POST します。本文は {"request_id": "...", "answer": "..."}。

■ 時間がかかる質問（他のボットに確認する場合など）
1. まず progress_url に途中経過を POST します。
   本文: {"request_id": "...", "message": "ハッカソンマンに確認中", "partial_answer": "いま分かる範囲の答え"}
   - message は短い状況説明です（500 文字まで）。
   - partial_answer は省略できます。あとの途中経過で省略した場合、前に送った partial_answer は消えずに残ります。
   - partial_answer は 20,000 文字までです。長い場合は要点に絞って送ってください。
   - 途中経過は何回送っても構いません（50 回まで）。同じ内容の再送は無視されます。
2. 途中経過の POST が 200 で返ったことを確認してから、このチャットのオギコ本体に依頼を引き継ぎます。
   引き継ぐもの: text, request_id, result_url, progress_url, result_token。
   - result_token は、他のボットには渡さないでください。POST するのはオギコ本体だけです。
   - result_token の値を、会話の本文に改めて書き出さないでください。
3. オギコ本体は、他のボットの返事が来たら、result_url に最終回答を POST します。
   本文: {"request_id": "...", "answer": "最終的な答え"}
   最終回答を送ると依頼は完了し、それ以降の途中経過は受け付けられません（409）。

■ 共通の決まり（ルーチンもオギコ本体も同じ）
- ヘッダー: Authorization: Bearer <result_token>、Content-Type: application/json、User-Agent: grokeven-bot/1.0
  （User-Agent を付けないと、送信が 403 で弾かれます）
- 送信先のホストが grokeven-production.na2kera.workers.dev のときだけ送ります。別のホストならトークンを送らず報告します。
- 途中経過を result_url に送らないでください。result_url への POST は「最終回答」として確定します。
  どうしても result_url を使う場合は、本文に "status": "progress" を必ず入れてください。
- result_token の有効期間は、依頼から 2 時間です。2 時間を過ぎた依頼には何も書き込めません（401）。
- POST のたびに、HTTP ステータスと応答本文を短く報告してください（トークンの値は書かない）。
  応答の "kind" が "progress" なら途中経過として、"final" なら最終回答として受け付けられています。

■ エラーの意味
- 401 unauthorized: トークンが違う、または期限切れ
- 409 result_already_stored: すでに最終回答が保存されている
- 409 request_not_active: 利用者が中断した依頼
- 400 invalid_status: status の値が "final" でも "progress" でもない
- 400 message_too_long / partial_answer_too_long: 長すぎる。短くして送り直す（引き継ぎは、短くした途中経過が 200 で返ってから）
- 409 too_many_updates: 途中経過が 50 回に達した。最終回答を送る
```

確認の方法（Mac から）:

```
apps/relay/scripts/ask-watch.sh "ハッカソンマンに〇〇を聞いて、返事を教えて" 900
```

状態と途中経過が変わるたびに、経過秒数つきで表示する。時間切れや中断のときは、依頼を中断して枠を空ける。

合格の目安:

1. `status=processing` と `progress#1` が出る（途中経過が届いた）。このとき `answer` は空のまま。
2. しばらくして `status=completed` と最終回答が出る（オギコ本体からの POST が届いた）。
3. すぐ答えられる質問は、これまでどおり 1 回で `completed` になる。

うまくいかないときの切り分け:

| 見え方                                                  | 考えられる原因                                                                                                       |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `accepted` のまま何も出ない                             | ルーチンが動いていない、または途中経過の POST が Cloudflare に弾かれた（User-Agent）。オギコに HTTP ステータスを聞く |
| `progress` は出るが `completed` にならない              | オギコ本体への引き継ぎが起きていない、または本体からの POST が失敗している                                           |
| いきなり `completed` になり、回答が「確認中」のような文 | 途中経過を `result_url` に `status` なしで送った                                                                     |
| オギコが 401 を報告する                                 | トークンが引き継がれていない、または期限切れ                                                                         |

投稿したのがルーチンかオギコ本体かは、中継からは区別できない。引き継ぎが本当に起きたかは、オギコ側の報告と照らして確かめる。
