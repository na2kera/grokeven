/** Pure helpers for the microphone spike. Audio is 16 kHz, signed 16-bit little-endian, mono. */

export const SAMPLE_RATE = 16000
export const BYTES_PER_SECOND = SAMPLE_RATE * 2
/** Spec cap: 30 s per question. */
export const MAX_RECORDING_BYTES = BYTES_PER_SECOND * 30

export interface CaptureStats {
  events: number
  totalBytes: number
  audioSeconds: number
  minChunkBytes: number
  maxChunkBytes: number
  avgChunkBytes: number
  /** ms between consecutive audio events */
  avgIntervalMs: number
  maxIntervalMs: number
  /** ms from the start request to the first audio event; null if no event arrived */
  firstFrameDelayMs: number | null
  /** wall-clock ms from start to stop */
  wallMs: number
  /** audio received / wall time after the first frame. Well below 1 means frames were dropped. */
  coverage: number
  /** 0..32767 */
  peak: number
  rms: number
}

/** The host may deliver PCM as a Uint8Array, a number[] or a base64 string (SDK notes); accept all three. */
export function toBytes(raw: unknown): Uint8Array | null {
  if (raw instanceof Uint8Array) return raw
  if (Array.isArray(raw)) return Uint8Array.from(raw as number[])
  if (typeof raw === 'string') {
    try {
      return Uint8Array.from(atob(raw), c => c.charCodeAt(0))
    } catch {
      return null
    }
  }
  return null
}

export function concat(chunks: Uint8Array[], maxBytes = MAX_RECORDING_BYTES): Uint8Array {
  const total = Math.min(chunks.reduce((n, c) => n + c.length, 0), maxBytes)
  // Keep whole 16-bit samples.
  const out = new Uint8Array(total - (total % 2))
  let offset = 0
  for (const c of chunks) {
    if (offset >= out.length) break
    const part = c.subarray(0, Math.min(c.length, out.length - offset))
    out.set(part, offset)
    offset += part.length
  }
  return out
}

export function levels(pcm: Uint8Array): { peak: number; rms: number } {
  const samples = Math.floor(pcm.length / 2)
  if (samples === 0) return { peak: 0, rms: 0 }
  const view = new DataView(pcm.buffer, pcm.byteOffset, samples * 2)
  let peak = 0
  let sumSquares = 0
  for (let i = 0; i < samples; i++) {
    const v = view.getInt16(i * 2, true)
    const a = Math.abs(v)
    if (a > peak) peak = a
    sumSquares += v * v
  }
  return { peak: Math.min(peak, 32767), rms: Math.round(Math.sqrt(sumSquares / samples)) }
}

export function computeStats(input: {
  chunkSizes: number[]
  /** arrival time of each chunk, ms */
  arrivals: number[]
  startedAt: number
  stoppedAt: number
  pcm: Uint8Array
}): CaptureStats {
  const { chunkSizes, arrivals, startedAt, stoppedAt, pcm } = input
  const events = chunkSizes.length
  const totalBytes = chunkSizes.reduce((n, c) => n + c, 0)
  const intervals: number[] = []
  for (let i = 1; i < arrivals.length; i++) intervals.push(arrivals[i] - arrivals[i - 1])
  const audioSeconds = totalBytes / BYTES_PER_SECOND
  const activeMs = events > 0 ? stoppedAt - arrivals[0] : 0
  const { peak, rms } = levels(pcm)
  return {
    events,
    totalBytes,
    audioSeconds,
    minChunkBytes: events ? Math.min(...chunkSizes) : 0,
    maxChunkBytes: events ? Math.max(...chunkSizes) : 0,
    avgChunkBytes: events ? Math.round(totalBytes / events) : 0,
    avgIntervalMs: intervals.length ? Math.round(intervals.reduce((n, v) => n + v, 0) / intervals.length) : 0,
    maxIntervalMs: intervals.length ? Math.round(Math.max(...intervals)) : 0,
    firstFrameDelayMs: events ? Math.round(arrivals[0] - startedAt) : null,
    wallMs: Math.round(stoppedAt - startedAt),
    coverage: activeMs > 0 ? Number(((audioSeconds * 1000) / activeMs).toFixed(2)) : 0,
    peak,
    rms,
  }
}

export function formatStats(s: CaptureStats): string {
  if (s.events === 0) return `音声イベントが 1 件も届きませんでした（${(s.wallMs / 1000).toFixed(1)} 秒待機）`
  const n = (v: number) => v.toLocaleString('en-US')
  return [
    `録音 ${s.audioSeconds.toFixed(1)} 秒ぶん / ${n(s.events)} イベント / ${n(s.totalBytes)} バイト`,
    `1 イベント 平均 ${n(s.avgChunkBytes)} バイト（最小 ${n(s.minChunkBytes)}・最大 ${n(s.maxChunkBytes)}）`,
    `間隔 平均 ${s.avgIntervalMs} ms・最大 ${s.maxIntervalMs} ms / 最初の音声まで ${s.firstFrameDelayMs} ms`,
    `受信率 ${s.coverage}（1 に近いほど欠けなし）/ 音量 peak ${n(s.peak)}・rms ${n(s.rms)}（最大 32,767）`,
  ].join('\n')
}
