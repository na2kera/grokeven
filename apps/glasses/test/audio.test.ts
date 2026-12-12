import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMicSpike, type SpikeView } from '../src/audio/spike.ts'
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
    expect(r).toMatchObject({ limit: null, micClosedBy: 'host' })
    expect(rec.isRecording()).toBe(false)
    expect(rec.micLeftOpen()).toBe(false)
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
    expect(rec.micLeftOpen()).toBe(false)
  })

  it('closes the mic when the open call fails with an unknown outcome', async () => {
    audioControl.mockRejectedValueOnce(new Error('bridge down'))
    await expect(rec.startRecording(() => {})).rejects.toThrow('bridge down')
    expect(audioControl).toHaveBeenLastCalledWith(false, 'glasses')
    expect(rec.isRecording()).toBe(false)
    expect(rec.micLeftOpen()).toBe(false)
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

  it('accepts silence as proof of a close the host did not confirm (the simulator answers false)', async () => {
    vi.useFakeTimers()
    await rec.startRecording(() => {})
    rec.onAudioFrame({ audioPcm: frame() })
    audioControl.mockResolvedValue(false)
    const stop = rec.stopRecording()
    await vi.advanceTimersByTimeAsync(600)
    const r = await stop
    expect(r!.micClosedBy).toBe('silence')
    expect(audioControl.mock.calls.filter(c => c[0] === false).length).toBe(1)
    expect(rec.micLeftOpen()).toBe(false)
  })

  it('reports the mic as left open only when audio keeps arriving after every refused close', async () => {
    vi.useFakeTimers()
    await rec.startRecording(() => {})
    audioControl.mockResolvedValue(false)
    const stillStreaming = setInterval(() => rec.onAudioFrame({ audioPcm: frame() }), 100)
    const stop = rec.stopRecording()
    await vi.advanceTimersByTimeAsync(2000)
    const r = await stop
    expect(r!.micClosedBy).toBeNull()
    expect(audioControl.mock.calls.filter(c => c[0] === false).length).toBe(3)
    expect(rec.micLeftOpen()).toBe(true)
    // dispose retries; the stream has stopped by now, so silence confirms it
    clearInterval(stillStreaming)
    rec.disposeRecorder()
    await vi.advanceTimersByTimeAsync(600)
    expect(rec.micLeftOpen()).toBe(false)
  })

  it('treats a rejected close like a refused one and closes a leftover mic before the next start', async () => {
    vi.useFakeTimers()
    await rec.startRecording(() => {})
    audioControl.mockRejectedValue(new Error('bridge down'))
    const stillStreaming = setInterval(() => rec.onAudioFrame({ audioPcm: frame() }), 100)
    const stop = rec.stopRecording()
    await vi.advanceTimersByTimeAsync(2000)
    expect((await stop)!.micClosedBy).toBeNull()
    clearInterval(stillStreaming)
    audioControl.mockReset()
    audioControl.mockResolvedValue(true)
    await rec.startRecording(() => {})
    expect(audioControl.mock.calls.map(c => c[0])).toEqual([false, true])
  })

  it('undoes an open that completes after stop was requested', async () => {
    const open = deferred<boolean>()
    audioControl.mockImplementationOnce(() => open.promise)
    const start = rec.startRecording(() => {})
    const stop = rec.stopRecording()
    open.resolve(true)
    await expect(start).rejects.toThrow('cancelled')
    expect((await stop)!.micClosedBy).toBe('host')
    // the close was queued behind the open, never before it
    expect(audioControl.mock.calls[0][0]).toBe(true)
    expect(audioControl.mock.calls.slice(1).every(c => c[0] === false)).toBe(true)
    expect(rec.micLeftOpen()).toBe(false)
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
    rec.disposeRecorder()
    open.resolve(true)
    await expect(start).rejects.toThrow('cancelled')
    await tick()
    expect(audioControl).toHaveBeenLastCalledWith(false, 'glasses')
    expect(rec.micLeftOpen()).toBe(false)
  })
})

describe('mic spike controller', () => {
  const recording = (over: Partial<Recording> = {}): Recording => ({
    pcm: frame(),
    stats: computeStats({ chunkSizes: [3200], arrivals: [100], startedAt: 0, stoppedAt: 200, pcm: frame() }),
    limit: null,
    micClosedBy: 'host',
    ...over,
  })
  const transcript = (text: string) => ({ text, audio_seconds: 0.1, elapsed_ms: 1000, model: 'm', vad: true })

  function setup() {
    const views: SpikeView[] = []
    let onLimit: ((r: 'cap' | 'deadline') => void) | null = null
    const deps = {
      startRecording: vi.fn(async (cb: (r: 'cap' | 'deadline') => void) => { onLimit = cb }),
      stopRecording: vi.fn(async (): Promise<Recording | null> => recording()),
      recordedSeconds: () => ({ seconds: 1, events: 10 }),
      transcribe: vi.fn(async (_pcm: Uint8Array, _o: { vad: boolean; signal?: AbortSignal }) => transcript('こんにちは')),
      getVad: () => true,
      render: (v: SpikeView) => void views.push({ ...v }),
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
    deps.stopRecording.mockResolvedValueOnce(recording({ micClosedBy: 'silence' }))
    spike.toggle()
    await tick()
    spike.toggle()
    await tick()
    expect(last().text).toContain('音声が止まったことを確認しました')
    expect(last().text).not.toContain('⚠')
  })

  it('warns when the mic could not be closed', async () => {
    const { spike, deps, last } = setup()
    deps.stopRecording.mockResolvedValueOnce(recording({ micClosedBy: null }))
    spike.toggle()
    await tick()
    spike.toggle()
    await tick()
    expect(last().text).toContain('マイクを閉じたことを確認できませんでした')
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
})
