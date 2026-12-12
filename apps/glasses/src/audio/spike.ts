import type { Transcription } from '../api/relay.ts'
import type { CloseResult, LimitReason, Recording } from './recorder.ts'
import { formatStats } from './stats.ts'

/**
 * Phase 3 spike controller: record from the glasses mic, show what actually arrived (so "the mic sent nothing"
 * can be told apart from "the model misheard"), then send it to the relay and show the transcript and timings.
 *
 * DOM-free so the races can be tested: the phone UI passes `render` and calls toggle() from the button.
 */

export type SpikePhase = 'idle' | 'starting' | 'recording' | 'finishing'

export interface SpikeView {
  phase: SpikePhase
  text: string
}

export interface SpikeDeps {
  startRecording: (onLimit: (reason: LimitReason) => void) => Promise<void>
  stopRecording: () => Promise<Recording | null>
  recordedSeconds: () => { seconds: number; events: number }
  transcribe: (pcm: Uint8Array, opts: { vad: boolean; signal?: AbortSignal }) => Promise<Transcription>
  getVad: () => boolean
  render: (view: SpikeView) => void
}

export interface MicSpike {
  /** The button: starts when idle, stops and transcribes when recording. Ignored in between. */
  toggle: () => void
  /** The app left the foreground: close the mic and throw the audio away without sending it. */
  interrupt: (reason: string) => void
  dispose: () => void
  phase: () => SpikePhase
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

export function createMicSpike(deps: SpikeDeps): MicSpike {
  let phase: SpikePhase = 'idle'
  let disposed = false
  // Bumped whenever a recording is abandoned, so continuations of the abandoned run do nothing.
  let generation = 0
  let pendingStop: LimitReason | null = null
  let ticker: ReturnType<typeof setInterval> | null = null
  let transcribing: AbortController | null = null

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
    show('録音中…')
    ticker = setInterval(() => {
      const { seconds, events } = deps.recordedSeconds()
      show(`録音中… ${seconds.toFixed(1)} 秒ぶん受信（${events} イベント）`)
    }, 500)
    // A limit reached while the mic was still opening must not be lost.
    if (pendingStop) void finish()
  }

  function onLimit(gen: number, reason: LimitReason): void {
    if (disposed || gen !== generation) return
    pendingStop = reason
    if (phase === 'recording') void finish()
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
      show(`${header}\n\n文字起こし中…`)
      transcribing = new AbortController()
      try {
        const t = await deps.transcribe(rec.pcm, { vad: deps.getVad(), signal: transcribing.signal })
        if (disposed || gen !== generation) return
        const total = ((performance.now() - stoppedAt) / 1000).toFixed(1)
        const text = t.text === '' ? '（何も認識されませんでした）' : `「${t.text}」`
        show(`${header}\n\n文字起こし: ${text}\n停止から結果まで ${total} 秒（うちモデル ${(t.elapsed_ms / 1000).toFixed(1)} 秒）/ VAD ${t.vad ? 'あり' : 'なし'}`)
      } catch (e) {
        if (disposed || gen !== generation) return
        show(`${header}\n\n文字起こし失敗: ${(e as Error).message}`)
      } finally {
        transcribing = null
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
      transcribing?.abort()
    },
    phase: () => phase,
  }
}
