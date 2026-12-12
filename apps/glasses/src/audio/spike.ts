import type { Comparison, ComparisonRow, Transcription } from '../api/relay.ts'
import appManifest from '../../app.json'
import { LENIENT_VARIANTS, percent, scoreTranscript, SCORING_VERSION, type Score } from './cer.ts'
import type { CloseResult, LimitReason, Recording } from './recorder.ts'
import { formatStats } from './stats.ts'

/**
 * Phone-screen microphone test: record from the glasses mic, show what actually arrived (so "the mic sent
 * nothing" can be told apart from "the model misheard"), then either transcribe it with the production setting
 * or, in comparison mode, run it through every candidate model and score each result against the sentence the
 * user was asked to read.
 *
 * DOM-free so the races can be tested: the phone UI passes `render` and calls toggle() from the button.
 */

export type SpikePhase = 'idle' | 'starting' | 'recording' | 'finishing'

export interface SpikeView {
  phase: SpikePhase
  text: string
}

export interface Reference {
  no: number
  kind: string
  /** the sentence to read; empty means "say nothing" */
  text: string
}

/** What to do with the recording. Read once when recording starts, so changing the form mid-way has no effect. */
export interface SpikePlan {
  vad: boolean
  compare: boolean
  reference: Reference | null
}

export interface ScoredRow extends ComparisonRow {
  strict: Score | null
  lenient: Score | null
}

/** One comparison run, complete enough to recompute any figure later without another recording. */
export interface Trial {
  trial: number
  at: string
  reference: Reference | null
  app_version: string
  audio_seconds: number
  audio_bytes: number
  capture: { events: number; coverage: number; peak: number; rms: number; mic_close: CloseResult }
  /** How the scores were computed, so they can be reproduced or told apart after the rules change. */
  scoring: { version: string; strict: string; lenient_variants: ReadonlyArray<readonly [string, string]> }
  /** from the stop tap to the last result, as seen by the phone (five calls one after another) */
  client_total_ms: number
  order: string
  retries: number
  hint: string
  pricing: { source: string; as_of: string }
  rows: ScoredRow[]
}

export interface SpikeDeps {
  startRecording: (onLimit: (reason: LimitReason) => void) => Promise<void>
  stopRecording: () => Promise<Recording | null>
  recordedSeconds: () => { seconds: number; events: number }
  transcribe: (pcm: Uint8Array, opts: { vad: boolean; signal?: AbortSignal }) => Promise<Transcription>
  compare: (pcm: Uint8Array, opts: { signal?: AbortSignal }) => Promise<Comparison>
  getPlan: () => SpikePlan
  render: (view: SpikeView) => void
  /** called with every finished comparison run, oldest first */
  onTrials?: (trials: Trial[]) => void
}

export interface MicSpike {
  /** The button: starts when idle, stops and transcribes when recording. Ignored in between. */
  toggle: () => void
  /** The app left the foreground: close the mic and throw the audio away without sending it. */
  interrupt: (reason: string) => void
  dispose: () => void
  phase: () => SpikePhase
  trials: () => Trial[]
  clearTrials: () => void
}

const CLOSE_NOTE: Record<CloseResult, string> = {
  host: 'マイク停止: ホストが成功を返しました',
  quiet: 'マイク停止: 未確認（ホストは成功を返しませんでした。音声は届いていません）',
  streaming: '⚠ マイクを閉じられませんでした。音声が届き続けています。アプリを開き直してください。',
}
const LIMIT_NOTE: Record<LimitReason, string> = {
  cap: '30 秒の上限で自動停止しました',
  deadline: '音声が届かないまま時間切れになったため停止しました',
}

