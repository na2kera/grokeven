import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMicSpike, describeTrial, exportTrials, type SpikePlan, type SpikeView, type Trial } from '../src/audio/spike.ts'
import type { Comparison, ComparisonRow } from '../src/api/relay.ts'
import type { Recording } from '../src/audio/recorder.ts'
import { computeStats, concat, formatStats, levels, toBytes, MAX_RECORDING_BYTES } from '../src/audio/stats.ts'

vi.mock('@evenrealities/even_hub_sdk', () => ({
  AudioInputSource: { Glasses: 'glasses', Phone: 'phone' },
}))

/** 100 ms of constant-amplitude 16 kHz s16le mono (3,200 bytes, as the docs describe). */
function frame(amplitude = 1000, bytes = 3200): Uint8Array {
  const out = new Uint8Array(bytes)
  const view = new DataView(out.buffer)
  for (let i = 0; i + 1 < bytes; i += 2) view.setInt16(i, i % 4 === 0 ? amplitude : -amplitude, true)
  return out
}

describe('toBytes', () => {
  it('accepts the three shapes the host may send', () => {
    expect(toBytes(new Uint8Array([1, 2]))).toEqual(new Uint8Array([1, 2]))
    expect(toBytes([1, 2, 255])).toEqual(new Uint8Array([1, 2, 255]))
    expect(toBytes(btoa(String.fromCharCode(1, 2, 3)))).toEqual(new Uint8Array([1, 2, 3]))
  })
  it('rejects anything else', () => {
    expect(toBytes(undefined)).toBeNull()
    expect(toBytes({})).toBeNull()
    expect(toBytes('%%% not base64')).toBeNull()
  })
})

describe('concat', () => {
  it('joins chunks in order', () => {
    expect(concat([new Uint8Array([1, 2]), new Uint8Array([3, 4])])).toEqual(new Uint8Array([1, 2, 3, 4]))
  })
  it('caps the total and keeps whole 16-bit samples', () => {
    expect(concat([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])], 5)).toEqual(new Uint8Array([1, 2, 3, 4]))
    expect(concat([new Uint8Array([1, 2, 3])]).length).toBe(2)
  })
})

describe('levels', () => {
  it('reads samples as signed little-endian', () => {
    expect(levels(frame(1000))).toEqual({ peak: 1000, rms: 1000 })
    expect(levels(new Uint8Array(3200))).toEqual({ peak: 0, rms: 0 })
    expect(levels(new Uint8Array([0x00, 0x80]))).toEqual({ peak: 32767, rms: 32768 })
  })
  it('respects the view offset of a subarray', () => {
    const buf = new Uint8Array(8)
    new DataView(buf.buffer).setInt16(4, 500, true)
    expect(levels(buf.subarray(4, 6)).peak).toBe(500)
  })
})

describe('computeStats', () => {
  it('summarises a clean 1 s capture', () => {
    const chunkSizes = Array(10).fill(3200)
    const arrivals = chunkSizes.map((_, i) => 200 + i * 100)
    const pcm = concat(chunkSizes.map(() => frame(2000)))
    const s = computeStats({ chunkSizes, arrivals, startedAt: 0, stoppedAt: 1200, pcm })
    expect(s).toMatchObject({
      events: 10, totalBytes: 32000, audioSeconds: 1, minChunkBytes: 3200, maxChunkBytes: 3200, avgChunkBytes: 3200,
      avgIntervalMs: 100, maxIntervalMs: 100, firstFrameDelayMs: 200, wallMs: 1200, coverage: 1, peak: 2000, rms: 2000,
    })
    expect(formatStats(s)).toContain('10 イベント')
  })
  it('reports a capture with no events without dividing by zero', () => {
    const s = computeStats({ chunkSizes: [], arrivals: [], startedAt: 0, stoppedAt: 3000, pcm: new Uint8Array(0) })
    expect(s).toMatchObject({ events: 0, firstFrameDelayMs: null, coverage: 0, peak: 0 })
    expect(formatStats(s)).toContain('1 件も届きませんでした')
  })
  it('shows dropped frames as coverage below 1', () => {
    const s = computeStats({ chunkSizes: [3200, 3200], arrivals: [0, 900], startedAt: 0, stoppedAt: 1000, pcm: new Uint8Array(6400) })
    expect(s.coverage).toBe(0.2)
    expect(s.maxIntervalMs).toBe(900)
  })
})

