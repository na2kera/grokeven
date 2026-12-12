# 文字起こしサービスの選択肢と選定（Phase 3 の素材）

調査日は 2026-12-12。料金、上限、機能は、この日に各社の公式ページを取得して確認した。
確認できなかった項目は「未確認」と書く。推測では埋めない。
出典は `[S番号]` のリンクで示す。一覧は 7 章にある。
このファイルは記事の素材である。採用した案を良く見せるための文書ではない。

## 1. 前提

### 音声

- 形式: raw PCM、16 kHz、符号付き 16 bit、リトルエンディアン、モノラル。Even Hub SDK が `audioEvent` で渡す形式である [S44](https://hub.evenrealities.com/docs/build/device-apis)。
- データ量: 1 秒あたり 32,000 バイト。15 秒で 480 KB、30 秒で 960 KB。base64 にすると 30 秒で約 1.28 MB になる。
- 長さ: 1 回 5〜30 秒。
- 送り方: 録音を止めてから 1 回の POST で送る。ストリーミングはしない。

### 経路

iPhone の WebView（Even Realities アプリの中）→ Cloudflare Worker → 文字起こしサービス → 日本語テキスト。

### 利用量

- 利用者は 1 人。
- 1 日 10〜50 問。試算は「1 日 30 問、平均 15 秒」で行う。上限の目安は「1 日 50 問、すべて 30 秒」とする。

### 制約

- Cloudflare アカウントは既にある。Workers と D1 を運用している。
- 新しい契約先と課金設定は、できるだけ増やさない。
- WebView を載せているホストアプリ（Even Realities アプリ）は変更できない。
- Workers が受け取れるリクエスト本文は Free プランで 100 MB まで [S4](https://developers.cloudflare.com/workers/platform/limits/)。960 KB は収まる。
- Workers Free プランの CPU 時間は 1 リクエスト 10 ms [S4](https://developers.cloudflare.com/workers/platform/limits/)。WAV ヘッダーの付加と約 1 MB の base64 変換がこの範囲に収まるかは未確認。6 章の実験で測る。
- Workers AI の音声認識は 1 分あたり 720 リクエストまで [S10](https://developers.cloudflare.com/workers-ai/platform/limits/)。1 人の利用では問題にならない。
- 録音データは文字起こしのあと保持しない方針である（`spec.md`）。

## 2. 比較表

料金は音声 1 分あたり。「新規契約」は、いまの Cloudflare アカウント以外に必要なものを書く。

| 案 | 日本語対応 | 料金（音声 1 分） | 無料枠 | 入力形式 | 新規契約の要否 | データ保持 | Worker からの呼び方 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1. Workers AI `@cf/openai/whisper-large-v3-turbo` | `language` を指定できる [S1](https://developers.cloudflare.com/workers-ai/models/whisper-large-v3-turbo/)。Cloudflare のページに対応言語の一覧はない。元の turbo モデルは多言語モデル [S45](https://github.com/openai/whisper/discussions/2363) | $0.000513（46.63 neurons）[S1](https://developers.cloudflare.com/workers-ai/models/whisper-large-v3-turbo/) [S3](https://developers.cloudflare.com/workers-ai/platform/pricing/)。秒単位の端数処理は未確認 | 1 日 10,000 neurons。Workers Free でも Paid でも同じ [S3](https://developers.cloudflare.com/workers-ai/platform/pricing/) | base64 文字列。または `body` と `contentType` を持つオブジェクト [S2](https://developers.cloudflare.com/workers-ai/models/whisper-large-v3-turbo/schema-input.json)。受け付けるコンテナ形式、raw PCM の可否、サイズ上限は記載なし（未確認） | 不要 | Zero data retention [S1](https://developers.cloudflare.com/workers-ai/models/whisper-large-v3-turbo/) | AI binding の `env.AI.run()` [S9](https://developers.cloudflare.com/ai-gateway/features/unified-billing/) |
| 2. Workers AI `@cf/deepgram/nova-3` | Deepgram 本家の Nova-3 は `ja` に対応 [S23](https://developers.deepgram.com/docs/models-languages-overview)。Cloudflare 版で `ja` が使えるかは未確認。ページに言語一覧がなく「モデルとエンドポイントによって使える言語が限られる」とある [S5](https://developers.cloudflare.com/workers-ai/models/nova-3/) | $0.0052（472.73 neurons）[S5](https://developers.cloudflare.com/workers-ai/models/nova-3/) [S3](https://developers.cloudflare.com/workers-ai/platform/pricing/) | 1 と同じ 10,000 neurons の枠 [S3](https://developers.cloudflare.com/workers-ai/platform/pricing/) | `body` と `contentType` を持つオブジェクト [S6](https://developers.cloudflare.com/workers-ai/models/nova-3/schema-input.json)。`encoding` に `linear16` などを指定できる [S5](https://developers.cloudflare.com/workers-ai/models/nova-3/)。サンプルレートを渡す項目はスキーマにない [S6](https://developers.cloudflare.com/workers-ai/models/nova-3/schema-input.json)。raw PCM の可否とサイズ上限は未確認 | 不要 | Zero data retention [S5](https://developers.cloudflare.com/workers-ai/models/nova-3/) | AI binding の `env.AI.run()` [S9](https://developers.cloudflare.com/ai-gateway/features/unified-billing/) |
| 3. OpenAI の API を直接 | ガイドは ISO 639-1 コードで言語を指定できるとする。日本語の名指しはない。`whisper-1` は 98 言語 [S14](https://developers.openai.com/api/docs/guides/speech-to-text) | `gpt-transcribe` $0.0045、`gpt-4o-transcribe` $0.006、`gpt-4o-mini-transcribe` $0.003、Whisper $0.006 [S15](https://developers.openai.com/api/docs/pricing) | 記載なし [S15](https://developers.openai.com/api/docs/pricing) | flac, mp3, mp4, mpeg, mpga, m4a, ogg, wav, webm。25 MB まで [S14](https://developers.openai.com/api/docs/guides/speech-to-text)。raw PCM は一覧にない | OpenAI API のアカウント、API キー、課金設定 | API のデータは既定で学習に使わない。`/v1/audio/transcriptions` は不正監視ログの保持なし [S17](https://developers.openai.com/api/docs/guides/your-data) | `fetch` で `https://api.openai.com/v1/audio/transcriptions` に POST [S14](https://developers.openai.com/api/docs/guides/speech-to-text)。キーは Workers Secrets に置く |
| 4a. binding 経由 `openai/gpt-4o-transcribe` | `language` に ISO 639-1 コードを指定できる [S8](https://developers.cloudflare.com/ai/models/openai/gpt-4o-transcribe/) | $0.006 [S8](https://developers.cloudflare.com/ai/models/openai/gpt-4o-transcribe/)。クレジット購入時に 5% の手数料 [S9](https://developers.cloudflare.com/ai-gateway/features/unified-billing/) | なし。前払いクレジットが必要 [S9](https://developers.cloudflare.com/ai-gateway/features/unified-billing/) | data URI（base64）か HTTPS URL。flac, mp3, mp4, mpeg, mpga, m4a, ogg, wav, webm [S8](https://developers.cloudflare.com/ai/models/openai/gpt-4o-transcribe/)。サイズ上限はページに記載なし（未確認） | 契約先は増えない。クレジットの購入と AI Gateway の認証設定が要る [S9](https://developers.cloudflare.com/ai-gateway/features/unified-billing/) | Zero data retention の表示あり [S8](https://developers.cloudflare.com/ai/models/openai/gpt-4o-transcribe/)。AI Gateway のログ設定は別管理 [S9](https://developers.cloudflare.com/ai-gateway/features/unified-billing/) | AI binding の `env.AI.run()` [S8](https://developers.cloudflare.com/ai/models/openai/gpt-4o-transcribe/) |
| 4b. binding 経由 `xai/grok-stt` | xAI の公式ドキュメントの言語一覧に `ja` がある [S12](https://docs.grok.com/developers/model-capabilities/audio/speech-to-text)。対応言語数は Cloudflare のページが 25、xAI のページが「38+」で一致しない [S7](https://developers.cloudflare.com/ai/models/xai/grok-stt/) [S12](https://docs.grok.com/developers/model-capabilities/audio/speech-to-text) | $0.001667 [S7](https://developers.cloudflare.com/ai/models/xai/grok-stt/)。クレジット購入時に 5% の手数料 [S9](https://developers.cloudflare.com/ai-gateway/features/unified-billing/) | なし。前払いクレジットが必要 [S9](https://developers.cloudflare.com/ai-gateway/features/unified-billing/) | data URI か HTTPS URL。コンテナ形式のほか raw PCM も可（`audio_format: pcm` と `sample_rate` を指定）。Gateway 側の上限 25 MB [S7](https://developers.cloudflare.com/ai/models/xai/grok-stt/) | 4a と同じ | Zero data retention の表示あり [S7](https://developers.cloudflare.com/ai/models/xai/grok-stt/)。AI Gateway のログ設定は別管理 [S9](https://developers.cloudflare.com/ai-gateway/features/unified-billing/) | AI binding の `env.AI.run()` [S7](https://developers.cloudflare.com/ai/models/xai/grok-stt/) |
| 4c. 参考: xAI の API を直接 | 言語一覧に `ja` がある [S12](https://docs.grok.com/developers/model-capabilities/audio/speech-to-text) | $0.10/時間（1 分あたり約 $0.00167）[S13](https://docs.grok.com/developers/models) | 記載なし [S13](https://docs.grok.com/developers/models) | WAV, MP3 などのコンテナ。raw PCM は `audio_format` と `sample_rate` を指定。500 MB まで [S12](https://docs.grok.com/developers/model-capabilities/audio/speech-to-text) | xAI API のアカウント、API キー、課金設定 | ページに記載なし（未確認）[S12](https://docs.grok.com/developers/model-capabilities/audio/speech-to-text) | `fetch` で `https://api.x.ai/v1/stt` に multipart を POST [S12](https://docs.grok.com/developers/model-capabilities/audio/speech-to-text) |
| 5. Groq | 「multilingual」とある。日本語の名指しはない [S19](https://console.groq.com/docs/speech-to-text) | `whisper-large-v3-turbo` $0.04/時間（1 分あたり約 $0.00067）。`whisper-large-v3` $0.111/時間（約 $0.00185）。10 秒未満は 10 秒として課金 [S19](https://console.groq.com/docs/speech-to-text) | Free プランがある [S20](https://console.groq.com/docs/rate-limits)。Free プランの上限値とカード登録の要否は未確認 | flac, mp3, mp4, mpeg, mpga, m4a, ogg, wav, webm。Free は 25 MB まで [S19](https://console.groq.com/docs/speech-to-text)。raw PCM の可否は記載なし（未確認） | Groq のアカウントと API キー | 既定では保持しない。障害や不正の調査で一時的に記録することがあり、最長 30 日。Zero Data Retention の設定がある [S21](https://console.groq.com/docs/your-data) | `fetch` で OpenAI 互換のエンドポイントに POST [S19](https://console.groq.com/docs/speech-to-text) |
| 6. Deepgram の API を直接 | Nova-3 が `ja` に対応 [S23](https://developers.deepgram.com/docs/models-languages-overview) | Nova-3 録音済み。単一言語 $0.0043、多言語 $0.0052。キーターム指定は +$0.0013。秒単位の課金 [S22](https://deepgram.com/pricing) | $200 のクレジット。期限なし、カード登録不要 [S22](https://deepgram.com/pricing) | 音声ファイル（公式の例は WAV）[S27](https://developers.deepgram.com/reference/speech-to-text/listen-pre-recorded)。`encoding`（`linear16` など）と `sample_rate` の指定がある [S24](https://developers.deepgram.com/docs/encoding)。録音済み API が raw PCM を受けるかは明記なし（未確認）。サイズ上限は API リファレンスに記載なし（未確認）[S27](https://developers.deepgram.com/reference/speech-to-text/listen-pre-recorded) | Deepgram のアカウントと API キー | 既定ではモデル改善プログラムに参加し、音声と結果が保持される。`mip_opt_out=true` で応答後は保存しない [S26](https://developers.deepgram.com/trust-security/your-data)。料金への影響は未確認 [S27](https://developers.deepgram.com/reference/speech-to-text/listen-pre-recorded) | `fetch` で `https://api.deepgram.com/v1/listen` に POST [S27](https://developers.deepgram.com/reference/speech-to-text/listen-pre-recorded) |
| 7a. Google Cloud Speech-to-Text | `ja-JP` に対応。`chirp_2`、`chirp_3`、`long`、`short` など [S31](https://docs.cloud.google.com/speech-to-text/docs/speech-to-text-supported-languages) | V2 は $0.016。V1 は $0.016（データログあり）か $0.024（なし）。1 秒単位で切り上げ [S28](https://cloud.google.com/speech-to-text/pricing) | V1 は月 60 分 [S28](https://cloud.google.com/speech-to-text/pricing)。V2 の無料枠は料金ページで確認できず（未確認） | LINEAR16、FLAC など。WAV も可 [S29](https://docs.cloud.google.com/speech-to-text/docs/encoding)。ページは FLAC 以外を「ヘッダーなしの音声」と説明するが、LINEAR16 の項には「ヘッダーにサンプルレートが必要」ともあり、記述が食い違う。raw PCM の可否は未確認 [S29](https://docs.cloud.google.com/speech-to-text/docs/encoding)。同期リクエストは約 1 分、10 MB まで [S30](https://docs.cloud.google.com/speech-to-text/quotas) | Google Cloud のプロジェクトと課金設定 | 既定では音声も結果も記録しない。データログは任意参加 [S32](https://docs.cloud.google.com/speech-to-text/docs/data-logging) | `fetch` で REST API を呼ぶ想定。Worker からの認証方法は未確認 |
| 7b. Gemini の音声入力（例: Gemini 2.5 Flash-Lite） | 文字起こしが用途に挙がっている [S34](https://aistudio.google.com/docs/audio)。日本語の精度の記述は未確認 | 音声入力 $0.30/100 万トークン。音声 1 分は 1,920 トークンなので入力は 1 分あたり約 $0.00058。出力は $0.40/100 万トークン [S33](https://aistudio.google.com/docs/pricing) [S34](https://aistudio.google.com/docs/audio) | あり。無料枠のデータは製品改善に使われる [S33](https://aistudio.google.com/docs/pricing) | WAV, MP3, AIFF, AAC, OGG, FLAC など。インラインは合計 20 MB まで [S34](https://aistudio.google.com/docs/audio)。raw PCM の扱いは未確認 | Gemini API のキー | 有料枠のデータは製品改善に使わない [S33](https://aistudio.google.com/docs/pricing)。保持期間は未確認 | `fetch` |
| 8. AmiVoice API | 会話・汎用エンジン `-a-general` がある [S37](https://docs.amivoice.com/amivoice-api/manual/sync-http-interface)。製品ページは対応言語に日本語を挙げている [S40](https://acp.amivoice.com/amivoice_api/) | 同期 HTTP、汎用エンジン。ログ保存なし 0.04125 円/秒（1 分 2.475 円）。ログ保存あり 0.0275 円/秒（1 分 1.65 円）。発話区間だけが課金対象 [S35](https://acp.amivoice.com/price/) | エンジンごとに毎月 60 分 [S35](https://acp.amivoice.com/price/) | raw PCM をそのまま送れる（`c=LSB16K`）。WAV などは自動判別 [S36](https://docs.amivoice.com/amivoice-api/manual/audio-format)。同期 HTTP は約 16 MiB まで [S38](https://docs.amivoice.com/amivoice-api/manual/limitations) | AmiVoice のユーザー登録 [S39](https://acp.amivoice.com/faq/)。カード登録の要否は未確認 | 「ログ保存なし」のエンドポイントは音声も結果も保存しない。「ログ保存あり」は保存し、一部を学習に使うことがある [S39](https://acp.amivoice.com/faq/) | `fetch` で multipart/form-data を POST [S37](https://docs.amivoice.com/amivoice-api/manual/sync-http-interface) |
| 9. iPhone の端末内（Web Speech API / SFSpeechRecognizer） | 未確認 | 無料。Apple は回数の制限があると書いている [S43](https://developer.apple.com/documentation/speech/sfspeechrecognizer) | 該当なし | Web Speech API は既定で端末のマイクを聞く [S42](https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition/start)。SFSpeechRecognizer はネイティブの API [S43](https://developer.apple.com/documentation/speech/sfspeechrecognizer) | 不要 | 未確認。「言語によってはインターネット接続が必要」とある [S43](https://developer.apple.com/documentation/speech/sfspeechrecognizer) | Worker を通らない。いまの構成では使えない（3 章の 9） |

### 精度の公表値について

- 同じ条件で各社の日本語を比べた、信頼できる公開ベンチマークは見つからなかった。
- Groq は WER として `whisper-large-v3-turbo` 12%、`whisper-large-v3` 10.3% を載せている。言語別の内訳はない [S19](https://console.groq.com/docs/speech-to-text)。
- OpenAI は turbo モデルについて「large-v2 と同程度。タイ語や広東語では劣化が大きい」と書いている。日本語への言及はない [S45](https://github.com/openai/whisper/discussions/2363)。
- OpenAI のガイドには WER の数値がない [S14](https://developers.openai.com/api/docs/guides/speech-to-text)。Cloudflare の `openai/gpt-4o-transcribe` のページは「元の Whisper より WER が改善」と紹介するが、数値はない [S8](https://developers.cloudflare.com/ai/models/openai/gpt-4o-transcribe/)。
- xAI のページに精度の主張はない [S12](https://docs.grok.com/developers/model-capabilities/audio/speech-to-text)。AmiVoice のページは「日本語の高い認識精度」と書くが、全体の認識率の数値はない [S40](https://acp.amivoice.com/amivoice_api/)。
- Deepgram、Google の日本語の精度の数値は、今回は確認していない（未確認）。
- 二次情報として、DevelopersIO の記事（2026-09-01）がある。FLEURS の日本語 test 650 件を、ローカルの GPU で評価している。正規化後の CER は Whisper large-v3 が 4.49%、large-v3-turbo が 4.81%。筆者は「比較的明瞭な読み上げ音声であり、雑音や自由発話を含む実運用の精度を示すものではない」と注記している [S46](https://dev.classmethod.jp/articles/japanese-asr-l40s-fleurs-benchmark/)。Cloudflare 上の実装で測った値ではない。
- 以上から、このプロジェクトの音声（グラスのマイク、短い質問、固有名詞）での精度は、自分で測るしかない。

### 応答時間の公表値について

- Groq は speed factor として turbo 216、v3 189 を載せている [S19](https://console.groq.com/docs/speech-to-text)。これはベンダーの値で、通信や待ち行列の時間は含まない。
- Cloudflare の `openai/gpt-4o-transcribe` のページは、言語を指定すると精度と応答時間が良くなると書いている [S8](https://developers.cloudflare.com/ai/models/openai/gpt-4o-transcribe/)。
- 5〜30 秒の音声を 1 回で送ったときの応答時間について、ほかに信頼できる公表値は確認できなかった（未確認）。6 章の実験で測る。

### 未確認の項目（まとめ）

- Workers AI の Whisper が raw PCM をそのまま受けるか。受け付けるコンテナ形式とサイズ上限。課金の端数処理。
- Workers Free プランの CPU 時間 10 ms で、WAV 化と base64 変換が収まるか。
- Cloudflare 版の nova-3 で日本語（`ja`）が使えるか。raw PCM を渡せるか。base64 変換を省けるか。サイズ上限。
- 第三者モデル（`openai/gpt-4o-transcribe`、`xai/grok-stt`）の利用に Workers Paid が要るか。クレジットの最低購入額。課金の端数処理。`openai/gpt-4o-transcribe` のサイズ上限。
- `xai/grok-stt` の数字の整形（`format`）が日本語で使えるか。xAI を直接使う場合のデータ保持。
- OpenAI 側で停止予定のモデルが、Cloudflare のカタログでいつまで使えるか。
- Groq の Free プランの上限値とカード登録の要否。raw PCM の可否。
- Deepgram の `mip_opt_out` による料金の変化。録音済み API での raw PCM の可否とサイズ上限。キーターム指定の日本語対応。
- Google Speech-to-Text を Worker から呼ぶときの認証方法。V2 の無料枠。ヘッダーなしの LINEAR16 をそのまま送れるか。
- Gemini の raw PCM の扱い、有料枠のデータ保持期間。
- AmiVoice のカード登録の要否、料金表の税の扱い。
- Web Speech API の `start(audioTrack)` が iOS の WebKit で使えるか。Even Realities アプリの Info.plist に `NSSpeechRecognitionUsageDescription` があるか。端末内認識の日本語対応とデータの扱い。
- 各社の日本語の精度と、短い音声での応答時間。

## 3. 各案のメリット・デメリット

### 1. Workers AI `@cf/openai/whisper-large-v3-turbo`

メリット

- 新しい契約も API キーも要らない。Worker に AI binding を足し、`env.AI.run()` で呼ぶ [S9](https://developers.cloudflare.com/ai-gateway/features/unified-billing/)。
- 無料枠（1 日 10,000 neurons）に収まる。試算の利用量は 1 日約 350 neurons [S3](https://developers.cloudflare.com/workers-ai/platform/pricing/)。
- Zero data retention と明記されている [S1](https://developers.cloudflare.com/workers-ai/models/whisper-large-v3-turbo/)。
- `language`、`initial_prompt`、`prefix`、`vad_filter` を指定できる。無音での誤出力を抑えるための閾値も指定できる [S1](https://developers.cloudflare.com/workers-ai/models/whisper-large-v3-turbo/)。
- 同じ binding で、モデル名と入力の形を変えれば nova-3 や第三者モデルに切り替えられる [S9](https://developers.cloudflare.com/ai-gateway/features/unified-billing/)。

デメリット

- 日本語の精度の公表値がない。turbo はデコーダーを 4 層に減らしたモデルで、言語によっては劣化が大きいと OpenAI が書いている [S45](https://github.com/openai/whisper/discussions/2363)。
- 入力の仕様がページに書かれていない [S1](https://developers.cloudflare.com/workers-ai/models/whisper-large-v3-turbo/) [S2](https://developers.cloudflare.com/workers-ai/models/whisper-large-v3-turbo/schema-input.json)。raw PCM の可否、対応コンテナ、サイズ上限は試すまで分からない（未確認）。
- 固有名詞の補正は `initial_prompt` だけである。キーターム専用の項目はない [S1](https://developers.cloudflare.com/workers-ai/models/whisper-large-v3-turbo/)。
- パラメーターの説明に、無音区間が誤出力（ハルシネーション）の原因になりうるとある [S1](https://developers.cloudflare.com/workers-ai/models/whisper-large-v3-turbo/)。無音や雑音での挙動は確認が要る。
- base64 にするので、Worker の CPU 時間とメモリを使う。Free プランの 10 ms に収まるかは未確認 [S4](https://developers.cloudflare.com/workers/platform/limits/)。

### 2. Workers AI `@cf/deepgram/nova-3`

メリット

- 1 と同じく、新しい契約も API キーも要らない。同じ `env.AI.run()` で呼ぶ [S9](https://developers.cloudflare.com/ai-gateway/features/unified-billing/)。
- `keyterm` と `keywords` で用語を補正できる [S5](https://developers.cloudflare.com/workers-ai/models/nova-3/)。
- Zero data retention と明記されている [S5](https://developers.cloudflare.com/workers-ai/models/nova-3/)。
- 試算の利用量（1 日約 3,545 neurons）なら無料枠に収まる [S3](https://developers.cloudflare.com/workers-ai/platform/pricing/)。
- スキーマ上の入力は base64 文字列ではなく、`body` と `contentType` のオブジェクトである [S6](https://developers.cloudflare.com/workers-ai/models/nova-3/schema-input.json)。base64 変換を省ける可能性がある（未確認）。

デメリット

- Cloudflare 版で日本語が使えるかが未確認である。ページに言語一覧がない [S5](https://developers.cloudflare.com/workers-ai/models/nova-3/)。
- 単価が Whisper の約 10 倍（472.73 対 46.63 neurons）[S3](https://developers.cloudflare.com/workers-ai/platform/pricing/)。1 日 50 問がすべて 30 秒だと 11,818 neurons になり、無料枠を超える。
- スキーマにサンプルレートの項目がない [S6](https://developers.cloudflare.com/workers-ai/models/nova-3/schema-input.json)。raw PCM は渡せない可能性がある。その場合は WAV にする。
- 日本語の精度の公表値は確認できていない（未確認）。Cloudflare のページにも記載はない [S5](https://developers.cloudflare.com/workers-ai/models/nova-3/)。

### 3. OpenAI の API を直接（`gpt-transcribe`、`gpt-4o-transcribe`、`gpt-4o-mini-transcribe`、`whisper-1`）

メリット

- `prompt` で文脈や用語を渡せる。`gpt-transcribe` は `keywords` と複数の言語ヒントも受ける [S14](https://developers.openai.com/api/docs/guides/speech-to-text)。
- API のデータは既定で学習に使われない。文字起こしのエンドポイントは不正監視ログの保持もない [S17](https://developers.openai.com/api/docs/guides/your-data)。
- 入力形式と 25 MB の上限が明記されている [S14](https://developers.openai.com/api/docs/guides/speech-to-text)。
- 料金が 1 分 $0.003〜$0.006 と明示されている [S15](https://developers.openai.com/api/docs/pricing)。

デメリット

- OpenAI API のアカウント、API キー、課金設定が新しく要る。
- `whisper-1`、`gpt-4o-transcribe`、`gpt-4o-mini-transcribe` は 2027-02-26 に停止予定である。後継は `gpt-transcribe` [S16](https://developers.openai.com/api/docs/deprecations)。いまから組むなら `gpt-transcribe` が対象になる。
- raw PCM は受け付ける形式の一覧にない [S14](https://developers.openai.com/api/docs/guides/speech-to-text)。Worker で WAV ヘッダーを付ける必要がある。
- 無料枠の記載がない [S15](https://developers.openai.com/api/docs/pricing)。
- 日本語の精度の数値は、ガイドにもモデルページにもない [S14](https://developers.openai.com/api/docs/guides/speech-to-text) [S18](https://developers.openai.com/api/docs/models/gpt-transcribe)。

### 4. binding 経由の第三者モデル（`openai/gpt-4o-transcribe`、`xai/grok-stt`）

メリット

- 契約先は Cloudflare のままで、1 や 2 と同じ `env.AI.run()` で呼べる [S9](https://developers.cloudflare.com/ai-gateway/features/unified-billing/)。プロバイダーの API キーを持たなくてよい。
- `xai/grok-stt` は raw PCM を受ける（`audio_format: pcm` と `sample_rate` を指定）[S7](https://developers.cloudflare.com/ai/models/xai/grok-stt/)。WAV 化が要らない。
- `xai/grok-stt` は `keyterm` で固有名詞を補正できる。100 語まで [S7](https://developers.cloudflare.com/ai/models/xai/grok-stt/)。
- `xai/grok-stt` は 1 分 $0.001667 で、有料の案の中では安い [S7](https://developers.cloudflare.com/ai/models/xai/grok-stt/)。Bot が Grok なので、記事の題材としても筋が通る。
- どちらも Zero data retention の表示がある [S7](https://developers.cloudflare.com/ai/models/xai/grok-stt/) [S8](https://developers.cloudflare.com/ai/models/openai/gpt-4o-transcribe/)。

デメリット

- 無料枠がない。前払いクレジットの購入が必要で、購入時に 5% の手数料がかかる。プリペイドではないクレジットカードかデビットカードが要る [S9](https://developers.cloudflare.com/ai-gateway/features/unified-billing/)。
- AI Gateway の認証設定が要る。Zero data retention は Gateway のログを止めない。ログの設定は別に見直す必要がある [S9](https://developers.cloudflare.com/ai-gateway/features/unified-billing/)。
- `openai/gpt-4o-transcribe` は、OpenAI 側で 2027-02-26 に停止予定のモデルである [S16](https://developers.openai.com/api/docs/deprecations)。Cloudflare のカタログでの扱いは未確認。カタログの一覧に `gpt-transcribe` は見当たらなかった [S11](https://developers.cloudflare.com/ai/models/)。
- `xai/grok-stt` の `language` は数字などの整形（`format`）のための項目で、認識する言語を固定するものではない [S7](https://developers.cloudflare.com/ai/models/xai/grok-stt/)。日本語の精度の公表値もない [S12](https://docs.grok.com/developers/model-capabilities/audio/speech-to-text)。
- 対応言語数の記載が Cloudflare（25）と xAI（38+）で食い違っている [S7](https://developers.cloudflare.com/ai/models/xai/grok-stt/) [S12](https://docs.grok.com/developers/model-capabilities/audio/speech-to-text)。

補足: xAI の API を直接呼ぶ場合は $0.10/時間で、単価は binding 経由と同じ水準である [S13](https://docs.grok.com/developers/models)。ただし xAI API のアカウントと課金設定が新しく要る。

### 5. Groq（`whisper-large-v3`、`whisper-large-v3-turbo`）

メリット

- 単価が安い。turbo は $0.04/時間、v3 は $0.111/時間 [S19](https://console.groq.com/docs/speech-to-text)。
- turbo ではない `whisper-large-v3` を選べる。Workers AI のカタログにある large-v3 系は turbo である [S11](https://developers.cloudflare.com/ai/models/)。
- 速度の指標（speed factor 216 と 189）を公表している [S19](https://console.groq.com/docs/speech-to-text)。
- 既定でデータを保持しない。Zero Data Retention の設定もある [S21](https://console.groq.com/docs/your-data)。
- OpenAI 互換の API で、`language` と `prompt`（224 トークンまで）を指定できる [S19](https://console.groq.com/docs/speech-to-text)。

デメリット

- Groq のアカウントと API キーが新しく要る。
- 10 秒未満のリクエストは 10 秒として課金される [S19](https://console.groq.com/docs/speech-to-text)。5 秒の質問は 2 倍の扱いになる。
- raw PCM の可否は記載がない（未確認）。対応形式の一覧は wav などのコンテナである [S19](https://console.groq.com/docs/speech-to-text)。
- 公表している WER は言語別ではない [S19](https://console.groq.com/docs/speech-to-text)。日本語の値は分からない。
- Free プランの上限値とカード登録の要否は確認できていない（未確認）[S20](https://console.groq.com/docs/rate-limits)。

### 6. Deepgram の API を直接

メリット

- Nova-3 が日本語（`ja`）に対応している [S23](https://developers.deepgram.com/docs/models-languages-overview)。
- $200 の無料クレジットがある。期限なし、カード登録不要 [S22](https://deepgram.com/pricing)。試算の利用量なら長く持つ。
- 秒単位の課金で、切り上げがない [S22](https://deepgram.com/pricing)。
- `keyterm` で用語を補正できる。1 リクエスト 500 トークンまで [S25](https://developers.deepgram.com/docs/keyterm)。

デメリット

- Deepgram のアカウントと API キーが新しく要る。
- 既定ではモデル改善プログラムに参加し、音声と結果が保持される。止めるには `mip_opt_out=true` を付ける。料金への影響は未確認 [S26](https://developers.deepgram.com/trust-security/your-data) [S27](https://developers.deepgram.com/reference/speech-to-text/listen-pre-recorded)。
- `language` の既定は `en` である [S27](https://developers.deepgram.com/reference/speech-to-text/listen-pre-recorded)。`ja` の指定を忘れると英語として処理される。
- キーターム指定は 1 分 $0.0013 の追加料金 [S22](https://deepgram.com/pricing)。日本語で使えるかはページから確認できなかった（未確認）[S25](https://developers.deepgram.com/docs/keyterm)。
- 録音済み API が raw PCM を受けるかは明記がない（未確認）[S24](https://developers.deepgram.com/docs/encoding)。

### 7. Google（Cloud Speech-to-Text、Gemini の音声入力）

メリット

- Speech-to-Text は `ja-JP` に対応し、モデルを選べる。`chirp_2` や `chirp_3` はモデル適応にも対応する [S31](https://docs.cloud.google.com/speech-to-text/docs/speech-to-text-supported-languages)。
- Speech-to-Text は LINEAR16 に対応し、16,000 Hz を音声向けとして勧めている [S29](https://docs.cloud.google.com/speech-to-text/docs/encoding)。ヘッダーなしの raw PCM をそのまま送れるかは、ページの記述が食い違っており未確認。
- Speech-to-Text は既定で音声も結果も記録しない [S32](https://docs.cloud.google.com/speech-to-text/docs/data-logging)。
- Gemini は音声 1 分が 1,920 トークンで、入力の単価が低い [S33](https://aistudio.google.com/docs/pricing) [S34](https://aistudio.google.com/docs/audio)。指示文で出力の形を指定できる。

デメリット

- Google Cloud のプロジェクトと課金設定、または Gemini API のキーが新しく要る。
- Speech-to-Text は 1 分 $0.016 で、今回の案の中では高い [S28](https://cloud.google.com/speech-to-text/pricing)。
- Worker から Speech-to-Text を呼ぶときの認証方法を確認できていない（未確認）。
- Gemini は汎用の生成モデルである。公式ドキュメントは、リアルタイムの文字起こしを行う専用の音声認識には Cloud Speech-to-Text を勧めている [S34](https://aistudio.google.com/docs/audio)。今回はリアルタイムではないが、聞こえた通りに書かず言い換える可能性は、実験で確かめる必要がある。
- Gemini の無料枠は、データが製品改善に使われる [S33](https://aistudio.google.com/docs/pricing)。

### 8. AmiVoice API

メリット

- raw PCM（16 kHz、16 bit、リトルエンディアン、モノラル）をそのまま送れる。`c=LSB16K` を指定する [S36](https://docs.amivoice.com/amivoice-api/manual/audio-format)。
- 日本語に対応し、`profileWords` による単語登録ができる [S37](https://docs.amivoice.com/amivoice-api/manual/sync-http-interface) [S40](https://acp.amivoice.com/amivoice_api/)。
- エンジンごとに毎月 60 分の無料枠がある。課金は発話区間だけである [S35](https://acp.amivoice.com/price/)。
- 「ログ保存なし」のエンドポイントは、音声も結果もサーバーに保存しない [S39](https://acp.amivoice.com/faq/)。

デメリット

- AmiVoice のユーザー登録が新しく要る [S39](https://acp.amivoice.com/faq/)。カード登録の要否は未確認。
- 単価は今回の案の中で高い。ログ保存なしは 148.5 円/時間 [S35](https://acp.amivoice.com/price/)。
- 試算の利用量（月 225 分）は無料枠の 60 分を超える。
- 認識率の数値は公表されていない [S40](https://acp.amivoice.com/amivoice_api/)。
- 「ログ保存あり」にすると安くなるが、音声の一部が学習に使われることがある [S39](https://acp.amivoice.com/faq/)。

### 9. iPhone の端末内（Web Speech API / SFSpeechRecognizer）

メリット

- 使えるなら料金がかからない [S43](https://developer.apple.com/documentation/speech/sfspeechrecognizer)。
- 音声を Worker に送らずに済む。
- 端末内で処理できる場合は、通信の往復が減る。

デメリット

- SFSpeechRecognizer はネイティブの Speech フレームワークの API である [S43](https://developer.apple.com/documentation/speech/sfspeechrecognizer)。WebView の JavaScript からは直接呼べない。Even Hub のドキュメントに、文字起こしを返す API やネイティブへの橋渡しは載っていない [S44](https://hub.evenrealities.com/docs/build/device-apis)。
- Web Speech API は WKWebView に存在はする。ただし WebKit は内部で Speech フレームワークを使うため、ホストアプリの Info.plist に `NSSpeechRecognitionUsageDescription` が必要になる。無いと `service-not-allowed` で失敗する [S41](https://bugs.webkit.org/show_bug.cgi?id=239816)。Even Realities アプリにこの設定があるかは未確認で、こちらでは変更できない。
- より大きな問題は入力である。音声はグラスのマイクから SDK のイベントで PCM として届く [S44](https://hub.evenrealities.com/docs/build/device-apis)。Web Speech API は既定で端末のマイクを聞く。音声トラックを渡す `start(audioTrack)` は仕様にあるが「Limited availability」で、iOS の WebKit での対応は未確認 [S42](https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition/start)。
- Apple は、1 回の音声を 1 分までとし、端末やアプリごとの回数を制限すると書いている。言語によってはインターネット接続が必要ともある [S43](https://developer.apple.com/documentation/speech/sfspeechrecognizer)。

結論として、いまの構成（他社アプリの中の WebView、音声はグラスから PCM で届く）では採用できない。

## 4. 月額の試算

条件は 1 日 30 問、平均 15 秒、1 か月 30 日。

- 1 日: 30 × 15 秒 = 450 秒 = 7.5 分
- 1 か月: 7.5 分 × 30 日 = 225 分 = 3.75 時間（13,500 秒、900 問）
- 上限の目安: 50 問 × 30 秒 = 25 分/日 = 750 分/月

| 案 | 計算 | 月額 |
| --- | --- | --- |
| 1. Workers AI Whisper turbo | 7.5 分 × 46.63 = 349.7 neurons/日。無料枠 10,000 の 3.5% [S3](https://developers.cloudflare.com/workers-ai/platform/pricing/) | $0。無料枠が無いと仮定すると 225 × $0.000513 = $0.12 |
| 1. 同、上限の目安 | 25 分 × 46.63 = 1,165.8 neurons/日。無料枠の 11.7% | $0 |
| 2. Workers AI nova-3 | 7.5 分 × 472.73 = 3,545.5 neurons/日。無料枠の 35.5% [S3](https://developers.cloudflare.com/workers-ai/platform/pricing/) | $0。無料枠が無いと仮定すると 225 × $0.0052 = $1.17 |
| 2. 同、上限の目安 | 25 分 × 472.73 = 11,818.3 neurons/日。1,818.3 neurons の超過 | Workers Paid（月 $5 [S47](https://developers.cloudflare.com/workers/platform/pricing/)）が必要。超過分は 1,818.3 ÷ 1,000 × $0.011 = $0.02/日 [S3](https://developers.cloudflare.com/workers-ai/platform/pricing/) |
| 3. OpenAI `gpt-transcribe` | 225 × $0.0045 [S15](https://developers.openai.com/api/docs/pricing) | $1.01 |
| 3. OpenAI `gpt-4o-transcribe` / `whisper-1` | 225 × $0.006 [S15](https://developers.openai.com/api/docs/pricing) | $1.35 |
| 3. OpenAI `gpt-4o-mini-transcribe` | 225 × $0.003 [S15](https://developers.openai.com/api/docs/pricing) | $0.68 |
| 4a. binding 経由 `openai/gpt-4o-transcribe` | 225 × $0.006 = $1.35。手数料 5% を足して × 1.05 [S8](https://developers.cloudflare.com/ai/models/openai/gpt-4o-transcribe/) [S9](https://developers.cloudflare.com/ai-gateway/features/unified-billing/) | $1.42 |
| 4b. binding 経由 `xai/grok-stt` | 225 × $0.001667 = $0.375。手数料 5% を足して × 1.05 [S7](https://developers.cloudflare.com/ai/models/xai/grok-stt/) [S9](https://developers.cloudflare.com/ai-gateway/features/unified-billing/) | $0.39 |
| 4c. xAI を直接 | 3.75 時間 × $0.10 [S13](https://docs.grok.com/developers/models) | $0.38 |
| 5. Groq `whisper-large-v3-turbo` | 3.75 時間 × $0.04 [S19](https://console.groq.com/docs/speech-to-text) | $0.15 |
| 5. Groq `whisper-large-v3` | 3.75 時間 × $0.111 [S19](https://console.groq.com/docs/speech-to-text) | $0.42 |
| 6. Deepgram Nova-3（単一言語） | 225 × $0.0043 [S22](https://deepgram.com/pricing) | $0.97。無料クレジット $200 から引かれる |
| 6. 同、キーターム指定あり | 225 × ($0.0043 + $0.0013) [S22](https://deepgram.com/pricing) | $1.26。同上 |
| 7a. Google Speech-to-Text V2 | 225 × $0.016 [S28](https://cloud.google.com/speech-to-text/pricing) | $3.60 |
| 7a. Google Speech-to-Text V1 | (225 − 60) × $0.016（データログあり）。(225 − 60) × $0.024（なし）[S28](https://cloud.google.com/speech-to-text/pricing) | $2.64 または $3.96 |
| 7b. Gemini 2.5 Flash-Lite | 入力 225 × 1,920 = 432,000 トークン × $0.30 ÷ 100 万 = $0.13。出力は 1 問 60 トークンと仮定し、900 × 60 = 54,000 トークン × $0.40 ÷ 100 万 = $0.02 [S33](https://aistudio.google.com/docs/pricing) [S34](https://aistudio.google.com/docs/audio) | 約 $0.15。指示文のトークンは含まない。無料枠なら $0 |
| 8. AmiVoice（ログ保存なし） | (225 − 60) 分 = 9,900 秒 × 0.04125 円 [S35](https://acp.amivoice.com/price/) | 約 408 円 |
| 8. AmiVoice（ログ保存あり） | 9,900 秒 × 0.0275 円 [S35](https://acp.amivoice.com/price/) | 約 272 円 |
| 9. 端末内 | 該当なし | $0。ただし使えない |

補足

- Groq は 10 秒未満を 10 秒として課金する [S19](https://console.groq.com/docs/speech-to-text)。5 秒の質問が多いと、上の額より増える。
- AmiVoice は発話区間だけが課金対象である [S35](https://acp.amivoice.com/price/)。上の額は音声の全長で計算したので、実際はこれ以下になる。
- Deepgram の $200 [S22](https://deepgram.com/pricing) は、$0.97/月 の利用なら計算上 200 か月を超える。
- 4a と 4b はクレジットの最低購入額が未確認である。月額より、最初に入れる額のほうが大きくなる可能性がある。
- この利用量では、どの案も月 $4 未満である。料金の差より、新規契約の有無、入力形式、精度のほうが選定に効く。

## 5. 選定

### 最初に試す案: Workers AI `@cf/openai/whisper-large-v3-turbo`

理由は 3 つある。

1. 新しい契約先が要らない。いまの Cloudflare アカウントと Worker に AI binding を足すだけで試せる。API キーの管理も増えない。
2. 無料枠で利用量をまかなえる。試算では 1 日約 350 neurons で、枠の 3.5% である。上限の目安でも 11.7% に収まる [S3](https://developers.cloudflare.com/workers-ai/platform/pricing/)。
3. 同じ binding でモデルを差し替えられる。Whisper が足りなければ、モデル名と入力の組み立てを変えるだけで次の候補を試せる [S9](https://developers.cloudflare.com/ai-gateway/features/unified-billing/)。

これは「一番精度が高いから選ぶ」という判断ではない。日本語の精度を示す公表値は無い。試すコストが最も低いので、最初に実測する。

### 切り替えを判断する基準

6 章の実験で次を測る。数値は案であり、実験の前に確定する。

| 観点 | 測り方 | 合格の案 |
| --- | --- | --- |
| 意味の保持 | 静かな場所で読む 9 文（No.1〜9）のうち、聞き返さずに Bot へ渡せる文の数 | 9 文中 8 文以上 |
| 固有名詞 | No.4 と No.5 の固有名詞 4 語（Even G2、Cloudflare Workers、オギコ、田中）。`initial_prompt` に語を入れた状態で数える | 4 語中 3 語以上 |
| 数字と日付 | No.6 と No.7 の数字が、意味の変わらない形で出るか | 2 文とも正しい |
| 応答時間 | 録音の停止から WebView に文字が届くまで。15 秒前後の音声で測る | 中央値 3 秒以内、最大 6 秒以内 |
| 無音 | No.12（無音 5 秒）で、文が返らないこと | 空か、無視できる出力 |
| 小声と騒音 | No.10 と No.11。条件が悪いので参考として記録する | 2 文中 1 文以上で意味が保たれる |
| 実行環境 | Worker がエラーなく返すか。CPU 時間が Free プランの上限に収まるか [S4](https://developers.cloudflare.com/workers/platform/limits/) | すべてのリクエストが成功 |

どれかを満たさないときは、まず設定で直るかを見る（`language: "ja"`、`initial_prompt`、`vad_filter`）[S1](https://developers.cloudflare.com/workers-ai/models/whisper-large-v3-turbo/)。それでも満たさなければ次の候補に進む。

### 2 番目の候補: Workers AI `@cf/deepgram/nova-3`

- 理由: 1 と同じ binding で呼べる。新しい契約もクレジットの購入も要らない。Zero data retention である [S5](https://developers.cloudflare.com/workers-ai/models/nova-3/)。試算の利用量なら無料枠の 35.5% で収まる [S3](https://developers.cloudflare.com/workers-ai/platform/pricing/)。`keyterm` があり、固有名詞の基準を満たせなかったときの対策になる [S5](https://developers.cloudflare.com/workers-ai/models/nova-3/)。
- 前提: Cloudflare 版で日本語が使えること。これは未確認なので、実験の最初に 1 回だけ `language: "ja"` で呼んで確かめる。
- 弱点: 1 日 50 問がすべて 30 秒になると無料枠を超え、Workers Paid が必要になる [S3](https://developers.cloudflare.com/workers-ai/platform/pricing/)。

nova-3 が日本語で使えなかった場合は、`xai/grok-stt` を binding 経由で試す。raw PCM をそのまま渡せる。`keyterm` がある。月額は約 $0.39 で済む [S7](https://developers.cloudflare.com/ai/models/xai/grok-stt/)。ただし前払いクレジットの購入と AI Gateway の設定が要る [S9](https://developers.cloudflare.com/ai-gateway/features/unified-billing/)。Bot が Grok なので記事の題材にもなるが、それは選定の理由には入れない。

`openai/gpt-4o-transcribe` は候補から外す。OpenAI 側で 2027-02-26 に停止予定のモデルだからである [S16](https://developers.openai.com/api/docs/deprecations)。

Cloudflare の外に出る場合の順番は、ここでは決めない。raw PCM を送れて日本語向けである AmiVoice [S36](https://docs.amivoice.com/amivoice-api/manual/audio-format) と、無料クレジットがあり日本語に対応する Deepgram [S22](https://deepgram.com/pricing) [S23](https://developers.deepgram.com/docs/models-languages-overview) が候補になる。どちらも新しいアカウントが要る。

## 6. 実験計画

### 準備（発話の前に確かめること）

1. Worker に AI binding を追加し、`POST /v1/transcriptions` で raw PCM を受け取る。
2. raw PCM をそのまま base64 にして Whisper に渡し、結果を見る。次に 44 バイトの WAV ヘッダーを付けて渡し、結果を比べる。どちらで動くかを記録する。
3. Worker の CPU 時間を記録する。Free プランの 10 ms に収まるかを見る [S4](https://developers.cloudflare.com/workers/platform/limits/)。
4. nova-3 を `language: "ja"` で 1 回だけ呼び、日本語が返るかを見る。

### 条件

- 録音はグラスのマイクで行う。実機（iPhone と G2）を使う。
- 設定 A: `language: "ja"` だけ。
- 設定 B: A に `initial_prompt`（固有名詞を並べた短い文）と `vad_filter: true` を足す。
- 各文を設定 A と B で 1 回ずつ読む。時間があれば 3 回ずつに増やし、ばらつきを見る。

### 読み上げる文

| No. | 種類 | 読み上げる文 | 見る点 |
| --- | --- | --- | --- |
| 1 | 短い質問 | 今日の予定を教えて | 基本の動作 |
| 2 | 短い質問 | 明日の東京の天気は？ | 疑問文、地名 |
| 3 | 長い質問（20 秒前後） | 来週の水曜日に大阪へ出張するんだけど、朝いちばんの新幹線に乗るには何時に家を出ればいいか、乗り換えも含めて教えて | 長い文での脱落、途中の言いよどみ |
| 4 | 固有名詞（製品名） | Even G2 と Cloudflare Workers をつなぐ方法を調べて | 英字の製品名 |
| 5 | 固有名詞（人名、Bot 名） | オギコ、田中さんに明日のミーティングの件を伝えておいて | カタカナの名前、人名 |
| 6 | 数字と日付 | 12 月 24 日の 19 時半に 3 人で予約できる店を探して | 日付、時刻、人数 |
| 7 | 数字と金額 | 1 万 2,800 円の 15 パーセント引きはいくら？ | 桁、パーセント |
| 8 | 英語の外来語 | 次のスプリントのバックログとプルリクエストのレビュー状況をまとめて | カタカナ語の連続 |
| 9 | 英語まじり | TypeScript で fetch のタイムアウトを設定するには？ | 英単語の表記 |
| 10 | 小声 | 今日の予定を教えて（静かな場所で、ささやき声） | No.1 との差 |
| 11 | 騒がしい場所 | 明日の東京の天気は？（駅やカフェなど） | No.2 との差 |
| 12 | 無音 | 何も話さずに 5 秒録音する | 文が作られないか |

### 記録する項目

各回について次を表に残す。

| 項目 | 内容 |
| --- | --- |
| No. と設定 | 文の番号、設定 A か B、モデル名 |
| 認識結果 | 返ってきた文字列をそのまま貼る |
| 判定 | 意味が保たれたか（○ か ×）。× のときは何が違ったか |
| 固有名詞と数字 | 誤った語を書き出す |
| 録音の長さ | 秒 |
| 応答時間 | 録音の停止から WebView に文字が届くまでの秒数。Worker 内の `env.AI.run()` の所要時間も分けて記録する |
| 実行の情報 | HTTP ステータス、Worker の CPU 時間、エラーの内容 |
| 場所 | 静かな部屋、駅、カフェなど |

実験のあと、5 章の基準と照らして、Whisper のまま進むか nova-3 に進むかを決める。

## 6.5 実測で分かったこと（2026-12-12、案 1 の Workers AI Whisper）

上の表で「未確認」とした項目のうち、実際に動かして確かめたものを書く。合成音声（macOS の `say -v Kyoko`）と、シミュレーター経由の Mac のマイクで試した。グラスのマイクと人の声ではまだ試していない。

| 項目 | 結果 |
| --- | --- |
| 入力形式 | 44 バイトの WAV ヘッダーを付けて base64 にした文字列で通った。raw PCM をそのまま渡す形は試していない |
| 最大サイズ | 30 秒（960,000 バイト）を 1 回の POST で送って成功した |
| 応答時間（往復） | 2.6 秒の音声で 1.2〜5.7 秒、11 秒で 3.1〜5.5 秒、30 秒で 4.3〜5.3 秒。同じ音声でも数秒の幅がある |
| Worker の CPU 時間 | 2.6 秒の音声で 3 ms、30 秒の音声で 28 ms。Workers Free の上限は 1 リクエスト 10 ms なので、10 秒を超える音声は上限を超える計算になる。このときの呼び出しは成功したが、Free プランで続けて使えるかは未確認 |
| 合成音声の精度 | 日時、地名、カタカナ語を含む 30 秒の文まで、内容はすべて合っていた。差は句読点だけ |
| 無音 | VAD なしでは「ご視聴ありがとうございました」と返った。`vad_filter` を有効にすると空文字になった |
| 雑音だけ | VAD を有効にしていても、部屋の雑音 5.7 秒に対して「ありがとうございました」と返った。VAD は無音には効くが、雑音は通すことがある |
| 失敗 | 約 10 回に 1 回、0.5 秒で失敗が返った。原因は未取得。Worker 側で 1 回だけ再試行するようにした |

合成音声は発音が明瞭なので、上の精度は実力の上限に近い値である。記事に載せる精度の比較は、グラスのマイクで録った同じ音声を各サービスに通して測る（`next-steps.md` の「あとでやること」）。

## 6.6 実機での結果（2026-12-12、グラスのマイクと人の声）

案 1（Workers AI の Whisper large-v3-turbo、`language: "ja"`、VAD あり）で、6 章の表から 5 文を試した。

| 読み上げた文 | 認識結果 | 判定 | 停止から結果まで |
| --- | --- | --- | --- |
| 今日の予定を教えて | 今日の予定を教えてください。 | ○（語尾が丁寧形） | 5.0 秒（初回） |
| 明日の東京の天気は？ | 明日の東京の天気は? | ○ | 1.5 秒 |
| Even G2 と Cloudflare Workers をつなぐ方法を調べて | イーブンG2とクラウドフレアワーカーズをつなぐ方法を調べて、 | ○（製品名がカタカナ） | 1.6 秒 |
| 12 月 24 日の 19 時半に 3 人で予約できる店を探して | 12月24日の19時半に3人で予約できる店を探して | ○ | 1.5 秒 |
| （無音 5.9 秒） | 空文字 | ○ | 1.1 秒 |

- 5 章の基準（意味が保たれること）は 5 文とも満たした。Whisper のまま進む。
- 英字の製品名はカタカナで返る。Bot に渡す質問としては意味が通るが、表記をそろえたい場合は `initial_prompt` に製品名を入れる設定 B を試す余地がある。
- 試したのは静かな場所での 5 文だけである。小声、騒がしい場所、長い文、人名は未実施。

## 6.7 5 つの設定の比較（2026-12-12 夜、実機、グラスのマイクと人の声）

新しいアカウントを作らずに呼べる 5 つの設定に、同じ録音を通して比べた。録音 11 件（6 章の No.1〜10 と No.12。No.11 の騒がしい場所は未実施）。1 回の録音を中継が 5 つの設定に順番に通すので、5 つとも同じ音声を聞いている。生の結果は `stt-trials.jsonl`、機械的な集計は `stt-results.md` にある。

この節の数字は、各文 1 回ずつ・話者 1 人・静かな場所という小さな実験のものである。設定の優劣を確定する実験ではない。分かるのは「いまの本番の設定を変える理由が見つかったか」までである。

比べた設定:

| 記号 | 設定 | 料金（音声 1 分、定価） |
| --- | --- | --- |
| A | Whisper large-v3-turbo、無音除去あり（**本番の設定**） | $0.000513 |
| B | Whisper large-v3-turbo、無音除去なし | $0.000513 |
| C | A に固有名詞のヒント（`initial_prompt`）を足したもの | $0.000513 |
| D | Whisper（旧モデル。言語を指定できない） | $0.000453 |
| E | Deepgram Nova-3 | $0.0052 |

C のヒントは「Even G2、Cloudflare Workers、Grok、オギコ、TypeScript、プルリクエスト、バックログ。」で、No.5 の人名「田中」は入れていない。

### 結果 1: そのまま Bot に渡せるか

認識結果を 1 件ずつ読んで、3 段階で判定した。

- ○: 意味がそのまま通り、そのまま Bot に渡せる。漢字・かな・数字・英字の書き方の違いは問わない。
- △: 語の一部が崩れているが、文脈から元の語が分かる。
- ×: 重要な語が欠けるか別の語になっていて、そのままでは Bot に正しく伝わらない。または質問として渡せない形になっている。

判定の基準について。実験の前に決めていたのは「聞き返さずに Bot へ渡せるか」の ○ / × だけである（5 章）。△ と、この 3 段階の境界は、結果を見てから決めた。判定は、どの設定の結果かを知ったうえで人が読んで付けている。下の表の認識結果と `stt-trials.jsonl` で確かめられる。

| No. | 読んだ文 | A 本番 | B 無音除去なし | C ヒントつき | D 旧 Whisper | E Nova-3 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 今日の予定を教えて | ○ | ○ | ○ | △「今日はの予定を…」 | ○ |
| 2 | 明日の東京の天気は？ | ○ | ○ | ○ | ○ | ×「下の東京の天気は？」 |
| 3 | 来週の水曜日に大阪へ出張…（54 文字） | ○ | ○ | ○ | ×「大阪へ」→「お疲れ」ほか | ○ |
| 4 | Even G2 と Cloudflare Workers を… | ○ | ○ | ○ | △「イーブンジーツ」「ワーカー」 | △「つなぐ」→「つぐ」 |
| 5 | オギコ、田中さんに… | ×「戸高さん」 | ○ | ×「トタカさん」 | × | ×「義高、豊かさんや…」 |
| 6 | 12月24日の19時半に3人で… | ○ | ○ | ○ | ○ | ○ 漢数字 |
| 7 | 1万2,800円の15パーセント引きは… | ○「12,800円の15%引き」 | ○ | ○ | ×「7,2800円」「売り」 | ○ 漢数字 |
| 8 | 次のスプリントのバックログと… | ○ | ○ | ○ | × 語がつながって崩れる | ×「バックロゼ」「フルリクエスト」 |
| 9 | TypeScript で fetch のタイムアウト… | ○ | ○ | ○ | ○ カタカナ | ×「フェッチ」→「フェ」 |
| 10 | 今日の予定を教えて（小声） | ○ | ○ | ○ | × 同じ文を 14 回繰り返す | ○ |
| | **○ / △ / × の数（10 文）** | **9 / 0 / 1** | **10 / 0 / 0** | **9 / 0 / 1** | **3 / 2 / 5** | **5 / 1 / 4** |
| 12 | （無音 6 秒） | ○ 空 | ×「ご視聴ありがとうございました」 | ○ 空 | ×「Thank you very much for watching!」 | ○ 空 |

補足:

- D の No.10 は、文の意味そのものは残っているが、同じ文が 14 回並ぶので、そのまま Bot に渡せない。
- E の No.8 と No.9 は、どちらも技術用語が別の語になるか欠けている（「バックロゼ」「フルリクエスト」「フェ」）。Bot が文脈から補える可能性はあるが、確かめていないので × にした。

### 結果 2: 時間と費用

| 設定 | 1 回の時間（11 件の中央値） | 最小〜最大 | 11 録音（合計 66 秒）の費用 |
| --- | --- | --- | --- |
| A 本番 | 2.4 秒 | 1.1〜3.7 秒 | $0.000564（51.3 neurons、実測） |
| B 無音除去なし | 2.7 秒 | 1.0〜3.8 秒 | $0.000564（51.3 neurons、実測） |
| C ヒントつき | 1.8 秒 | 0.5〜5.3 秒 | $0.000564（51.3 neurons、実測） |
| D 旧 Whisper | 1.3 秒 | 0.9〜6.2 秒 | 約 $0.0005（定価からの概算。実測値は返らない） |
| E Nova-3 | 0.26 秒 | 0.18〜0.51 秒 | $0.00572（520 neurons、実測） |

- 時間は、中継がそのモデルを呼んでから結果を受け取るまで。5 つを毎回同じ順（A → B → C → D → E）で実行した値で、モデル単体の速さではない。A は毎回 1 番目に実行され、音声を base64 に変換する処理も A の時間に含まれる。順番の影響がどちら向きに出ているかは分からない。
- `stt-results.md` の時間の中央値は、無音を除いた 10 件で計算している。この表は 11 件なので、数字が少し違う。
- 費用の実測値は、モデルが応答に含めて返す課金単位（neurons）から計算した。A・B・C・E は定価からの概算と一致した。D は課金単位を返さない。
- 1 問（約 6 秒）あたり、Whisper turbo は約 $0.00005、Nova-3 は約 $0.0005。1 日 30 問なら、どちらも Workers AI の 1 日の無料枠（10,000 neurons）に収まる（Whisper turbo で約 140、Nova-3 で約 1,400 neurons）。**この使い方では、費用は選ぶ理由にならない。**
- この実験全体で使ったのは約 719 neurons。内訳は、実測できた 4 設定の合計 673.9 と、D の定価からの推計 約 45.3。1 日の無料枠の 7% ほど。

### 読み取れること

- **本番の設定（A）で、10 文中 9 文がそのまま Bot に渡せる形になった。** 落としたのは人名（「田中」→「戸高」）の 1 件。無音では何も返さなかった。
- **無音除去を外す（B）と、無音で「ご視聴ありがとうございました」が返った。** 話している文は 10 文とも ○ で、人名も合っていた。無音に文を作ることが分かったので、今回の用途では採用を見送る。
- **固有名詞のヒント（C）で、○ の数は増えなかった。** A と同じ 9 文で、改善は確認できなかった。A と違ったのは No.5 の書き方で、Bot の名前が「おぎこ」から「オギコ」に、人名が「戸高」から「トタカ」に変わった。どちらの設定でも「田中」にはならなかった（ヒントに「田中」は入れていない）。
  - 製品名（Even G2、Cloudflare Workers、TypeScript）は、ヒントなしの A でも英字で返った。同じ日の夕方に A で同じ文を読んだときは「イーブンG2とクラウドフレアワーカーズ」とカタカナで返っていた（6.6）。同じ設定でも回によって表記が変わる。
- **Nova-3（E）は速い。今回の中央値では A の約 9 倍。** ただし 10 文中 4 文が ×、1 文が △ だった。「明日」→「下」、「バックログ」→「バックロゼ」、「フェッチ」→「フェ」など。数字は漢数字で返る。
- **旧 Whisper（D）は、10 文中 5 文が × だった。** 小声の文を 14 回繰り返し、長い文では別の語に置き換わった。今回の用途では採用を見送る。
- **時間には、音声の長さだけでは説明できないばらつきがあった。** Whisper turbo は同じ 4 秒弱の音声で 0.5 秒のときも 3.4 秒のときもあり、11 秒の音声が 1.4 秒で返ることもあった。原因は測っていない。

### 5 章で決めていた基準との照合（本番の設定 A）

| 観点 | 基準 | 結果 |
| --- | --- | --- |
| 意味の保持 | No.1〜9 のうち 8 文以上 | 8 文（No.5 が ×）。満たした |
| 固有名詞 | ヒントに語を入れた状態で、4 語中 3 語以上 | C で 3 語（Even G2、Cloudflare Workers、オギコ）。ただし 4 語目の「田中」はヒントに入れていなかったので、基準どおりの条件では測れていない |
| 数字と日付 | No.6 と No.7 が意味の変わらない形で出る | 2 文とも正しい。満たした |
| 応答時間 | 15 秒前後の音声で、停止から表示まで中央値 3 秒以内・最大 6 秒以内 | この比較では測っていない（測ったのはモデルの呼び出し時間で、音声は 3.7〜11.3 秒）。参考: グラスでの実使用では停止から 1.1〜2.8 秒、初回のみ 5.0 秒（6.6 と `phase0-research.md`） |
| 無音 | 文が返らない | 空。満たした |
| 小声と騒音 | 2 文中 1 文以上 | 小声（No.10）は ○。騒音（No.11）は未実施 |
| 実行環境 | すべてのリクエストが成功 | 55 回の呼び出しはすべて成功。CPU 時間の基準は Workers Free 向けのもので、利用者のプランは Workers Paid |

### 判断

**本番の設定（A）を、いまは変えない。** 変える理由になる結果が出なかった、という判断である。A がほかより優れていると確かめたわけではない。

- A・B・C の ○ の数は 9・10・9 で、この件数では差があるとは言えない。
- B は無音に文を作った。C は改善が確認できず、ヒントの語が聞き取りにくい音声に混ざり込む副作用も測っていない。
- E は速いが、今回は語の取り違えが A より多かった。
- 人名の取り違え（No.5）は、5 設定中 4 設定で起きた。録音は保存していないので、発音が聞き取りにくかったのか、設定の差なのかは確かめられない。人名を含む質問では、確認画面で確かめて、違っていれば録り直す必要がある。

### この結果の限界

- **各文 1 回ずつ、話者 1 人、静かな場所。** 回ごとのばらつき（製品名の表記、No.5 の人名）は測れていない。○ の数の差は、設定の差とは限らない。
- **騒がしい場所（No.11）は未実施。**
- **短い文の読み上げが中心。** 自由に話した文や、15〜30 秒の長い発話には当てはまるとは限らない。
- **判定は、どの設定の結果かを知っている人が読んで付けた。** △ と 3 段階の境界は結果を見てから決めた。
- **Bot が実際に理解できたかは測っていない。** 「そのまま Bot に渡せるか」は読んだ人の見立てで、誤りを含む文を Bot に送って確かめてはいない。確認画面で直すのにかかる時間も測っていない。
- **時間は、5 つを固定の順で実行したときの値。** モデル単体の速さではなく、順番の影響の向きも分からない。
- **録音は保存していない。** 同じ音声で設定を変えて試し直すことはできない。

### 文字誤り率について

文字誤り率（`stt-results.md`）も機械的に計算した。設定の順位（A・B・C が低く、E が続き、D が高い）は上の判定と同じだが、数字は「そのまま Bot に渡せるか」とは一致しない。文字誤り率は、意味が変わらない書き方の違いも誤りに数えるからである。採点規則は結果を見る前に固定したので、後から直していない。主な例:

- No.3 の A・B・C・E の誤り 4 文字は、正解文の「いちばん」に対して「一番」と書いただけ。
- No.7 は「1万2,800円」に対する「12,800円」、「パーセント」に対する「%」が誤りに数えられる（厳密な値）。Nova-3 の「一万二千八百円」「十五」は、表記ゆれの一覧に入れていなかったので、許容した値でも誤りになる。
- No.8 では、表記ゆれを許す規則が「プルリクエスト」を英字に置き換えるため正解文が長くなり、「フルリクエスト」のような惜しい誤りの文字数が増える。許容した値のほうが厳密な値より悪くなっている。

日本語の文字起こしを文字誤り率だけで比べると、漢字・かな・数字・英字の書き分けに引きずられる。今回は、実験の前に決めていた「Bot に渡せるか」を主に見て、文字誤り率は参考にとどめた。

## 7. 出典

すべて 2026-12-12 に取得した。S46 は二次情報である。S41 は WebKit のバグ管理ページ、S42 は MDN、S45 は OpenAI の公式リポジトリの告知である。ほかは各社の公式ページである。

- S1: Cloudflare Workers AI: whisper-large-v3-turbo <https://developers.cloudflare.com/workers-ai/models/whisper-large-v3-turbo/>
- S2: Cloudflare Workers AI: whisper-large-v3-turbo の入力スキーマ <https://developers.cloudflare.com/workers-ai/models/whisper-large-v3-turbo/schema-input.json>
- S3: Cloudflare Workers AI: Pricing <https://developers.cloudflare.com/workers-ai/platform/pricing/>
- S4: Cloudflare Workers: Limits <https://developers.cloudflare.com/workers/platform/limits/>
- S5: Cloudflare Workers AI: nova-3 <https://developers.cloudflare.com/workers-ai/models/nova-3/>
- S6: Cloudflare Workers AI: nova-3 の入力スキーマ <https://developers.cloudflare.com/workers-ai/models/nova-3/schema-input.json>
- S7: Cloudflare モデルカタログ: xai/grok-stt <https://developers.cloudflare.com/ai/models/xai/grok-stt/>
- S8: Cloudflare モデルカタログ: openai/gpt-4o-transcribe <https://developers.cloudflare.com/ai/models/openai/gpt-4o-transcribe/>
- S9: Cloudflare AI Gateway: Unified Billing <https://developers.cloudflare.com/ai-gateway/features/unified-billing/>
- S10: Cloudflare Workers AI: Limits <https://developers.cloudflare.com/workers-ai/platform/limits/>
- S11: Cloudflare モデルカタログ（一覧） <https://developers.cloudflare.com/ai/models/>
- S12: xAI: Speech to Text（docs.x.ai から転送される） <https://docs.grok.com/developers/model-capabilities/audio/speech-to-text>
- S13: xAI: Models and Pricing <https://docs.grok.com/developers/models>
- S14: OpenAI: Speech to text ガイド <https://developers.openai.com/api/docs/guides/speech-to-text>
- S15: OpenAI: Pricing <https://developers.openai.com/api/docs/pricing>
- S16: OpenAI: Deprecations <https://developers.openai.com/api/docs/deprecations>
- S17: OpenAI: Data controls（Your data） <https://developers.openai.com/api/docs/guides/your-data>
- S18: OpenAI: gpt-transcribe モデルページ <https://developers.openai.com/api/docs/models/gpt-transcribe>
- S19: Groq: Speech to Text <https://console.groq.com/docs/speech-to-text>
- S20: Groq: Rate Limits <https://console.groq.com/docs/rate-limits>
- S21: Groq: Your Data <https://console.groq.com/docs/your-data>
- S22: Deepgram: Pricing <https://deepgram.com/pricing>
- S23: Deepgram: Models and Languages Overview <https://developers.deepgram.com/docs/models-languages-overview>
- S24: Deepgram: Encoding <https://developers.deepgram.com/docs/encoding>
- S25: Deepgram: Keyterm Prompting <https://developers.deepgram.com/docs/keyterm>
- S26: Deepgram: Your Data at Deepgram <https://developers.deepgram.com/trust-security/your-data>
- S27: Deepgram: Pre-recorded audio API リファレンス <https://developers.deepgram.com/reference/speech-to-text/listen-pre-recorded>
- S28: Google Cloud Speech-to-Text: Pricing <https://cloud.google.com/speech-to-text/pricing>
- S29: Google Cloud Speech-to-Text: Audio encodings <https://docs.cloud.google.com/speech-to-text/docs/encoding>
- S30: Google Cloud Speech-to-Text: Quotas and limits <https://docs.cloud.google.com/speech-to-text/quotas>
- S31: Google Cloud Speech-to-Text: Supported languages <https://docs.cloud.google.com/speech-to-text/docs/speech-to-text-supported-languages>
- S32: Google Cloud Speech-to-Text: Data logging <https://docs.cloud.google.com/speech-to-text/docs/data-logging>
- S33: Gemini API: Pricing（ai.google.dev から転送される） <https://aistudio.google.com/docs/pricing>
- S34: Gemini API: Audio understanding（ai.google.dev から転送される） <https://aistudio.google.com/docs/audio>
- S35: AmiVoice API: 料金 <https://acp.amivoice.com/price/>
- S36: AmiVoice API マニュアル: 音声フォーマット <https://docs.amivoice.com/amivoice-api/manual/audio-format>
- S37: AmiVoice API マニュアル: 同期 HTTP インタフェース <https://docs.amivoice.com/amivoice-api/manual/sync-http-interface>
- S38: AmiVoice API マニュアル: 制限事項 <https://docs.amivoice.com/amivoice-api/manual/limitations>
- S39: AmiVoice Cloud Platform: よくある質問 <https://acp.amivoice.com/faq/>
- S40: AmiVoice API 製品ページ <https://acp.amivoice.com/amivoice_api/>
- S41: WebKit Bugzilla 239816: Web Speech API doesn't work in WKWebView <https://bugs.webkit.org/show_bug.cgi?id=239816>
- S42: MDN: SpeechRecognition.start() <https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition/start>
- S43: Apple Developer: SFSpeechRecognizer <https://developer.apple.com/documentation/speech/sfspeechrecognizer>
- S44: Even Hub ドキュメント: Device APIs <https://hub.evenrealities.com/docs/build/device-apis>
- S45: OpenAI whisper リポジトリ: turbo モデルの告知（Discussion 2363） <https://github.com/openai/whisper/discussions/2363>
- S46: 二次情報: DevelopersIO「NVIDIA L40Sで日本語対応ASRモデルを比較してみた」（2026-09-01） <https://dev.classmethod.jp/articles/japanese-asr-l40s-fleurs-benchmark/>
- S47: Cloudflare Workers: Pricing <https://developers.cloudflare.com/workers/platform/pricing/>
