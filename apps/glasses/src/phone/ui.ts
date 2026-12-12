import { transcribe, whoami } from '../api/relay.ts'
import { isRecording, recordedSeconds, startRecording, stopRecording } from '../audio/recorder.ts'
import { formatStats } from '../audio/stats.ts'
import { getSettings, saveSettings, DEFAULT_BASE_URL, DEFAULT_FIXED_TEXT } from '../store/settings.ts'
import { onScreenChange, refresh } from '../glasses/app.ts'
import type { Screen } from '../glasses/state.ts'

function escapeHtml(str: string): string {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function describe(screen: Screen): string {
  switch (screen.kind) {
    case 'unconfigured': return '未設定: 接続先と端末トークンを保存してください'
    case 'idle': return '待機中（グラスでタップすると送信）'
    case 'sending': return '送信中…'
    case 'waiting': return `回答待ち (${screen.status}) request_id: ${screen.requestId}`
    case 'answer': return `回答あり (${screen.pages.length} ページ)`
    case 'error': return `エラー: ${screen.message.replace(/\n/g, ' ')}`
  }
}

export function mountPhoneUI(root: HTMLElement): void {
  const s = getSettings()
  root.innerHTML = `
    <style>
      * { box-sizing: border-box; margin: 0; padding: 0; }
      #app { max-width: 600px; margin: 0 auto; padding: 16px; display: block; }
      h1 { font-size: 20px; margin-bottom: 12px; color: #7fb8ff; }
      .card { background: #1e1e1e; border-radius: 8px; padding: 16px; margin-bottom: 16px; }
      label { display: block; font-size: 13px; color: #aaa; margin: 10px 0 4px; }
      input, textarea { width: 100%; background: #2a2a2a; border: 1px solid #444; color: #e5e5e5;
        border-radius: 4px; padding: 8px; font-size: 14px; }
      button { cursor: pointer; border: none; border-radius: 4px; padding: 10px 14px; font-size: 14px;
        width: 100%; margin-top: 10px; }
      #btn-save { background: #7fb8ff; color: #111; font-weight: bold; }
      #btn-test, #btn-mic { background: #2a4a6a; color: #7fb8ff; }
      #btn-mic.recording { background: #6a2a2a; color: #ffb0b0; }
      #btn-mic:disabled { opacity: 0.5; }
      label.check { display: flex; align-items: center; gap: 8px; }
      label.check input { width: auto; }
      .status { font-size: 13px; color: #bbb; margin-top: 8px; white-space: pre-wrap; word-break: break-all; }
      .note { font-size: 12px; color: #777; margin-top: 8px; }
    </style>
    <h1>Bot Relay 設定</h1>
    <div class="card">
      <div>グラスの状態</div>
      <div class="status" id="glasses-status">…</div>
    </div>
    <div class="card">
      <label for="base-url">中継サーバー URL</label>
      <input id="base-url" type="url" value="${escapeHtml(s.baseUrl)}" placeholder="${DEFAULT_BASE_URL}" />
      <label for="device-token">端末トークン</label>
      <input id="device-token" type="password" value="${escapeHtml(s.deviceToken)}" autocomplete="off" />
      <label for="fixed-text">タップで送る質問（Phase 2 固定文）</label>
      <textarea id="fixed-text" rows="2" placeholder="${DEFAULT_FIXED_TEXT}">${escapeHtml(s.fixedText)}</textarea>
      <button id="btn-save">保存</button>
      <button id="btn-test">接続テスト</button>
      <div class="status" id="test-status"></div>
      <div class="note">トークンはこの端末にだけ保存されます。アプリの配布物には含まれません。</div>
    </div>
    <div class="card">
      <div>マイク検証（Phase 3 実験）</div>
      <label class="check" for="mic-vad"><input id="mic-vad" type="checkbox" checked /> 無音を取り除いてから文字起こしする（VAD）</label>
      <button id="btn-mic">録音開始（グラスのマイク）</button>
      <div class="status" id="mic-status"></div>
      <div class="note">グラスに向かって話し、もう一度押すと止まります。最長 30 秒。音声と認識結果はサーバーに保存されません。</div>
    </div>
  `
  const $ = <T extends HTMLElement>(sel: string) => root.querySelector<T>(sel)!
  const statusEl = $('#glasses-status')
  const testEl = $('#test-status')

  onScreenChange(screen => {
    statusEl.textContent = describe(screen)
  })

  $('#btn-save').addEventListener('click', async () => {
    await saveSettings({
      baseUrl: $<HTMLInputElement>('#base-url').value.trim() || DEFAULT_BASE_URL,
      deviceToken: $<HTMLInputElement>('#device-token').value.trim(),
      fixedText: $<HTMLTextAreaElement>('#fixed-text').value.trim() || DEFAULT_FIXED_TEXT,
    })
    testEl.textContent = '保存しました'
    refresh()
  })

  $('#btn-test').addEventListener('click', async () => {
    testEl.textContent = '接続中…'
    try {
      const r = await whoami()
      testEl.textContent = `OK  origin=${r.origin ?? '(none)'}  cors_allowed=${r.cors_allowed}\nuser_agent=${r.user_agent ?? ''}`
    } catch (e) {
      testEl.textContent = `失敗: ${(e as Error).message}`
    }
  })

  mountMicSpike($<HTMLButtonElement>('#btn-mic'), $<HTMLInputElement>('#mic-vad'), $('#mic-status'))
}

/** Dev only (simulator has no way to click the phone UI): start, wait, stop, and mirror the result to the console. */
export function runMicSpikeForDev(seconds: number): void {
  if (!import.meta.env.DEV) return
  const button = document.querySelector<HTMLButtonElement>('#btn-mic')
  const out = document.querySelector<HTMLElement>('#mic-status')
  if (!button || !out) return
  new MutationObserver(() => console.log(`[mic-spike] ${out.textContent}`)).observe(out, { childList: true, characterData: true, subtree: true })
  setTimeout(() => button.click(), 1500)
  setTimeout(() => button.click(), 1500 + seconds * 1000)
}

/**
 * Phase 3 spike: record from the glasses mic, show what actually arrived (so "the mic sent nothing" can be told
 * apart from "the model misheard"), then send it to the relay and show the transcript and timings.
 */
function mountMicSpike(button: HTMLButtonElement, vadEl: HTMLInputElement, out: HTMLElement): void {
  const IDLE_LABEL = '録音開始（グラスのマイク）'
  let ticker: ReturnType<typeof setInterval> | null = null
  let busy = false

  const stopTicker = () => {
    if (ticker !== null) clearInterval(ticker)
    ticker = null
  }

  const finish = async () => {
    if (busy) return
    busy = true
    stopTicker()
    button.disabled = true
    button.classList.remove('recording')
    button.textContent = '文字起こし中…'
    const stoppedAt = performance.now()
    try {
      const rec = await stopRecording()
      if (!rec) return
      const header = `${formatStats(rec.stats)}${rec.capped ? '\n30 秒の上限で自動停止しました' : ''}`
      if (rec.pcm.length === 0) {
        out.textContent = header
        return
      }
      out.textContent = `${header}\n\n文字起こし中…`
      try {
        const t = await transcribe(rec.pcm, { vad: vadEl.checked })
        const total = ((performance.now() - stoppedAt) / 1000).toFixed(1)
        const text = t.text === '' ? '（何も認識されませんでした）' : `「${t.text}」`
        out.textContent = `${header}\n\n文字起こし: ${text}\n停止から結果まで ${total} 秒（うちモデル ${(t.elapsed_ms / 1000).toFixed(1)} 秒）/ VAD ${t.vad ? 'あり' : 'なし'}`
      } catch (e) {
        out.textContent = `${header}\n\n文字起こし失敗: ${(e as Error).message}`
      }
    } finally {
      busy = false
      button.disabled = false
      button.textContent = IDLE_LABEL
    }
  }

  button.addEventListener('click', async () => {
    if (busy) return
    if (isRecording()) {
      await finish()
      return
    }
    busy = true
    button.disabled = true
    out.textContent = 'マイクを開始しています…'
    try {
      await startRecording(() => void finish())
    } catch (e) {
      out.textContent = `開始失敗: ${(e as Error).message}`
      button.disabled = false
      busy = false
      return
    }
    busy = false
    button.disabled = false
    button.classList.add('recording')
    button.textContent = '停止して文字起こし'
    ticker = setInterval(() => {
      const { seconds, events } = recordedSeconds()
      out.textContent = `録音中… ${seconds.toFixed(1)} 秒ぶん受信（${events} イベント）`
    }, 500)
  })
}