/** A promise whose resolution the test controls, to hold an async step open. */
function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
const tick = () => new Promise(resolve => setTimeout(resolve, 0))

describe('recorder', () => {
  type Recorder = typeof import('../src/audio/recorder.ts')
  let rec: Recorder
  let audioControl: ReturnType<typeof vi.fn<(open: boolean, source?: string) => Promise<boolean>>>
  beforeEach(async () => {
    vi.resetModules()
    rec = await import('../src/audio/recorder.ts')
    audioControl = vi.fn(async () => true)
    rec.initRecorder({ audioControl } as any)
  })
  afterEach(() => vi.useRealTimers())

  it('opens the glasses mic, collects frames and closes on stop', async () => {
    await rec.startRecording(() => {})
    expect(audioControl).toHaveBeenCalledWith(true, 'glasses')
    rec.onAudioFrame({ audioPcm: frame() })
    rec.onAudioFrame({ audioPcm: Array.from(frame()) })
    expect(rec.recordedSeconds()).toEqual({ seconds: 0.2, events: 2 })
    const r = await rec.stopRecording()
    expect(audioControl).toHaveBeenLastCalledWith(false, 'glasses')
    expect(r!.pcm.length).toBe(6400)
    expect(r!.stats.events).toBe(2)
    expect(r).toMatchObject({ limit: null, micClose: 'host' })
    expect(rec.isRecording()).toBe(false)
    expect(rec.micMaybeLeftOpen()).toBe(false)
  })

  it('drops frames when not recording and after stop', async () => {
    rec.onAudioFrame({ audioPcm: frame() })
    await rec.startRecording(() => {})
    rec.onAudioFrame({ audioPcm: frame() })
    const r = await rec.stopRecording()
    rec.onAudioFrame({ audioPcm: frame() })
    expect(r!.stats.events).toBe(1)
    expect(await rec.stopRecording()).toBeNull()
  })

  it('reports a refused start and stays idle with the mic considered closed', async () => {
    audioControl.mockResolvedValueOnce(false)
    await expect(rec.startRecording(() => {})).rejects.toThrow('マイクを開始できませんでした')
    expect(rec.isRecording()).toBe(false)
    expect(rec.micMaybeLeftOpen()).toBe(false)
  })

  it('closes the mic when the open call fails with an unknown outcome', async () => {
    audioControl.mockRejectedValueOnce(new Error('bridge down'))
    await expect(rec.startRecording(() => {})).rejects.toThrow('bridge down')
    expect(audioControl).toHaveBeenLastCalledWith(false, 'glasses')
    expect(rec.isRecording()).toBe(false)
    expect(rec.micMaybeLeftOpen()).toBe(false)
  })

  it('refuses a second start while recording', async () => {
    await rec.startRecording(() => {})
    await expect(rec.startRecording(() => {})).rejects.toThrow('already recording')
  })

  it('stops accepting audio at the 30 s cap and signals once', async () => {
    const onLimit = vi.fn()
    await rec.startRecording(onLimit)
    const big = new Uint8Array(MAX_RECORDING_BYTES / 2)
    rec.onAudioFrame({ audioPcm: big })
    expect(onLimit).not.toHaveBeenCalled()
    rec.onAudioFrame({ audioPcm: big })
    rec.onAudioFrame({ audioPcm: big })
    expect(onLimit).toHaveBeenCalledTimes(1)
    expect(onLimit).toHaveBeenCalledWith('cap')
    const r = await rec.stopRecording()
    expect(r!.limit).toBe('cap')
    expect(r!.pcm.length).toBe(MAX_RECORDING_BYTES)
  })

  it('signals a deadline when no audio arrives, so a stalled stream cannot keep the mic open', async () => {
    vi.useFakeTimers()
    const onLimit = vi.fn()
    await rec.startRecording(onLimit)
    await vi.advanceTimersByTimeAsync(rec.MAX_WALL_MS - 1)
    expect(onLimit).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(onLimit).toHaveBeenCalledWith('deadline')
  })

  it('does not treat silence as a confirmed close (the simulator answers false although the stream stops)', async () => {
    vi.useFakeTimers()
    await rec.startRecording(() => {})
    rec.onAudioFrame({ audioPcm: frame() })
    audioControl.mockResolvedValue(false)
    const stop = rec.stopRecording()
    await vi.advanceTimersByTimeAsync(600)
    const r = await stop
    expect(r!.micClose).toBe('quiet')
    expect(audioControl.mock.calls.filter(c => c[0] === false).length).toBe(1)
    // unconfirmed: still "maybe open", so later operations ask again
    expect(rec.micMaybeLeftOpen()).toBe(true)
    audioControl.mockResolvedValue(true)
    expect(await rec.stopRecording()).toBeNull()
    expect(rec.micMaybeLeftOpen()).toBe(false)
  })

  it('reports the mic as open when audio keeps arriving after every refused close', async () => {
    vi.useFakeTimers()
    await rec.startRecording(() => {})
    audioControl.mockResolvedValue(false)
    const stillStreaming = setInterval(() => rec.onAudioFrame({ audioPcm: frame() }), 100)
    const stop = rec.stopRecording()
    await vi.advanceTimersByTimeAsync(2000)
    const r = await stop
    clearInterval(stillStreaming)
    expect(r!.micClose).toBe('streaming')
    expect(audioControl.mock.calls.filter(c => c[0] === false).length).toBe(3)
    expect(rec.micMaybeLeftOpen()).toBe(true)
    // the next start refuses while audio is still flowing after another round of attempts
    const again = setInterval(() => rec.onAudioFrame({ audioPcm: frame() }), 100)
    const start = rec.startRecording(() => {})
    const failed = expect(start).rejects.toThrow('前回のマイクを閉じられませんでした')
    await vi.advanceTimersByTimeAsync(2000)
    await failed
    clearInterval(again)
    expect(audioControl.mock.calls.some(c => c[0] === true && audioControl.mock.calls.indexOf(c) > 0)).toBe(false)
  })

  it('starts again after a close that was only quiet, asking the host to close first', async () => {
    vi.useFakeTimers()
    await rec.startRecording(() => {})
    audioControl.mockRejectedValue(new Error('bridge down'))
    const stop = rec.stopRecording()
    await vi.advanceTimersByTimeAsync(600)
    expect((await stop)!.micClose).toBe('quiet')
    audioControl.mockReset()
    audioControl.mockResolvedValue(true)
    await rec.startRecording(() => {})
    expect(audioControl.mock.calls.map(c => c[0])).toEqual([false, true])
  })

  it('asks the host to close again when audio shows up while nothing is recording', async () => {
    vi.useFakeTimers()
    await rec.startRecording(() => {})
    audioControl.mockResolvedValue(false)
    const stop = rec.stopRecording()
    await vi.advanceTimersByTimeAsync(600)
    await stop
    const before = audioControl.mock.calls.length
    // frames still in flight right after the close are ignored
    rec.onAudioFrame({ audioPcm: frame() })
    expect(audioControl.mock.calls.length).toBe(before)
    // the stream resumes later: one new close, not one per frame
    await vi.advanceTimersByTimeAsync(1500)
    audioControl.mockResolvedValue(true)
    rec.onAudioFrame({ audioPcm: frame() })
    rec.onAudioFrame({ audioPcm: frame() })
    await vi.advanceTimersByTimeAsync(10)
    expect(audioControl.mock.calls.length).toBe(before + 1)
    expect(rec.micMaybeLeftOpen()).toBe(false)
  })

  it('finishes an old close, retries included, before a new start opens the mic', async () => {
    vi.useFakeTimers()
    await rec.startRecording(() => {})
    // old close: host says no, and audio is still flowing for a while, so it settles and retries
    audioControl.mockResolvedValueOnce(false)
    const flowing = setInterval(() => rec.onAudioFrame({ audioPcm: frame() }), 100)
    const stop = rec.stopRecording()
    const onLimit = vi.fn()
    const restart = rec.startRecording(onLimit)
    // the old stream is still delivering at the 500 ms check, which forces the retry; it ends right after
    await vi.advanceTimersByTimeAsync(550)
    clearInterval(flowing)
    await vi.advanceTimersByTimeAsync(700)
    expect((await stop)!.micClose).toBe('host')
    await restart
    // every close belonging to the old recording happened before the new open, and none after it
    const order = audioControl.mock.calls.map(c => c[0])
    expect(order.lastIndexOf(true)).toBe(order.length - 1)
    expect(rec.isRecording()).toBe(true)
    rec.onAudioFrame({ audioPcm: frame() })
    expect(rec.recordedSeconds().events).toBe(1)
  })

  it('undoes an open that completes after stop was requested', async () => {
    const open = deferred<boolean>()
    audioControl.mockImplementationOnce(() => open.promise)
    const start = rec.startRecording(() => {})
    await tick()
    const stop = rec.stopRecording()
    open.resolve(true)
    await expect(start).rejects.toThrow('cancelled')
    expect((await stop)!.micClose).toBe('host')
    // the close was queued behind the open, never before it
    expect(audioControl.mock.calls[0][0]).toBe(true)
    expect(audioControl.mock.calls.slice(1).every(c => c[0] === false)).toBe(true)
    expect(rec.micMaybeLeftOpen()).toBe(false)
  })

  it('lets only the owner stop a recording', async () => {
    await rec.startRecording(() => {}, 'glasses')
    rec.onAudioFrame({ audioPcm: frame() })
    const calls = audioControl.mock.calls.length
    expect(await rec.stopRecording('phone-spike')).toBeNull()
    expect(audioControl.mock.calls.length).toBe(calls) // the mic was not touched
    expect(rec.isRecording()).toBe(true)
    expect(rec.recordedSeconds('phone-spike')).toEqual({ seconds: 0, events: 0 })
    await expect(rec.startRecording(() => {}, 'phone-spike')).rejects.toThrow('already recording')
    expect(rec.isRecording()).toBe(true)
    const r = await rec.stopRecording('glasses')
    expect(r!.stats.events).toBe(1)
  })

  it('never opens the mic when stop is requested before the open has begun', async () => {
    const start = rec.startRecording(() => {})
    const stop = rec.stopRecording()
    await expect(start).rejects.toThrow('cancelled')
    await stop
    expect(audioControl.mock.calls.some(c => c[0] === true)).toBe(false)
    expect(rec.isRecording()).toBe(false)
  })

  it('closes the mic when the app is disposed mid-recording and accepts no new start', async () => {
    await rec.startRecording(() => {})
    rec.disposeRecorder()
    await tick()
    expect(audioControl).toHaveBeenLastCalledWith(false, 'glasses')
    expect(rec.isRecording()).toBe(false)
    await expect(rec.startRecording(() => {})).rejects.toThrow('disposed')
  })

  it('closes the mic when the app is disposed while the mic is still opening', async () => {
    const open = deferred<boolean>()
    audioControl.mockImplementationOnce(() => open.promise)
    const start = rec.startRecording(() => {})
    await tick()
    rec.disposeRecorder()
    open.resolve(true)
    await expect(start).rejects.toThrow('cancelled')
    await tick()
    expect(audioControl).toHaveBeenLastCalledWith(false, 'glasses')
    expect(rec.micMaybeLeftOpen()).toBe(false)
  })
})