function describeRow(r: ScoredRow): string {
  const head = `■ ${r.label}${r.note ? `（${r.note}）` : ''}`
  if (r.text === null) return `${head}\n  失敗: ${r.error ?? '不明'} / ${(r.elapsed_ms / 1000).toFixed(1)} 秒`
  const text = r.text === '' ? '（空）' : `「${r.text}」`
  const cer = r.strict && r.lenient ? `誤り率 ${percent(r.strict)}（表記ゆれを許すと ${percent(r.lenient)}） / ` : ''
  return `${head}\n  ${text}\n  ${cer}${(r.elapsed_ms / 1000).toFixed(1)} 秒 / 定価概算 $${r.usd.toFixed(6)}`
}

export function describeTrial(t: Trial): string {
  const ref = t.reference ? (t.reference.text ? `No.${t.reference.no}「${t.reference.text}」` : `No.${t.reference.no}（無音）`) : '正解文なし'
  return [`比較 #${t.trial}  ${ref}  音声 ${t.audio_seconds.toFixed(1)} 秒`, ...t.rows.map(describeRow)].join('\n')
}

export function createMicSpike(deps: SpikeDeps): MicSpike {
  let phase: SpikePhase = 'idle'
  let disposed = false
  // Bumped whenever a recording is abandoned, so continuations of the abandoned run do nothing.
  let generation = 0
  let pendingStop: LimitReason | null = null
  let ticker: ReturnType<typeof setInterval> | null = null
  let inFlight: AbortController | null = null
  let plan: SpikePlan = { vad: true, compare: false, reference: null }
  let trials: Trial[] = []

  let lastText = ''
  const show = (text: string) => {
    lastText = text
    if (!disposed) deps.render({ phase, text })
  }
  const stopTicker = () => {
    if (ticker !== null) clearInterval(ticker)
    ticker = null
  }

  async function start(): Promise<void> {
    const gen = ++generation
    pendingStop = null
    // Fixed here: the sentence and settings this recording will be judged against.
    plan = deps.getPlan()
    phase = 'starting'
    show('マイクを開始しています…')
    try {
      await deps.startRecording(reason => onLimit(gen, reason))
    } catch (e) {
      if (disposed || gen !== generation) return
      phase = 'idle'
      show(`開始失敗: ${(e as Error).message}`)
      return
    }
    if (disposed || gen !== generation) return
    phase = 'recording'
    const prompt = plan.compare && plan.reference ? (plan.reference.text ? `読む文: 「${plan.reference.text}」\n` : '何も話さずに 5 秒待ってください\n') : ''
    show(`${prompt}録音中…`)
    ticker = setInterval(() => {
      const { seconds, events } = deps.recordedSeconds()
      show(`${prompt}録音中… ${seconds.toFixed(1)} 秒ぶん受信（${events} イベント）`)
    }, 500)
    // A limit reached while the mic was still opening must not be lost.
    if (pendingStop) void finish()
  }

  function onLimit(gen: number, reason: LimitReason): void {
    if (disposed || gen !== generation) return
    pendingStop = reason
    if (phase === 'recording') void finish()
  }

  async function runSingle(rec: Recording, header: string, stoppedAt: number, gen: number, signal: AbortSignal): Promise<void> {
    show(`${header}\n\n文字起こし中…`)
    try {
      const t = await deps.transcribe(rec.pcm, { vad: plan.vad, signal })
      if (disposed || gen !== generation) return
      const total = ((performance.now() - stoppedAt) / 1000).toFixed(1)
      const text = t.text === '' ? '（何も認識されませんでした）' : `「${t.text}」`
      show(`${header}\n\n文字起こし: ${text}\n停止から結果まで ${total} 秒（うちモデル ${(t.elapsed_ms / 1000).toFixed(1)} 秒）/ VAD ${t.vad ? 'あり' : 'なし'}`)
    } catch (e) {
      if (disposed || gen !== generation) return
      show(`${header}\n\n文字起こし失敗: ${(e as Error).message}`)
    }
  }

  async function runComparison(rec: Recording, header: string, stoppedAt: number, gen: number, signal: AbortSignal): Promise<void> {
    show(`${header}\n\n5 つの設定で文字起こし中…（十数秒かかります）`)
    const reference = plan.reference
    try {
      const c = await deps.compare(rec.pcm, { signal })
      if (disposed || gen !== generation) return
      const rows: ScoredRow[] = c.rows.map(r => {
        const s = reference && reference.text !== '' && r.text !== null ? scoreTranscript(reference.text, r.text) : null
        return { ...r, strict: s?.strict ?? null, lenient: s?.lenient ?? null }
      })
      const trial: Trial = {
        trial: trials.length + 1,
        at: new Date().toISOString(),
        reference,
        app_version: appManifest.version,
        audio_seconds: c.audio_seconds,
        audio_bytes: c.audio_bytes,
        scoring: { version: SCORING_VERSION, strict: 'NFKC, lowercase, remove punctuation and whitespace except %; edit distance over code points / reference length', lenient_variants: LENIENT_VARIANTS },
        capture: { events: rec.stats.events, coverage: rec.stats.coverage, peak: rec.stats.peak, rms: rec.stats.rms, mic_close: rec.micClose },
        client_total_ms: Math.round(performance.now() - stoppedAt),
        order: c.order,
        retries: c.retries,
        hint: c.hint,
        pricing: c.pricing,
        rows,
      }
      trials = [...trials, trial]
      deps.onTrials?.(trials)
      show(`${describeTrial(trial)}\n\n${header}`)
    } catch (e) {
      if (disposed || gen !== generation) return
      show(`${header}\n\n比較に失敗: ${(e as Error).message}`)
    }
  }

  async function finish(): Promise<void> {
    if (phase !== 'recording') return
    const gen = generation
    phase = 'finishing'
    stopTicker()
    show('停止しています…')
    const stoppedAt = performance.now()
    try {
      const rec = await deps.stopRecording()
      if (disposed || gen !== generation) return
      if (!rec) {
        show('録音がありません')
        return
      }
      const notes = [formatStats(rec.stats)]
      if (rec.limit) notes.push(LIMIT_NOTE[rec.limit])
      notes.push(CLOSE_NOTE[rec.micClose])
      const header = notes.join('\n')
      if (rec.pcm.length === 0) {
        show(header)
        return
      }
      const controller = new AbortController()
      inFlight = controller
      try {
        if (plan.compare) await runComparison(rec, header, stoppedAt, gen, controller.signal)
        else await runSingle(rec, header, stoppedAt, gen, controller.signal)
      } finally {
        // A newer run may have replaced it; only clear our own.
        if (inFlight === controller) inFlight = null
      }
    } finally {
      if (gen === generation) {
        phase = 'idle'
        // Re-render with the same text so the button comes back.
        show(lastText)
      }
    }
  }

  function interrupt(reason: string): void {
    if (disposed || (phase !== 'starting' && phase !== 'recording')) return
    generation++
    pendingStop = null
    stopTicker()
    phase = 'idle'
    show(`${reason}ため、録音を破棄しました（送信していません）`)
    const gen = generation
    void deps.stopRecording().then(rec => {
      if (disposed || gen !== generation || !rec || rec.micClose === 'host') return
      show(`${reason}ため、録音を破棄しました（送信していません）\n${CLOSE_NOTE[rec.micClose]}`)
    })
  }

  return {
    toggle: () => {
      if (disposed) return
      if (phase === 'idle') void start()
      else if (phase === 'recording') void finish()
    },
    interrupt,
    dispose: () => {
      disposed = true
      generation++
      stopTicker()
      inFlight?.abort()
    },
    phase: () => phase,
    trials: () => trials,
    clearTrials: () => {
      trials = []
      deps.onTrials?.(trials)
    },
  }
}

/**
 * Everything needed to redo the analysis elsewhere: one JSON object per line, raw transcripts included.
 * Meant to be pasted back as text, so it stays compact.
 */
export function exportTrials(trials: Trial[]): string {
  return trials.map(t => JSON.stringify(t)).join('\n')
}
