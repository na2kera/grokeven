import { compareTranscriptions, transcribe, whoami } from '../api/relay.ts'
import { TEST_SENTENCES } from '../audio/cer.ts'
import { recordedSeconds, startRecording, stopRecording } from '../audio/recorder.ts'
import { createMicSpike, exportTrials, type MicSpike, type SpikePhase } from '../audio/spike.ts'
import { getSettings, saveSettings, DEFAULT_BASE_URL, DEFAULT_FIXED_TEXT } from '../store/settings.ts'
import { beforeSettingsChange, onDiagnostics, onScreenChange, settingsChanged } from '../glasses/app.ts'
import type { Screen } from '../glasses/state.ts'

function escapeHtml(str: string): string {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function describe(screen: Screen): string {
  switch (screen.kind) {
    case 'unconfigured': return '未設定: 接続先と端末トークンを保存してください'
    case 'idle': return `待機中（グラスでタップすると${getSettings().inputMode === 'voice' ? '録音' : '送信'}）${screen.notice ? ` / ${screen.notice.replace(/\n/g, ' ')}` : ''}`
    case 'recording': return '録音中（グラスでタップすると完了）'
    case 'transcribing': return '文字起こし中…'
    case 'confirm': return `確認待ち: 「${screen.text}」（選択: ${screen.choice === 'send' ? '送信' : '録り直し'}）`
    case 'sending': return '送信中…'
    case 'waiting': return `回答待ち (${screen.status})${screen.progress ? ` 途中経過 #${screen.progress.seq}: ${screen.progress.message}` : ''}${screen.timedOut ? ' / 時間超過' : ''}`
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
      input, textarea, select { width: 100%; background: #2a2a2a; border: 1px solid #444; color: #e5e5e5;
        border-radius: 4px; padding: 8px; font-size: 14px; }
      button { cursor: pointer; border: none; border-radius: 4px; padding: 10px 14px; font-size: 14px;
        width: 100%; margin-top: 10px; }
      #btn-save { background: #7fb8ff; color: #111; font-weight: bold; }
      #btn-test, #btn-mic, #btn-copy, #btn-clear { background: #2a4a6a; color: #7fb8ff; }
      #mic-export { font-family: ui-monospace, Menlo, monospace; font-size: 11px; margin-top: 8px; }
      .row2 { display: flex; gap: 8px; }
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
      <div class="status" id="glasses-diag"></div>
    </div>
    <div class="card">
      <label for="base-url">中継サーバー URL</label>
      <input id="base-url" type="url" value="${escapeHtml(s.baseUrl)}" placeholder="${DEFAULT_BASE_URL}" />
      <label for="device-token">端末トークン</label>
      <input id="device-token" type="password" value="${escapeHtml(s.deviceToken)}" autocomplete="off" />
      <label for="input-mode">グラスのタップで行うこと</label>
      <select id="input-mode">
        <option value="voice"${s.inputMode === 'voice' ? ' selected' : ''}>音声で質問する（録音 → 確認 → 送信）</option>
        <option value="fixed"${s.inputMode === 'fixed' ? ' selected' : ''}>下の固定文を送る</option>
      </select>
      <label for="fixed-text">固定文（「固定文を送る」のときに送る質問）</label>
      <textarea id="fixed-text" rows="2" placeholder="${DEFAULT_FIXED_TEXT}">${escapeHtml(s.fixedText)}</textarea>
      <button id="btn-save">保存</button>
      <button id="btn-test">接続テスト</button>
      <div class="status" id="test-status"></div>
      <div class="note">トークンはこの端末にだけ保存されます。アプリの配布物には含まれません。</div>
    </div>
    <div class="card">
      <div>マイク検証（Phase 3 実験）</div>
      <label class="check" for="mic-vad"><input id="mic-vad" type="checkbox" checked /> 無音を取り除いてから文字起こしする（VAD）</label>
      <label class="check" for="mic-compare"><input id="mic-compare" type="checkbox" /> 5 つの設定で比較する（記事用の実験）</label>
      <label for="mic-sentence">読む文（比較するときの正解）</label>
      <select id="mic-sentence">
        <option value="0">正解文なし（自由に話す）</option>
        ${TEST_SENTENCES.map(t => `<option value="${t.no}">No.${t.no} ${escapeHtml(t.kind)}: ${t.text ? escapeHtml(t.text) : '何も話さない'}</option>`).join('')}
      </select>
      <button id="btn-mic">録音開始（グラスのマイク）</button>
      <div class="status" id="mic-status"></div>
      <label for="mic-export">比較の結果（<span id="mic-count">0</span> 件。全文を選択してコピーし、Claude に貼り付ける）</label>
      <textarea id="mic-export" rows="4" readonly></textarea>
      <div class="row2"><button id="btn-copy">結果をコピー</button><button id="btn-clear">結果を消す</button></div>
      <div class="note">グラスに向かって話し、もう一度押すと止まります。最長 30 秒。音声と認識結果はサーバーに保存されません。</div>
    </div>
  `
  const $ = <T extends HTMLElement>(sel: string) => root.querySelector<T>(sel)!
  const statusEl = $('#glasses-status')
  const testEl = $('#test-status')

  onScreenChange(screen => {
    statusEl.textContent = describe(screen)
  })
  const diagEl = $('#glasses-diag')
  onDiagnostics(text => {
    diagEl.textContent = text
  })

  $('#btn-save').addEventListener('click', async () => {
    // Before the first await: the store changes its in-memory settings immediately.
    beforeSettingsChange()
    await saveSettings({
      baseUrl: $<HTMLInputElement>('#base-url').value.trim() || DEFAULT_BASE_URL,
      deviceToken: $<HTMLInputElement>('#device-token').value.trim(),
      fixedText: $<HTMLTextAreaElement>('#fixed-text').value.trim() || DEFAULT_FIXED_TEXT,
      inputMode: $<HTMLSelectElement>('#input-mode').value === 'fixed' ? 'fixed' : 'voice',
    })
    testEl.textContent = '保存しました'
    settingsChanged()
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

  mountMicSpike({
    button: $<HTMLButtonElement>('#btn-mic'),
    vad: $<HTMLInputElement>('#mic-vad'),
    compare: $<HTMLInputElement>('#mic-compare'),
    sentence: $<HTMLSelectElement>('#mic-sentence'),
    out: $('#mic-status'),
    exportBox: $<HTMLTextAreaElement>('#mic-export'),
    count: $('#mic-count'),
    copy: $<HTMLButtonElement>('#btn-copy'),
    clear: $<HTMLButtonElement>('#btn-clear'),
  })
}

/** Dev only (simulator has no way to click the phone UI): start, wait, stop, and mirror the result to the console. */
export function runMicSpikeForDev(seconds: number, compareSentence: number | null = null): void {
  if (!import.meta.env.DEV) return
  const button = document.querySelector<HTMLButtonElement>('#btn-mic')
  const out = document.querySelector<HTMLElement>('#mic-status')
  if (!button || !out) return
  if (compareSentence !== null) {
    document.querySelector<HTMLInputElement>('#mic-compare')!.checked = true
    document.querySelector<HTMLSelectElement>('#mic-sentence')!.value = String(compareSentence)
  }
  new MutationObserver(() => console.log(`[mic-spike] ${out.textContent}`)).observe(out, { childList: true, characterData: true, subtree: true })
  setTimeout(() => button.click(), 1500)
  setTimeout(() => button.click(), 1500 + seconds * 1000)
}

const SPIKE_OWNER = 'phone-spike'
let micSpike: MicSpike | null = null

/** The app left the foreground (glasses event or hidden WebView): never keep recording or send audio unattended. */
export function interruptMicSpike(reason: string): void {
  micSpike?.interrupt(reason)
}

export function disposeMicSpike(): void {
  micSpike?.dispose()
}

const BUTTON_LABEL: Record<SpikePhase, string> = {
  idle: '録音開始（グラスのマイク）',
  starting: 'マイクを開始しています…',
  recording: '停止して文字起こし',
  finishing: '文字起こし中…',
}

interface MicSpikeElements {
  button: HTMLButtonElement
  vad: HTMLInputElement
  compare: HTMLInputElement
  sentence: HTMLSelectElement
  out: HTMLElement
  exportBox: HTMLTextAreaElement
  count: HTMLElement
  copy: HTMLButtonElement
  clear: HTMLButtonElement
}

function mountMicSpike(el: MicSpikeElements): void {
  const spike = createMicSpike({
    startRecording: onLimit => startRecording(onLimit, SPIKE_OWNER),
    stopRecording: () => stopRecording(SPIKE_OWNER),
    recordedSeconds: () => recordedSeconds(SPIKE_OWNER),
    transcribe,
    compare: compareTranscriptions,
    getPlan: () => {
      const no = Number(el.sentence.value)
      return { vad: el.vad.checked, compare: el.compare.checked, reference: TEST_SENTENCES.find(t => t.no === no) ?? null }
    },
    render: ({ phase, text }) => {
      el.out.textContent = text
      el.button.textContent = BUTTON_LABEL[phase]
      el.button.disabled = phase === 'starting' || phase === 'finishing'
      el.button.classList.toggle('recording', phase === 'recording')
    },
    onTrials: trials => {
      el.exportBox.value = exportTrials(trials)
      el.count.textContent = String(trials.length)
    },
  })
  micSpike = spike
  el.button.addEventListener('click', () => spike.toggle())
  el.clear.addEventListener('click', () => spike.clearTrials())
  // The clipboard API is untested in this WebView, so the text is always selected as well: a manual copy works.
  el.copy.addEventListener('click', async () => {
    el.exportBox.focus()
    el.exportBox.select()
    el.exportBox.setSelectionRange(0, el.exportBox.value.length)
    const label = el.copy.textContent
    try {
      await navigator.clipboard.writeText(el.exportBox.value)
      el.copy.textContent = 'コピーしました'
    } catch {
      el.copy.textContent = '選択しました。長押しでコピーしてください'
    }
    setTimeout(() => {
      el.copy.textContent = label
    }, 2500)
  })
}
