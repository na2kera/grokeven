import { beforeEach, describe, expect, it, vi } from 'vitest'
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
    expect(r!.capped).toBe(false)
    expect(rec.isRecording()).toBe(false)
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

  it('reports a refused start and stays idle', async () => {
    audioControl.mockResolvedValueOnce(false)
    await expect(rec.startRecording(() => {})).rejects.toThrow('マイクを開始できませんでした')
    expect(rec.isRecording()).toBe(false)
    audioControl.mockRejectedValueOnce(new Error('bridge down'))
    await expect(rec.startRecording(() => {})).rejects.toThrow('bridge down')
    expect(rec.isRecording()).toBe(false)
  })

  it('refuses a second start while recording', async () => {
    await rec.startRecording(() => {})
    await expect(rec.startRecording(() => {})).rejects.toThrow('already recording')
  })

  it('stops accepting audio at the 30 s cap and signals once', async () => {
    const onCap = vi.fn()
    await rec.startRecording(onCap)
    const big = new Uint8Array(MAX_RECORDING_BYTES / 2)
    rec.onAudioFrame({ audioPcm: big })
    expect(onCap).not.toHaveBeenCalled()
    rec.onAudioFrame({ audioPcm: big })
    rec.onAudioFrame({ audioPcm: big })
    expect(onCap).toHaveBeenCalledTimes(1)
    const r = await rec.stopRecording()
    expect(r!.capped).toBe(true)
    expect(r!.pcm.length).toBe(MAX_RECORDING_BYTES)
  })

  it('closes the mic when the app is disposed mid-recording', async () => {
    await rec.startRecording(() => {})
    rec.disposeRecorder()
    expect(audioControl).toHaveBeenLastCalledWith(false, 'glasses')
    expect(rec.isRecording()).toBe(false)
  })
})