describe('mic spike controller', () => {
  const recording = (over: Partial<Recording> = {}): Recording => ({
    pcm: frame(),
    stats: computeStats({ chunkSizes: [3200], arrivals: [100], startedAt: 0, stoppedAt: 200, pcm: frame() }),
    limit: null,
    micClose: 'host',
    ...over,
  })
  const transcript = (text: string) => ({ text, audio_seconds: 0.1, elapsed_ms: 1000, model: 'm', vad: true })

  const row = (id: string, text: string | null, over: Partial<ComparisonRow> = {}): ComparisonRow => ({
    id, label: id, model: `m/${id}`, note: null, text, elapsed_ms: 900, usd_per_minute: 0.000513, usd: 0.00004,
    error: text === null ? 'Error 3040' : null, keys: text === null ? null : ['text'], usage: text === null ? null : { neurons: 3.5 }, ...over,
  })
  const comparison = (rows = [row('turbo-vad', '明日の東京の天気は?'), row('nova-3', '明日の東京の元気は'), row('whisper', null)]): Comparison => ({
    audio_seconds: 3.4, audio_bytes: 108800, order: 'sequential', retries: 0, hint: 'h', pricing: { source: 's', as_of: '2026-12-12' }, rows,
  })
  let plan: SpikePlan = { vad: true, compare: false, reference: null }
  let exported: Trial[] = []

  function setup() {
    plan = { vad: true, compare: false, reference: null }
    exported = []
    const views: SpikeView[] = []
    let onLimit: ((r: 'cap' | 'deadline') => void) | null = null
    const deps = {
      startRecording: vi.fn(async (cb: (r: 'cap' | 'deadline') => void) => { onLimit = cb }),
      stopRecording: vi.fn(async (): Promise<Recording | null> => recording()),
      recordedSeconds: () => ({ seconds: 1, events: 10 }),
      transcribe: vi.fn(async (_pcm: Uint8Array, _o: { vad: boolean; signal?: AbortSignal }) => transcript('こんにちは')),
      compare: vi.fn(async (_pcm: Uint8Array, _o: { signal?: AbortSignal }): Promise<Comparison> => comparison()),
      getPlan: (): SpikePlan => plan,
      render: (v: SpikeView) => void views.push({ ...v }),
      onTrials: (t: Trial[]) => void (exported = t),
    }
    const spike = createMicSpike(deps)
    return { spike, deps, views, last: () => views[views.length - 1], limit: (r: 'cap' | 'deadline') => onLimit!(r) }
  }

  it('records, transcribes and returns to idle with the result still shown', async () => {
    const { spike, deps, last } = setup()
    spike.toggle()
    await tick()
    expect(spike.phase()).toBe('recording')
    spike.toggle()
    await tick()
    expect(spike.phase()).toBe('idle')
    expect(deps.transcribe).toHaveBeenCalledTimes(1)
    expect(deps.transcribe.mock.calls[0][1].vad).toBe(true)
    expect(last()).toMatchObject({ phase: 'idle' })
    expect(last().text).toContain('「こんにちは」')
  })

  it('ignores the button while starting and while finishing', async () => {
    const { spike, deps } = setup()
    const open = deferred<void>()
    deps.startRecording.mockImplementationOnce(() => open.promise)
    spike.toggle()
    spike.toggle()
    expect(deps.startRecording).toHaveBeenCalledTimes(1)
    open.resolve()
    await tick()
    const stop = deferred<Recording | null>()
    deps.stopRecording.mockImplementationOnce(() => stop.promise)
    spike.toggle()
    spike.toggle()
    expect(deps.stopRecording).toHaveBeenCalledTimes(1)
    stop.resolve(recording())
    await tick()
    expect(spike.phase()).toBe('idle')
  })

  it('does not lose a limit that fires while the mic is still opening', async () => {
    const { spike, deps, last } = setup()
    const open = deferred<void>()
    deps.startRecording.mockImplementationOnce(async cb => { cb('cap'); await open.promise })
    deps.stopRecording.mockResolvedValueOnce(recording({ limit: 'cap' }))
    spike.toggle()
    await tick()
    expect(deps.stopRecording).not.toHaveBeenCalled()
    open.resolve()
    await tick()
    expect(deps.stopRecording).toHaveBeenCalledTimes(1)
    expect(last().text).toContain('30 秒の上限で自動停止しました')
  })

  it('stops by itself when the limit fires during recording', async () => {
    const { spike, deps, limit, last } = setup()
    deps.stopRecording.mockResolvedValueOnce(recording({ limit: 'deadline', pcm: new Uint8Array(0) }))
    spike.toggle()
    await tick()
    limit('deadline')
    await tick()
    expect(spike.phase()).toBe('idle')
    expect(deps.transcribe).not.toHaveBeenCalled()
    expect(last().text).toContain('時間切れ')
  })

  it('says how the mic close was confirmed', async () => {
    const { spike, deps, last } = setup()
    deps.stopRecording.mockResolvedValueOnce(recording({ micClose: 'quiet' }))
    spike.toggle()
    await tick()
    spike.toggle()
    await tick()
    expect(last().text).toContain('マイク停止: 未確認')
    expect(last().text).not.toContain('⚠')
  })

  it('warns when the mic could not be closed', async () => {
    const { spike, deps, last } = setup()
    deps.stopRecording.mockResolvedValueOnce(recording({ micClose: 'streaming' }))
    spike.toggle()
    await tick()
    spike.toggle()
    await tick()
    expect(last().text).toContain('マイクを閉じられませんでした')
  })

  it('shows a failed start and a failed transcription, and recovers', async () => {
    const { spike, deps, last } = setup()
    deps.startRecording.mockRejectedValueOnce(new Error('拒否'))
    spike.toggle()
    await tick()
    expect(last()).toMatchObject({ phase: 'idle', text: '開始失敗: 拒否' })
    deps.transcribe.mockRejectedValueOnce(new Error('server error 502'))
    spike.toggle()
    await tick()
    spike.toggle()
    await tick()
    expect(last().phase).toBe('idle')
    expect(last().text).toContain('文字起こし失敗: server error 502')
  })

  it('discards the audio without sending when interrupted while recording', async () => {
    const { spike, deps, last } = setup()
    spike.toggle()
    await tick()
    spike.interrupt('スマホの画面が非表示になった')
    await tick()
    expect(deps.stopRecording).toHaveBeenCalledTimes(1)
    expect(deps.transcribe).not.toHaveBeenCalled()
    expect(last()).toMatchObject({ phase: 'idle' })
    expect(last().text).toContain('録音を破棄しました')
  })

  it('discards when interrupted while the mic is still opening, and the late start does nothing', async () => {
    const { spike, deps, last } = setup()
    const open = deferred<void>()
    deps.startRecording.mockImplementationOnce(() => open.promise)
    spike.toggle()
    spike.interrupt('グラスのアプリが背面に移った')
    open.reject(new Error('cancelled'))
    await tick()
    expect(spike.phase()).toBe('idle')
    expect(deps.transcribe).not.toHaveBeenCalled()
    expect(last().text).toContain('録音を破棄しました')
  })

  it('lets the transcription finish when an interrupt arrives after capture has ended', async () => {
    const { spike, deps } = setup()
    const stop = deferred<Recording | null>()
    spike.toggle()
    await tick()
    deps.stopRecording.mockImplementationOnce(() => stop.promise)
    spike.toggle()
    // "finishing" is past the point of capture; an interrupt here is a no-op and the result is still shown
    spike.interrupt('x')
    stop.resolve(recording())
    await tick()
    expect(deps.transcribe).toHaveBeenCalledTimes(1)
  })

  it('renders nothing and aborts the request after dispose', async () => {
    const { spike, deps, views } = setup()
    const pending = deferred<ReturnType<typeof transcript>>()
    let signal: AbortSignal | undefined
    deps.transcribe.mockImplementationOnce((_p, o) => { signal = o.signal; return pending.promise })
    spike.toggle()
    await tick()
    spike.toggle()
    await tick()
    const before = views.length
    spike.dispose()
    expect(signal!.aborted).toBe(true)
    pending.resolve(transcript('遅れて届いた'))
    await tick()
    expect(views.length).toBe(before)
    spike.toggle()
    expect(deps.startRecording).toHaveBeenCalledTimes(1)
  })

  it('does not re-enable the UI when disposed while the mic is opening', async () => {
    const { spike, deps, views } = setup()
    const open = deferred<void>()
    deps.startRecording.mockImplementationOnce(() => open.promise)
    spike.toggle()
    const before = views.length
    spike.dispose()
    open.resolve()
    await tick()
    expect(views.length).toBe(before)
    expect(deps.stopRecording).not.toHaveBeenCalled()
  })

  it('in comparison mode scores every model against the sentence fixed when recording started', async () => {
    const { spike, deps, last } = setup()
    plan = { vad: true, compare: true, reference: { no: 2, kind: '短い質問', text: '明日の東京の天気は？' } }
    spike.toggle()
    await tick()
    // changing the form while recording must not change what this recording is judged against
    plan = { vad: true, compare: false, reference: { no: 1, kind: '短い質問', text: '今日の予定を教えて' } }
    spike.toggle()
    await tick()
    expect(deps.compare).toHaveBeenCalledTimes(1)
    expect(deps.transcribe).not.toHaveBeenCalled()
    expect(exported.length).toBe(1)
    const t = exported[0]
    expect(t.reference?.no).toBe(2)
    expect(t.rows[0]).toMatchObject({ id: 'turbo-vad', strict: { errors: 0 }, lenient: { errors: 0 } })
    expect(t.rows[1].strict).toMatchObject({ errors: 1, length: 9 })
    expect(t.rows[2]).toMatchObject({ text: null, strict: null, lenient: null })
    expect(t.capture).toMatchObject({ events: 1, mic_close: 'host' })
    expect(last().phase).toBe('idle')
    expect(last().text).toContain('誤り率 0.0%')
    expect(last().text).toContain('失敗: Error 3040')
    // the export carries the raw transcripts, so scores can be recomputed elsewhere
    const line = JSON.parse(exportTrials(exported))
    expect(line.rows[1].text).toBe('明日の東京の元気は')
    expect(line.pricing.as_of).toBe('2026-12-12')
    // enough to reproduce the scores and the cost: rules, list price, metered usage, exact audio length
    expect(line.scoring.version).toBe('cer-1')
    expect(line.scoring.lenient_variants.length).toBeGreaterThan(5)
    expect(line.app_version).toMatch(/^\d+\.\d+\.\d+$/)
    expect(line.audio_bytes).toBe(108800)
    expect(line.rows[0]).toMatchObject({ usd_per_minute: 0.000513, usage: { neurons: 3.5 } })
    expect(describeTrial(t)).toContain('No.2「明日の東京の天気は？」')
  })

  it('numbers the runs, has no score for silence or free speech, and can clear the results', async () => {
    const { spike, deps } = setup()
    const run = async () => { spike.toggle(); await tick(); spike.toggle(); await tick() }
    plan = { vad: true, compare: true, reference: { no: 12, kind: '無音', text: '' } }
    deps.compare.mockResolvedValueOnce(comparison([row('turbo', 'ご視聴ありがとうございました'), row('turbo-vad', '')]))
    await run()
    plan = { vad: true, compare: true, reference: null }
    await run()
    expect(exported.map(t => t.trial)).toEqual([1, 2])
    expect(exported[0].rows.every(r => r.strict === null)).toBe(true)
    expect(describeTrial(exported[0])).toContain('No.12（無音）')
    expect(describeTrial(exported[1])).toContain('正解文なし')
    expect(exportTrials(exported).split('\n').length).toBe(2)
    spike.clearTrials()
    expect(exported).toEqual([])
  })

  it('shows a failed comparison and records no trial', async () => {
    const { spike, deps, last } = setup()
    plan = { vad: true, compare: true, reference: null }
    deps.compare.mockRejectedValueOnce(new Error('server error 429 rate_limited'))
    spike.toggle()
    await tick()
    spike.toggle()
    await tick()
    expect(last().text).toContain('比較に失敗: server error 429 rate_limited')
    expect(exported).toEqual([])
    expect(last().phase).toBe('idle')
  })
})
