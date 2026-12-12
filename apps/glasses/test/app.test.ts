import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RelayRequest, Transcription } from '../src/api/relay.ts'
import type { Recording } from '../src/audio/recorder.ts'
import { computeStats } from '../src/audio/stats.ts'
import { confirmLines } from '../src/glasses/state.ts'
import { LINES_PER_PAGE } from '../src/glasses/layout.ts'

// ---- mocks (must be declared before importing the module under test) ----
const relay = vi.hoisted(() => ({
  createRequest: vi.fn<(i: { conversationId: string; clientRequestId: string; text: string }) => Promise<RelayRequest>>(),
  getRequest: vi.fn<(id: string) => Promise<RelayRequest>>(),
  abandonRequest: vi.fn<(id: string) => Promise<RelayRequest>>(),
  transcribe: vi.fn<(pcm: Uint8Array, opts: { vad: boolean; signal?: AbortSignal }) => Promise<Transcription>>(),
}))
vi.mock('../src/api/relay.ts', async importOriginal => {
  const orig = await importOriginal<typeof import('../src/api/relay.ts')>()
  return { ...orig, ...relay }
})

// The recorder is mocked like the relay: the controller is tested against its contract, not the mic.
const recorder = vi.hoisted(() => ({
  startRecording: vi.fn<(onLimit: (r: 'cap' | 'deadline') => void, owner?: string) => Promise<void>>(),
  stopRecording: vi.fn<(owner?: string) => Promise<unknown>>(),
}))
vi.mock('../src/audio/recorder.ts', () => ({ ...recorder, MAX_WALL_MS: 31000 }))

const sdk = vi.hoisted(() => ({
  rebuild: vi.fn(async () => true),
  create: vi.fn(async () => 0),
  shutdown: vi.fn(async () => true),
}))
vi.mock('@evenrealities/even_hub_sdk', () => ({
  OsEventTypeList: {
    CLICK_EVENT: 0, SCROLL_TOP_EVENT: 1, SCROLL_BOTTOM_EVENT: 2, DOUBLE_CLICK_EVENT: 3, FOREGROUND_ENTER_EVENT: 4,
    FOREGROUND_EXIT_EVENT: 5, LONG_PRESS_EVENT: 9, LONG_PRESS_RELEASE_EVENT: 10,
  },
  CreateStartUpPageContainer: class { constructor(public p: unknown) {} },
  RebuildPageContainer: class { constructor(public p: unknown) {} },
  TextContainerProperty: class { constructor(public p: unknown) { Object.assign(this, p) } },
}))

// Minimal localStorage shim (no jsdom dependency).
const mem = new Map<string, string>()
;(globalThis as any).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, String(v)),
  removeItem: (k: string) => void mem.delete(k),
  clear: () => mem.clear(),
}

type App = typeof import('../src/glasses/app.ts')
type Store = typeof import('../src/store/settings.ts')
let app: App
let store: Store
async function loadModules() {
  vi.resetModules()
  app = await import('../src/glasses/app.ts')
  store = await import('../src/store/settings.ts')
}
const dispose = () => app.dispose()
const getScreen = () => app.getScreen()
const handleInput = (e: number, source: number | null = null) => app.handleInput(e as any, source)
const initGlasses = (b: unknown) => app.initGlasses(b as any)
const getPending = () => store.getPending()
const initSettingsStore = (b: unknown) => store.initSettingsStore(b as any)
const saveSettings = (s: Parameters<Store['saveSettings']>[0]) => store.saveSettings(s)
const setPending = (p: Parameters<Store['setPending']>[0]) => store.setPending(p)

const bridge = {
  createStartUpPageContainer: sdk.create,
  rebuildPageContainer: sdk.rebuild,
  shutDownPageContainer: sdk.shutdown,
  getLocalStorage: async () => '',
  setLocalStorage: async () => true,
} as any

const CLICK = 0, DOUBLE = 3
const req = (over: Partial<RelayRequest> = {}): RelayRequest => ({
  request_id: 'r1', conversation_id: 'c', client_request_id: 'k', text: 'q', status: 'accepted', answer: null, error: null, ...over,
})
const tick = () => new Promise(r => setTimeout(r, 0))
const flush = async (n = 4) => { for (let i = 0; i < n; i++) await tick() }

async function boot(inputMode: 'voice' | 'fixed' = 'fixed') {
  localStorage.clear()
  await initSettingsStore(bridge)
  await saveSettings({ deviceToken: 'tok', fixedText: 'テスト', inputMode })
  await initGlasses(bridge)
}

beforeEach(async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  await loadModules()
  relay.createRequest.mockReset()
  relay.getRequest.mockReset()
  relay.abandonRequest.mockReset()
  relay.transcribe.mockReset()
  recorder.startRecording.mockReset()
  recorder.stopRecording.mockReset()
})
afterEach(() => {
  dispose()
  vi.useRealTimers()
})

describe('glasses app', () => {
  it('sends on tap, polls, and shows the answer; pending survives until "new question"', async () => {
    await boot()
    expect(getScreen().kind).toBe('idle')
    relay.createRequest.mockResolvedValue(req())
    relay.getRequest.mockResolvedValueOnce(req({ status: 'processing' })).mockResolvedValue(req({ status: 'completed', answer: 'A' }))

    handleInput(CLICK)
    await flush()
    expect(getScreen().kind).toBe('waiting')
    expect(getPending()?.requestId).toBe('r1')

    await vi.advanceTimersByTimeAsync(2100)
    expect(getScreen().kind).toBe('waiting')
    await vi.advanceTimersByTimeAsync(2100)
    expect(getScreen()).toMatchObject({ kind: 'answer', pages: [['A']] })
    expect(getPending()?.requestId).toBe('r1') // kept for reopen

    handleInput(CLICK) // new question
    await flush()
    expect(getScreen().kind).toBe('idle')
    expect(getPending()).toBeNull()
  })

  it('double tap during send does not double-post', async () => {
    await boot()
    let resolve!: (r: RelayRequest) => void
    relay.createRequest.mockReturnValue(new Promise<RelayRequest>(r => { resolve = r }))
    handleInput(CLICK)
    handleInput(CLICK)
    handleInput(CLICK)
    await flush()
    expect(relay.createRequest).toHaveBeenCalledTimes(1)
    resolve(req({ status: 'completed', answer: 'x' }))
    await flush()
    expect(getScreen().kind).toBe('answer')
  })

  it('reuses the same client_request_id and text when a create never returned', async () => {
    await boot()
    await setPending({ clientRequestId: 'old-key', requestId: null, conversationId: 'c', text: '古い質問', startedAt: Date.now() })
    await saveSettings({ fixedText: '新しい質問' })
    relay.createRequest.mockResolvedValue(req({ status: 'completed', answer: 'ok' }))
    handleInput(CLICK)
    await flush()
    expect(relay.createRequest).toHaveBeenCalledWith(expect.objectContaining({ clientRequestId: 'old-key', text: '古い質問' }))
  })

  it('reopen with a pending request re-fetches instead of re-sending', async () => {
    await boot()
    await setPending({ clientRequestId: 'k', requestId: 'r9', conversationId: 'c', text: 'q', startedAt: Date.now() - 30_000 })
    relay.getRequest.mockResolvedValue(req({ request_id: 'r9', status: 'completed', answer: 'late' }))
    // simulate app restart: fresh module state, same storage
    await loadModules()
    await initSettingsStore(bridge)
    await initGlasses(bridge)
    await flush()
    expect(relay.createRequest).not.toHaveBeenCalled()
    expect(getScreen()).toMatchObject({ kind: 'answer', requestId: 'r9' })
  })

  it('network errors while waiting still hit the 120s limit and offer re-check', async () => {
    await boot()
    relay.createRequest.mockResolvedValue(req())
    relay.getRequest.mockRejectedValue(Object.assign(new (await import('../src/api/relay.ts')).RelayError('net', 'network')))
    handleInput(CLICK)
    await flush()
    await vi.advanceTimersByTimeAsync(125_000)
    expect(getScreen()).toMatchObject({ kind: 'waiting', timedOut: true })
    const calls = relay.getRequest.mock.calls.length
    handleInput(CLICK) // 再確認
    await vi.advanceTimersByTimeAsync(10)
    expect(relay.getRequest.mock.calls.length).toBe(calls + 1)
  })

  it('abandon failure keeps the pending request and offers retry', async () => {
    await boot()
    relay.createRequest.mockResolvedValue(req())
    relay.getRequest.mockResolvedValue(req())
    relay.abandonRequest.mockRejectedValue(new Error('boom'))
    handleInput(CLICK)
    await flush()
    handleInput(DOUBLE)
    await flush()
    expect(getScreen().kind).toBe('error')
    expect(getPending()?.requestId).toBe('r1')
    handleInput(DOUBLE) // back -> resume waiting on the known request
    await flush()
    expect(getScreen().kind).toBe('waiting')
  })

  it('abandon success clears pending and returns to idle; a late poll result is ignored', async () => {
    await boot()
    relay.createRequest.mockResolvedValue(req())
    let resolvePoll!: (r: RelayRequest) => void
    relay.getRequest.mockReturnValue(new Promise<RelayRequest>(r => { resolvePoll = r }))
    relay.abandonRequest.mockResolvedValue(req({ status: 'failed', error: 'abandoned' }))
    handleInput(CLICK)
    await flush()
    await vi.advanceTimersByTimeAsync(2100) // poll in flight
    handleInput(DOUBLE)
    await flush()
    expect(getScreen().kind).toBe('idle')
    expect(getPending()).toBeNull()
    resolvePoll(req({ status: 'completed', answer: 'stale' }))
    await flush()
    expect(getScreen().kind).toBe('idle')
  })

  it('a definite failure clears pending and "戻る" goes to idle', async () => {
    await boot()
    relay.createRequest.mockResolvedValue(req({ status: 'failed', error: 'dispatch_failed' }))
    handleInput(CLICK)
    await flush()
    expect(getScreen()).toMatchObject({ kind: 'error', retryable: false })
    expect(getPending()).toBeNull()
    handleInput(DOUBLE)
    await flush()
    expect(getScreen().kind).toBe('idle')
  })

  it('foreground re-entry while a poll is in flight does not start a second GET or regress the screen', async () => {
    await boot()
    relay.createRequest.mockResolvedValue(req())
    let resolveFirst!: (r: RelayRequest) => void
    relay.getRequest
      .mockReturnValueOnce(new Promise<RelayRequest>(r => { resolveFirst = r }))
      .mockResolvedValue(req({ status: 'processing' }))
    handleInput(CLICK)
    await flush()
    await vi.advanceTimersByTimeAsync(2100) // first GET in flight
    app.refresh()
    app.refresh()
    await vi.advanceTimersByTimeAsync(10)
    expect(relay.getRequest).toHaveBeenCalledTimes(1)
    resolveFirst(req({ status: 'completed', answer: 'done' }))
    await flush()
    expect(getScreen().kind).toBe('answer')
    await vi.advanceTimersByTimeAsync(6000)
    expect(getScreen().kind).toBe('answer') // no stale "processing" regression
  })

  it('a host-storage delete that fails cannot resurrect the pending request on restart', async () => {
    await boot()
    const hostStore = new Map<string, string>()
    const flaky = { ...bridge, getLocalStorage: async (k: string) => hostStore.get(k) ?? '', setLocalStorage: async (k: string, v: string) => { if (v.includes('"value":null')) throw new Error('host down'); hostStore.set(k, v); return true } }
    await initSettingsStore(flaky)
    await setPending({ clientRequestId: 'k', requestId: 'r1', conversationId: 'c', text: 'q', startedAt: Date.now() })
    await vi.advanceTimersByTimeAsync(5)
    await setPending(null) // host write fails, WebView tombstone is newer
    await loadModules()
    await initSettingsStore(flaky)
    expect(getPending()).toBeNull()
  })

  it('dispose stops continuations: a late create response does not render or schedule polls', async () => {
    await boot()
    let resolve!: (r: RelayRequest) => void
    relay.createRequest.mockReturnValue(new Promise<RelayRequest>(r => { resolve = r }))
    handleInput(CLICK)
    await flush()
    dispose()
    const rebuilds = sdk.rebuild.mock.calls.length
    resolve(req())
    await flush()
    await vi.advanceTimersByTimeAsync(5000)
    expect(sdk.rebuild.mock.calls.length).toBe(rebuilds)
    expect(relay.getRequest).not.toHaveBeenCalled()
  })
})

// ---------- voice input ----------

const UP = 1, DOWN = 2
/** Like flush(), but also lets the confirm screen decide a tap (it waits to rule out a double tap). */
const settle = async () => { await vi.advanceTimersByTimeAsync(900); await flush() }
const headerShown = () => (sdk.rebuild.mock.calls.at(-1) as any)[0].p.textObject[1].content as string
function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
const recording = (over: Partial<Recording> = {}): Recording => {
  // half a second: long enough to count as a question (the controller drops anything under 0.3 s)
  const pcm = new Uint8Array(16000).fill(1)
  return { pcm, stats: computeStats({ chunkSizes: Array(10).fill(1600), arrivals: Array.from({ length: 10 }, (_, i) => 50 * (i + 1)), startedAt: 0, stoppedAt: 550, pcm }), limit: null, micClose: 'host', ...over }
}
const heard = (text: string): Transcription => ({ text, audio_seconds: 1, elapsed_ms: 900, model: 'm', vad: true })

/** Boot in voice mode with a mic that opens, closes and hears `text`. Returns the limit trigger of the last start. */
async function bootVoice(text = '明日の天気は？') {
  await boot('voice')
  let onLimit: ((r: 'cap' | 'deadline') => void) | null = null
  recorder.startRecording.mockImplementation(async cb => { onLimit = cb })
  recorder.stopRecording.mockResolvedValue(recording())
  relay.transcribe.mockResolvedValue(heard(text))
  return { limit: (r: 'cap' | 'deadline') => onLimit!(r) }
}

describe('voice input', () => {
  it('records on tap, shows the transcript for confirmation, and sends exactly that text', async () => {
    await bootVoice()
    relay.createRequest.mockResolvedValue(req({ status: 'completed', answer: '晴れです' }))
    handleInput(CLICK)
    await settle()
    expect(getScreen().kind).toBe('recording')
    expect(recorder.startRecording).toHaveBeenCalledWith(expect.any(Function), 'glasses')
    expect(relay.createRequest).not.toHaveBeenCalled()

    handleInput(CLICK)
    await settle()
    expect(recorder.stopRecording).toHaveBeenCalledWith('glasses')
    expect(relay.transcribe.mock.calls[0][1].vad).toBe(true)
    expect(getScreen()).toMatchObject({ kind: 'confirm', text: '明日の天気は？', choice: 'send' })
    expect(relay.createRequest).not.toHaveBeenCalled() // nothing is sent before the confirming tap
    expect(getPending()).toBeNull() // an unconfirmed transcript is not stored

    handleInput(CLICK)
    await settle()
    expect(relay.createRequest).toHaveBeenCalledWith(expect.objectContaining({ text: '明日の天気は？' }))
    expect(getScreen().kind).toBe('answer')
  })

  it('draws the recording screen before the mic opens and does not redraw while recording', async () => {
    await bootVoice()
    const draw = deferred<boolean>()
    sdk.rebuild.mockImplementationOnce(() => draw.promise)
    handleInput(CLICK)
    await settle()
    expect(recorder.startRecording).not.toHaveBeenCalled()
    draw.resolve(true)
    await settle()
    expect(recorder.startRecording).toHaveBeenCalledTimes(1)
    const rebuilds = sdk.rebuild.mock.calls.length
    app.refresh()
    await settle()
    expect(sdk.rebuild.mock.calls.length).toBe(rebuilds)
  })

  it('remembers a tap and a limit that arrive while the mic is opening, and stops exactly once', async () => {
    await bootVoice()
    const open = deferred<void>()
    let onLimit!: (r: 'cap' | 'deadline') => void
    recorder.startRecording.mockImplementationOnce(cb => { onLimit = cb; return open.promise })
    handleInput(CLICK)
    await settle()
    handleInput(CLICK) // stop requested while still opening
    onLimit('deadline')
    await settle()
    expect(recorder.stopRecording).not.toHaveBeenCalled()
    expect(getScreen().kind).toBe('recording')
    open.resolve()
    await settle()
    expect(recorder.stopRecording).toHaveBeenCalledTimes(1)
    expect(relay.transcribe).toHaveBeenCalledTimes(1)
    expect(getScreen().kind).toBe('confirm')
  })

  it('a tap and the 30 s cap at the same moment still stop and transcribe once', async () => {
    const { limit } = await bootVoice()
    handleInput(CLICK)
    await settle()
    handleInput(CLICK)
    limit('cap')
    handleInput(CLICK)
    await settle()
    expect(recorder.stopRecording).toHaveBeenCalledTimes(1)
    expect(relay.transcribe).toHaveBeenCalledTimes(1)
  })

  it('stops by the clock on return to the foreground when timers were frozen', async () => {
    await bootVoice()
    handleInput(CLICK)
    await settle()
    vi.setSystemTime(Date.now() + 40_000)
    app.refresh()
    await settle()
    expect(recorder.stopRecording).toHaveBeenCalledTimes(1)
    expect(getScreen().kind).toBe('confirm')
  })

  it('double tap cancels while opening: the late open is ignored and nothing is transcribed or sent', async () => {
    await bootVoice()
    const open = deferred<void>()
    recorder.startRecording.mockImplementationOnce(() => open.promise)
    recorder.stopRecording.mockResolvedValue(null)
    handleInput(CLICK)
    await settle()
    handleInput(DOUBLE)
    expect(getScreen()).toMatchObject({ kind: 'idle', notice: '録音をやめました' })
    open.reject(new Error('cancelled'))
    await settle()
    expect(getScreen().kind).toBe('idle')
    expect(relay.transcribe).not.toHaveBeenCalled()
    expect(relay.createRequest).not.toHaveBeenCalled()
  })

  it('cancel while the mic is closing ignores the late recording', async () => {
    await bootVoice()
    const closing = deferred<unknown>()
    handleInput(CLICK)
    await settle()
    recorder.stopRecording.mockImplementationOnce(() => closing.promise)
    handleInput(CLICK)
    await settle()
    expect(getScreen().kind).toBe('transcribing')
    handleInput(DOUBLE)
    closing.resolve(recording())
    await settle()
    expect(getScreen()).toMatchObject({ kind: 'idle', notice: '音声入力をやめました' })
    expect(relay.transcribe).not.toHaveBeenCalled()
  })

  it('cancel during speech-to-text aborts the request and ignores a late transcript', async () => {
    await bootVoice()
    const stt = deferred<Transcription>()
    let signal: AbortSignal | undefined
    relay.transcribe.mockImplementationOnce((_p, o) => { signal = o.signal; return stt.promise })
    handleInput(CLICK)
    await settle()
    handleInput(CLICK)
    await settle()
    handleInput(DOUBLE)
    expect(signal!.aborted).toBe(true)
    stt.resolve(heard('遅れて届いた'))
    await settle()
    expect(getScreen().kind).toBe('idle')
    expect(relay.createRequest).not.toHaveBeenCalled()
  })

  it('leaving the foreground cancels recording, speech-to-text and the confirm screen without sending', async () => {
    await bootVoice()
    handleInput(CLICK)
    await settle()
    app.leftForeground()
    expect(getScreen().kind).toBe('idle')
    expect(recorder.stopRecording).toHaveBeenCalledWith('glasses')

    handleInput(CLICK)
    await settle()
    handleInput(CLICK)
    await settle()
    expect(getScreen().kind).toBe('confirm')
    app.leftForeground()
    expect(getScreen().kind).toBe('idle')
    handleInput(DOUBLE) // would exit; must not send
    expect(relay.createRequest).not.toHaveBeenCalled()
  })

  it('dispose mid-recording stops the mic and ignores everything that arrives later', async () => {
    await bootVoice()
    const stt = deferred<Transcription>()
    relay.transcribe.mockImplementationOnce(() => stt.promise)
    handleInput(CLICK)
    await settle()
    handleInput(CLICK)
    await settle()
    const rebuilds = sdk.rebuild.mock.calls.length
    dispose()
    stt.resolve(heard('遅れて届いた'))
    await settle()
    expect(sdk.rebuild.mock.calls.length).toBe(rebuilds)
    expect(relay.createRequest).not.toHaveBeenCalled()
  })

  it('a refused start (mic in use by the phone-screen test) never stops the other recording', async () => {
    await bootVoice()
    recorder.startRecording.mockRejectedValueOnce(new Error('already recording'))
    handleInput(CLICK)
    await settle()
    expect(getScreen()).toMatchObject({ kind: 'idle', notice: 'スマホ側でマイクを使用中です' })
    expect(recorder.stopRecording).not.toHaveBeenCalled()
    handleInput(DOUBLE)
    expect(recorder.stopRecording).not.toHaveBeenCalled()
  })

  it('returns to idle with a reason when nothing was heard, when no audio arrived, and when speech-to-text fails', async () => {
    await bootVoice('')
    const say = async () => { handleInput(CLICK); await settle(); handleInput(CLICK); await settle() }
    await say()
    expect(getScreen()).toMatchObject({ kind: 'idle', notice: '聞き取れませんでした' })

    recorder.stopRecording.mockResolvedValueOnce(recording({ pcm: new Uint8Array(0) }))
    await say()
    expect(getScreen()).toMatchObject({ kind: 'idle', notice: '音声が届きませんでした' })

    const { RelayError } = await import('../src/api/relay.ts')
    relay.transcribe.mockRejectedValueOnce(new RelayError('server error 502', 'server', 502))
    await say()
    // not the retryable error screen: its tap would mean "re-send a request"
    expect(getScreen()).toMatchObject({ kind: 'idle', notice: '文字起こしに失敗しました' })
    expect(relay.createRequest).not.toHaveBeenCalled()
  })

  it('warns when the mic could not be closed', async () => {
    await bootVoice('')
    recorder.stopRecording.mockResolvedValueOnce(recording({ micClose: 'streaming' }))
    handleInput(CLICK)
    await settle()
    handleInput(CLICK)
    await settle()
    expect((getScreen() as { notice?: string }).notice).toContain('マイクを閉じられませんでした')
  })

  it('swipe chooses, "record again" starts a new recording, double tap discards', async () => {
    await bootVoice('一回目')
    handleInput(CLICK)
    await settle()
    handleInput(CLICK)
    await settle()
    handleInput(DOWN)
    expect(getScreen()).toMatchObject({ kind: 'confirm', choice: 'retry' })
    handleInput(UP)
    expect(getScreen()).toMatchObject({ choice: 'send' })
    handleInput(DOWN)
    relay.transcribe.mockResolvedValue(heard('二回目'))
    handleInput(CLICK) // record again
    await settle()
    expect(getScreen().kind).toBe('recording')
    expect(recorder.startRecording).toHaveBeenCalledTimes(2)
    handleInput(CLICK)
    await settle()
    expect(getScreen()).toMatchObject({ kind: 'confirm', text: '二回目', choice: 'send' })
    handleInput(DOUBLE)
    expect(getScreen()).toMatchObject({ kind: 'idle', notice: '送信をやめました' })
    expect(relay.createRequest).not.toHaveBeenCalled()
  })

  it('keeps the choice line when the transcript is long, and still sends the full text', async () => {
    const long = '長い質問です。'.repeat(40)
    const lines = confirmLines(long, 'send')
    expect(lines.length).toBe(LINES_PER_PAGE)
    expect(lines[lines.length - 1]).toContain('▶ 送信')
    expect(lines.some(l => l === '…')).toBe(true)

    await bootVoice(long)
    relay.createRequest.mockResolvedValue(req())
    relay.getRequest.mockResolvedValue(req())
    handleInput(CLICK)
    await settle()
    handleInput(CLICK)
    await settle()
    handleInput(CLICK)
    await settle()
    expect(relay.createRequest).toHaveBeenCalledWith(expect.objectContaining({ text: long }))
  })

  it('retries a failed send with the same text and key, never with the fixed text', async () => {
    await bootVoice('再送する質問')
    const { RelayError } = await import('../src/api/relay.ts')
    relay.createRequest.mockRejectedValueOnce(new RelayError('net', 'network')).mockResolvedValue(req({ status: 'completed', answer: 'ok' }))
    handleInput(CLICK)
    await settle()
    handleInput(CLICK)
    await settle()
    handleInput(CLICK)
    await settle()
    expect(getScreen()).toMatchObject({ kind: 'error', retryable: true, text: '再送する質問' })
    handleInput(CLICK) // retry
    await settle()
    const [first, second] = relay.createRequest.mock.calls.map(c => c[0])
    expect(second.text).toBe('再送する質問')
    expect(second.clientRequestId).toBe(first.clientRequestId)
    expect(getScreen().kind).toBe('answer')
  })

  it('retries after "in flight" with the same text even though the pending entry was cleared', async () => {
    await bootVoice('もう一度')
    const { RelayError } = await import('../src/api/relay.ts')
    relay.createRequest.mockRejectedValueOnce(new RelayError('busy', 'in_flight', 409)).mockResolvedValue(req({ status: 'completed', answer: 'ok' }))
    handleInput(CLICK)
    await settle()
    handleInput(CLICK)
    await settle()
    handleInput(CLICK)
    await settle()
    expect(getPending()).toBeNull()
    handleInput(CLICK) // retry
    await settle()
    expect(relay.createRequest.mock.calls[1][0].text).toBe('もう一度')
  })

  it('"back" from a failed send gives the question up: the next tap records a new one', async () => {
    await bootVoice('古い質問')
    const { RelayError } = await import('../src/api/relay.ts')
    relay.createRequest.mockRejectedValueOnce(new RelayError('net', 'network')).mockResolvedValue(req({ status: 'completed', answer: 'ok' }))
    handleInput(CLICK)
    await settle()
    handleInput(CLICK)
    await settle()
    handleInput(CLICK)
    await settle()
    handleInput(DOUBLE) // back
    await settle()
    expect(getScreen().kind).toBe('idle')
    expect(getPending()).toBeNull()
    relay.transcribe.mockResolvedValue(heard('新しい質問'))
    handleInput(CLICK)
    await settle()
    expect(getScreen().kind).toBe('recording')
    handleInput(CLICK)
    await settle()
    handleInput(CLICK)
    await settle()
    expect(relay.createRequest.mock.calls[1][0].text).toBe('新しい質問')
  })

  it('reopen finishes a confirmed question whose send never answered, with the same key', async () => {
    await bootVoice()
    await setPending({ clientRequestId: 'old-key', requestId: null, conversationId: 'c', text: '確認済みの質問', startedAt: Date.now() })
    relay.createRequest.mockResolvedValue(req({ status: 'completed', answer: 'ok' }))
    await loadModules()
    await initSettingsStore(bridge)
    await initGlasses(bridge)
    await settle()
    expect(relay.createRequest).toHaveBeenCalledWith(expect.objectContaining({ clientRequestId: 'old-key', text: '確認済みの質問' }))
    expect(recorder.startRecording).not.toHaveBeenCalled()
  })

  it('saving settings mid-recording cancels the attempt; losing the token goes to unconfigured', async () => {
    await bootVoice()
    handleInput(CLICK)
    await settle()
    app.settingsChanged()
    expect(getScreen().kind).toBe('idle')
    expect(recorder.stopRecording).toHaveBeenCalledWith('glasses')

    handleInput(CLICK)
    await settle()
    await saveSettings({ deviceToken: '' })
    app.settingsChanged()
    expect(getScreen().kind).toBe('unconfigured')
    handleInput(CLICK)
    await settle()
    expect(relay.transcribe).not.toHaveBeenCalled()
  })

  it('fixed mode still sends the fixed text on tap and never opens the mic', async () => {
    await boot('fixed')
    relay.createRequest.mockResolvedValue(req({ status: 'completed', answer: 'ok' }))
    handleInput(CLICK)
    await settle()
    expect(relay.createRequest).toHaveBeenCalledWith(expect.objectContaining({ text: 'テスト' }))
    expect(recorder.startRecording).not.toHaveBeenCalled()
  })

  it('a double tap on the confirm screen discards even when the host reports CLICK first', async () => {
    await bootVoice('送らない質問')
    handleInput(CLICK)
    await settle()
    handleInput(CLICK)
    await settle()
    expect(getScreen().kind).toBe('confirm')
    handleInput(CLICK) // first half of the double tap, as some hosts report it
    handleInput(DOUBLE)
    await settle()
    expect(getScreen()).toMatchObject({ kind: 'idle', notice: '送信をやめました' })
    expect(relay.createRequest).not.toHaveBeenCalled()
  })

  it('ignores further taps and swipes while a confirm tap is being decided, and sends once', async () => {
    await bootVoice('一度だけ')
    relay.createRequest.mockResolvedValue(req({ status: 'completed', answer: 'ok' }))
    handleInput(CLICK)
    await settle()
    handleInput(CLICK)
    await settle()
    handleInput(CLICK)
    handleInput(CLICK)
    handleInput(DOWN) // must not flip the choice to "record again" under a tap already made
    await settle()
    expect(relay.createRequest).toHaveBeenCalledTimes(1)
    expect(recorder.startRecording).toHaveBeenCalledTimes(1)
  })

  it('cancels the attempt synchronously before settings are written, so an old recording never goes to a new server', async () => {
    await bootVoice()
    const closing = deferred<unknown>()
    handleInput(CLICK)
    await settle()
    recorder.stopRecording.mockImplementationOnce(() => closing.promise)
    handleInput(CLICK)
    await settle()
    expect(getScreen().kind).toBe('transcribing')
    // what the save button does: cancel first, then write (the store changes its memory copy at once)
    app.beforeSettingsChange()
    const saving = saveSettings({ baseUrl: 'https://other.example' })
    closing.resolve(recording())
    await settle()
    await saving
    expect(relay.transcribe).not.toHaveBeenCalled()
    expect(getScreen().kind).toBe('idle')
  })

  it('keeps the "mic not closed" warning on the glasses when the transcript is fine', async () => {
    await bootVoice('聞こえた質問')
    recorder.stopRecording.mockResolvedValueOnce(recording({ micClose: 'streaming' }))
    handleInput(CLICK)
    await settle()
    handleInput(CLICK)
    await settle()
    expect(getScreen().kind).toBe('confirm')
    expect(headerShown()).toContain('⚠マイク未停止')
    // a later successful start clears it (the recorder closes the leftover mic before opening)
    handleInput(DOWN)
    handleInput(CLICK)
    await settle()
    handleInput(CLICK)
    await settle()
    expect(headerShown()).not.toContain('⚠マイク未停止')
  })

  it('shows the warning after a cancel whose mic close failed', async () => {
    await bootVoice()
    handleInput(CLICK)
    await settle()
    recorder.stopRecording.mockResolvedValueOnce(recording({ micClose: 'streaming' }))
    handleInput(DOUBLE)
    await settle()
    expect(getScreen().kind).toBe('idle')
    expect(headerShown()).toContain('⚠マイク未停止')
  })

  it('shows the warning when the attempt is cancelled while a failing mic close is still in flight', async () => {
    await bootVoice()
    const closing = deferred<unknown>()
    handleInput(CLICK)
    await settle()
    recorder.stopRecording.mockImplementationOnce(() => closing.promise)
    handleInput(CLICK) // stop: the close is now in flight
    await settle()
    recorder.stopRecording.mockResolvedValue(null) // the cancel finds no session left to stop
    handleInput(DOUBLE)
    await settle()
    expect(headerShown()).not.toContain('⚠マイク未停止')
    closing.resolve(recording({ micClose: 'streaming' }))
    await settle()
    expect(getScreen().kind).toBe('idle')
    expect(headerShown()).toContain('⚠マイク未停止')
    expect(relay.transcribe).not.toHaveBeenCalled()
  })

  it('does not open the mic when the recording screen could not be drawn', async () => {
    await bootVoice()
    sdk.rebuild.mockResolvedValueOnce(false)
    handleInput(CLICK)
    await settle()
    expect(recorder.startRecording).not.toHaveBeenCalled()
    expect(getScreen().kind).toBe('idle')
    expect((getScreen() as { notice?: string }).notice).toContain('録音を始めませんでした')
    sdk.rebuild.mockRejectedValueOnce(new Error('ble down'))
    handleInput(CLICK)
    await settle()
    expect(recorder.startRecording).not.toHaveBeenCalled()
  })
})

// ---------- push-to-talk ----------

const HOLD = 9, RELEASE = 10
const RING = 2, RIGHT = 1

describe('push-to-talk', () => {
  it('records while the ring is held and transcribes on release; nothing is sent before the confirm tap', async () => {
    await bootVoice('長押しで話した質問')
    handleInput(HOLD, RING)
    await settle()
    expect(getScreen().kind).toBe('recording')
    expect(recorder.startRecording).toHaveBeenCalledTimes(1)
    handleInput(RELEASE, RING)
    await settle()
    expect(recorder.stopRecording).toHaveBeenCalledTimes(1)
    expect(getScreen()).toMatchObject({ kind: 'confirm', text: '長押しで話した質問' })
    expect(relay.createRequest).not.toHaveBeenCalled()
  })

  it('remembers a release that arrives while the mic is still opening', async () => {
    await bootVoice()
    const open = deferred<void>()
    recorder.startRecording.mockImplementationOnce(() => open.promise)
    handleInput(HOLD, RING)
    await settle()
    handleInput(RELEASE, RING)
    expect(recorder.stopRecording).not.toHaveBeenCalled()
    open.resolve()
    await settle()
    expect(recorder.stopRecording).toHaveBeenCalledTimes(1)
  })

  it('a tap also ends a held recording (the release may be lost), and the late release changes nothing', async () => {
    await bootVoice()
    handleInput(HOLD, RING)
    await settle()
    handleInput(CLICK)
    await settle()
    expect(getScreen().kind).toBe('confirm')
    handleInput(RELEASE, RING)
    await settle()
    expect(getScreen().kind).toBe('confirm')
    expect(recorder.stopRecording).toHaveBeenCalledTimes(1)
    expect(relay.createRequest).not.toHaveBeenCalled()
  })

  it('ignores repeated long-press reports while held', async () => {
    await bootVoice()
    handleInput(HOLD, RING)
    await settle()
    handleInput(HOLD, RING)
    handleInput(HOLD, RING)
    await settle()
    expect(recorder.startRecording).toHaveBeenCalledTimes(1)
    expect(getScreen().kind).toBe('recording')
    expect(recorder.stopRecording).not.toHaveBeenCalled()
  })

  it('a release does not end a recording that was started by a tap', async () => {
    await bootVoice()
    handleInput(CLICK)
    await settle()
    handleInput(RELEASE, RING)
    await settle()
    expect(getScreen().kind).toBe('recording')
    expect(recorder.stopRecording).not.toHaveBeenCalled()
  })

  it('adopts a tap recording when the host reports CLICK first and LONG_PRESS after, so the release still ends it', async () => {
    await bootVoice()
    handleInput(CLICK, RING)
    await settle()
    handleInput(HOLD, RING)
    handleInput(RELEASE, RING)
    await settle()
    expect(recorder.startRecording).toHaveBeenCalledTimes(1)
    expect(recorder.stopRecording).toHaveBeenCalledTimes(1)
    expect(getScreen().kind).toBe('confirm')
  })

  it('does not adopt a recording that was already asked to stop', async () => {
    await bootVoice()
    const open = deferred<void>()
    recorder.startRecording.mockImplementationOnce(() => open.promise)
    handleInput(CLICK)
    await settle()
    handleInput(CLICK) // stop requested while opening
    handleInput(HOLD, RING)
    open.resolve()
    await settle()
    expect(recorder.stopRecording).toHaveBeenCalledTimes(1)
    expect(recorder.startRecording).toHaveBeenCalledTimes(1)
  })

  it('only the surface being held can release it', async () => {
    await bootVoice()
    handleInput(HOLD, RING)
    await settle()
    handleInput(RELEASE, RIGHT)
    await settle()
    expect(getScreen().kind).toBe('recording')
    handleInput(RELEASE, RING)
    await settle()
    expect(getScreen().kind).toBe('confirm')
  })

  it('a release with no source still ends a held recording', async () => {
    await bootVoice()
    handleInput(HOLD, RING)
    await settle()
    handleInput(RELEASE)
    await settle()
    expect(getScreen().kind).toBe('confirm')
  })

  it('returns to idle without calling the relay when the hold was too short to contain speech', async () => {
    await bootVoice()
    recorder.stopRecording.mockResolvedValueOnce(recording({ pcm: new Uint8Array(1600) }))
    handleInput(HOLD, RING)
    await settle()
    handleInput(RELEASE, RING)
    await settle()
    expect(relay.transcribe).not.toHaveBeenCalled()
    expect((getScreen() as { notice?: string }).notice).toContain('短すぎました')
    expect((getScreen() as { notice?: string }).notice).toContain('押している間に話してください')
  })

  it('a long press on the confirm screen records again whatever is selected, and withdraws a tap being decided', async () => {
    await bootVoice('一回目')
    handleInput(HOLD, RING)
    await settle()
    handleInput(RELEASE, RING)
    await settle()
    expect(getScreen()).toMatchObject({ kind: 'confirm', choice: 'send' })
    handleInput(CLICK, RIGHT) // an unmeasured surface may report the press as CLICK first...
    handleInput(HOLD, RIGHT) // ...and as LONG_PRESS a moment later
    await settle()
    expect(relay.createRequest).not.toHaveBeenCalled()
    expect(getScreen().kind).toBe('recording')
    expect(recorder.startRecording).toHaveBeenCalledTimes(2)
    relay.transcribe.mockResolvedValue(heard('二回目'))
    handleInput(RELEASE, RIGHT)
    await settle()
    expect(getScreen()).toMatchObject({ kind: 'confirm', text: '二回目' })
  })

  it('a stray release on the confirm screen neither sends nor discards', async () => {
    await bootVoice()
    handleInput(CLICK)
    await settle()
    handleInput(CLICK)
    await settle()
    handleInput(RELEASE, RING)
    await settle()
    expect(getScreen().kind).toBe('confirm')
    expect(relay.createRequest).not.toHaveBeenCalled()
  })

  it('a long press on the answer screen starts the next question directly', async () => {
    await bootVoice('一つ目')
    relay.createRequest.mockResolvedValue(req({ status: 'completed', answer: '答え' }))
    handleInput(HOLD, RING)
    await settle()
    handleInput(RELEASE, RING)
    await settle()
    handleInput(CLICK)
    await settle()
    expect(getScreen().kind).toBe('answer')
    relay.transcribe.mockResolvedValue(heard('二つ目'))
    handleInput(HOLD, RING)
    await settle()
    expect(getScreen().kind).toBe('recording')
    expect(getPending()).toBeNull() // the answered request is forgotten, as with "new question"
    handleInput(RELEASE, RING)
    await settle()
    expect(getScreen()).toMatchObject({ kind: 'confirm', text: '二つ目' })
    expect(relay.createRequest).toHaveBeenCalledTimes(1)
  })

  it('ignores a long press where it has no meaning: waiting, fixed mode, and with a send to finish first', async () => {
    await bootVoice()
    relay.createRequest.mockResolvedValue(req())
    relay.getRequest.mockResolvedValue(req())
    handleInput(CLICK)
    await settle()
    handleInput(CLICK)
    await settle()
    handleInput(CLICK)
    await settle()
    expect(getScreen().kind).toBe('waiting')
    handleInput(HOLD, RING)
    handleInput(RELEASE, RING)
    await settle()
    expect(getScreen().kind).toBe('waiting')
    expect(recorder.startRecording).toHaveBeenCalledTimes(1)

    await boot('fixed')
    recorder.startRecording.mockClear()
    relay.createRequest.mockClear()
    handleInput(HOLD, RING)
    await settle()
    expect(recorder.startRecording).not.toHaveBeenCalled()
    expect(relay.createRequest).not.toHaveBeenCalled()
  })

  it('logs each input with its source and the gap since the previous event', async () => {
    await bootVoice()
    let diag = ''
    app.onDiagnostics(t => { diag = t })
    handleInput(HOLD, RING)
    await settle()
    handleInput(RELEASE, RING)
    await settle()
    expect(diag).toContain('hold[リング]@idle')
    expect(diag).toMatch(/release\[リング\]@recording\(\+\d+ms\)/)
    expect(diag).toContain('開始: 長押し[リング]')
  })

  it('a long press that the host reports 600 ms after its CLICK still re-records instead of sending', async () => {
    await bootVoice('送らない')
    handleInput(HOLD, RING)
    await settle()
    handleInput(RELEASE, RING)
    await settle()
    expect(getScreen().kind).toBe('confirm')
    handleInput(CLICK, RIGHT) // an unmeasured surface, reported at finger-down
    await vi.advanceTimersByTimeAsync(600)
    expect(relay.createRequest).not.toHaveBeenCalled()
    handleInput(HOLD, RIGHT) // reported once the press is long enough
    await settle()
    expect(relay.createRequest).not.toHaveBeenCalled()
    expect(getScreen().kind).toBe('recording')
  })

  it('ignores a long press while a decided send is being stored', async () => {
    await bootVoice('送ると決めた質問')
    relay.createRequest.mockResolvedValue(req({ status: 'completed', answer: 'ok' }))
    handleInput(CLICK)
    await settle()
    handleInput(CLICK)
    await settle()
    // hold the storage write open: the screen is still "confirm" while the send is in progress
    const store = deferred<boolean>()
    const original = bridge.setLocalStorage
    bridge.setLocalStorage = () => store.promise
    try {
      handleInput(CLICK)
      await vi.advanceTimersByTimeAsync(900)
      handleInput(HOLD, RING)
      await flush()
      expect(recorder.startRecording).toHaveBeenCalledTimes(1)
    } finally {
      bridge.setLocalStorage = original
      store.resolve(true)
    }
    await settle()
    expect(relay.createRequest).toHaveBeenCalledTimes(1)
    expect(recorder.startRecording).toHaveBeenCalledTimes(1)
  })

  it('remembers a release that arrives while the recording screen is still being drawn after an answer', async () => {
    await bootVoice('一つ目')
    relay.createRequest.mockResolvedValue(req({ status: 'completed', answer: '答え' }))
    handleInput(CLICK)
    await settle()
    handleInput(CLICK)
    await settle()
    handleInput(CLICK)
    await settle()
    expect(getScreen().kind).toBe('answer')
    recorder.startRecording.mockClear()
    recorder.stopRecording.mockClear()
    const draw = deferred<boolean>()
    sdk.rebuild.mockImplementationOnce(() => draw.promise)
    handleInput(HOLD, RING)
    await flush()
    handleInput(RELEASE, RING) // the mic has not even been asked to open yet
    expect(recorder.startRecording).not.toHaveBeenCalled()
    draw.resolve(true)
    await settle()
    expect(recorder.startRecording).toHaveBeenCalledTimes(1)
    expect(recorder.stopRecording).toHaveBeenCalledTimes(1)
  })

  it('a ring tap on the confirm screen sends at once: the ring reports gestures only once they are decided', async () => {
    await bootVoice('すぐ送る')
    relay.createRequest.mockResolvedValue(req({ status: 'completed', answer: 'ok' }))
    handleInput(HOLD, RING)
    await settle()
    handleInput(RELEASE, RING)
    await settle()
    expect(getScreen().kind).toBe('confirm')
    handleInput(CLICK, RING)
    await flush() // no timer advance
    expect(relay.createRequest).toHaveBeenCalledTimes(1)
    expect(relay.createRequest).toHaveBeenCalledWith(expect.objectContaining({ text: 'すぐ送る' }))
  })

  it('a tap from the temple or from an unknown source still waits before sending', async () => {
    await bootVoice('待ってから送る')
    relay.createRequest.mockResolvedValue(req({ status: 'completed', answer: 'ok' }))
    handleInput(HOLD, RING)
    await settle()
    handleInput(RELEASE, RING)
    await settle()
    handleInput(CLICK, RIGHT)
    await flush()
    expect(relay.createRequest).not.toHaveBeenCalled()
    handleInput(DOUBLE, RIGHT)
    await settle()
    expect(relay.createRequest).not.toHaveBeenCalled()
    expect(getScreen()).toMatchObject({ kind: 'idle', notice: '送信をやめました' })
  })

  it('a ring tap on "record again" starts recording at once', async () => {
    await bootVoice()
    handleInput(HOLD, RING)
    await settle()
    handleInput(RELEASE, RING)
    await settle()
    handleInput(DOWN)
    handleInput(CLICK, RING)
    await flush()
    expect(recorder.startRecording).toHaveBeenCalledTimes(2)
    expect(relay.createRequest).not.toHaveBeenCalled()
  })
})

// ---------- interim updates from the Bot ----------

const working = (seq: number, message: string, partial: string | null = null) =>
  req({ status: 'processing', progress: { seq, message, partial_answer: partial, at: '2026-12-12T00:00:00.000Z' } })
const headerNow = () => (sdk.rebuild.mock.calls.at(-1) as any)[0].p.textObject[1].content as string
const bodyNow = () => (sdk.rebuild.mock.calls.at(-1) as any)[0].p.textObject[2].content as string

/** Voice mode, a question confirmed and sent, the relay answering "accepted" to the create call. */
async function sendVoiceQuestion() {
  await bootVoice('ハッカソンマンに聞いて')
  relay.createRequest.mockResolvedValue(req())
  handleInput(HOLD, RING)
  await settle()
  handleInput(RELEASE, RING)
  await settle()
  handleInput(CLICK, RING)
  await flush()
  expect(getScreen().kind).toBe('waiting')
}

describe('interim updates', () => {
  it('shows the status line and the partial answer while waiting, then the final answer', async () => {
    relay.getRequest.mockResolvedValueOnce(working(1, 'ハッカソンマンに確認中', 'いま分かるのはここまでです')).mockResolvedValue(req({ status: 'completed', answer: '最終の答え' }))
    await sendVoiceQuestion()
    await vi.advanceTimersByTimeAsync(2100)
    expect(getScreen()).toMatchObject({ kind: 'waiting', status: 'processing', timedOut: false, progress: { seq: 1, message: 'ハッカソンマンに確認中', page: 0 } })
    expect(headerNow()).toBe('途中経過  1/1')
    expect(bodyNow()).toContain('【ハッカソンマンに確認中】')
    expect(bodyNow()).toContain('いま分かるのはここまでです')
    await vi.advanceTimersByTimeAsync(2100)
    expect(getScreen()).toMatchObject({ kind: 'answer', pages: [['最終の答え']] })
  })

  it('does not redraw while the same update is on screen, so reading and paging are not disturbed', async () => {
    relay.getRequest.mockResolvedValue(working(1, '確認中', '途中の答え'))
    await sendVoiceQuestion()
    await vi.advanceTimersByTimeAsync(2100)
    const draws = sdk.rebuild.mock.calls.length
    await vi.advanceTimersByTimeAsync(20_000)
    expect(relay.getRequest.mock.calls.length).toBeGreaterThan(5)
    expect(sdk.rebuild.mock.calls.length).toBe(draws)
  })

  it('pages a long partial answer with swipes; a newer update replaces it and returns to the first page', async () => {
    const long = '途中までの長い答えです。'.repeat(30)
    relay.getRequest.mockResolvedValue(working(1, '確認中', long))
    await sendVoiceQuestion()
    await vi.advanceTimersByTimeAsync(2100)
    const pages = (getScreen() as any).progress.pages.length
    expect(pages).toBeGreaterThan(1)
    handleInput(DOWN)
    expect(getScreen()).toMatchObject({ progress: { page: 1 } })
    expect(headerNow()).toBe(`途中経過  2/${pages}`)
    handleInput(UP)
    handleInput(UP)
    expect(getScreen()).toMatchObject({ progress: { page: 0 } })
    handleInput(DOWN)
    relay.getRequest.mockResolvedValue(working(2, '返事が来ました。まとめています', '新しい途中の答え'))
    await vi.advanceTimersByTimeAsync(2100)
    expect(getScreen()).toMatchObject({ progress: { seq: 2, page: 0, message: '返事が来ました。まとめています' } })
    expect(bodyNow()).toContain('新しい途中の答え')
  })

  it('keeps checking by itself well past 120 s once the Bot has reported in, and stops 10 minutes after the latest update', async () => {
    relay.getRequest.mockResolvedValue(working(1, '確認中'))
    await sendVoiceQuestion()
    await vi.advanceTimersByTimeAsync(2100)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(getScreen()).toMatchObject({ kind: 'waiting', timedOut: false })
    const before = relay.getRequest.mock.calls.length
    await vi.advanceTimersByTimeAsync(30_000)
    expect(relay.getRequest.mock.calls.length).toBeGreaterThan(before) // still polling, slowly
    await vi.advanceTimersByTimeAsync(300_000)
    expect(getScreen()).toMatchObject({ kind: 'waiting', timedOut: true, progress: { seq: 1 } })
    expect(headerNow()).toContain('時間超過')
    const stopped = relay.getRequest.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(relay.getRequest.mock.calls.length).toBe(stopped)
  })

  it('a tap after the limit re-checks; a newer update clears the timeout and resumes checking', async () => {
    relay.getRequest.mockResolvedValue(working(1, '確認中'))
    await sendVoiceQuestion()
    await vi.advanceTimersByTimeAsync(2100)
    // the limit is noticed at the next check, and checks are 15 s apart by now
    await vi.advanceTimersByTimeAsync(620_000)
    expect(getScreen()).toMatchObject({ timedOut: true })
    handleInput(CLICK) // re-check: nothing new
    await flush()
    expect(getScreen()).toMatchObject({ timedOut: true, progress: { seq: 1 } })
    relay.getRequest.mockResolvedValue(working(2, 'もう少しかかります'))
    handleInput(CLICK)
    await flush()
    expect(getScreen()).toMatchObject({ timedOut: false, progress: { seq: 2 } })
    const calls = relay.getRequest.mock.calls.length
    await vi.advanceTimersByTimeAsync(20_000)
    expect(relay.getRequest.mock.calls.length).toBeGreaterThan(calls)
  })

  it('remembers when an update was first seen, so reopening the app does not restart its clock', async () => {
    relay.getRequest.mockResolvedValue(working(1, '確認中'))
    await sendVoiceQuestion()
    await vi.advanceTimersByTimeAsync(2100)
    await flush()
    const saved = getPending()!
    expect(saved.progressSeq).toBe(1)
    expect(typeof saved.progressSeenAt).toBe('number')
    // 11 minutes later the app is opened again and the relay still reports the same update
    vi.setSystemTime(Date.now() + 660_000)
    await loadModules()
    await initSettingsStore(bridge)
    await initGlasses(bridge)
    await flush()
    expect(getScreen()).toMatchObject({ kind: 'waiting', timedOut: true, progress: { seq: 1, seenAt: saved.progressSeenAt } })
  })

  it('double tap abandons from the interim view', async () => {
    relay.getRequest.mockResolvedValue(working(1, '確認中', '途中'))
    relay.abandonRequest.mockResolvedValue(req({ status: 'failed', error: 'abandoned' }))
    await sendVoiceQuestion()
    await vi.advanceTimersByTimeAsync(2100)
    handleInput(DOUBLE)
    await flush()
    expect(relay.abandonRequest).toHaveBeenCalledTimes(1)
    expect(getScreen().kind).toBe('idle')
    expect(getPending()).toBeNull()
  })

  it('without an interim update the 120 s limit is unchanged', async () => {
    relay.getRequest.mockResolvedValue(req())
    await sendVoiceQuestion()
    await vi.advanceTimersByTimeAsync(125_000)
    expect(getScreen()).toMatchObject({ kind: 'waiting', timedOut: true, progress: null })
  })

  it('a network error while an update is shown keeps the update on screen', async () => {
    const { RelayError } = await import('../src/api/relay.ts')
    relay.getRequest.mockResolvedValueOnce(working(1, '確認中', '途中')).mockRejectedValue(new RelayError('net', 'network'))
    await sendVoiceQuestion()
    await vi.advanceTimersByTimeAsync(2100)
    const draws = sdk.rebuild.mock.calls.length
    await vi.advanceTimersByTimeAsync(10_000)
    expect(getScreen()).toMatchObject({ kind: 'waiting', progress: { seq: 1 }, timedOut: false })
    expect(sdk.rebuild.mock.calls.length).toBe(draws)
  })

  it('redraws the same update when the last draw failed, and when the app returns to the foreground', async () => {
    relay.getRequest.mockResolvedValue(working(1, '確認中', '途中の答え'))
    await sendVoiceQuestion()
    sdk.rebuild.mockResolvedValueOnce(false) // the draw of the interim view is refused by the display
    await vi.advanceTimersByTimeAsync(2100)
    const afterFailed = sdk.rebuild.mock.calls.length
    await vi.advanceTimersByTimeAsync(2100) // same seq again: must be drawn this time
    expect(sdk.rebuild.mock.calls.length).toBe(afterFailed + 1)
    expect(bodyNow()).toContain('途中の答え')
    await vi.advanceTimersByTimeAsync(6000) // now in step: no more redraws
    const steady = sdk.rebuild.mock.calls.length
    await vi.advanceTimersByTimeAsync(6000)
    expect(sdk.rebuild.mock.calls.length).toBe(steady)
    app.refresh() // back in the foreground: the display may have been taken over meanwhile
    await flush()
    expect(sdk.rebuild.mock.calls.length).toBe(steady + 1)
    expect(headerNow()).toBe('途中経過  1/1')
  })

  it('a clock set back does not undo the timeout: plain waiting', async () => {
    relay.getRequest.mockResolvedValue(req())
    await sendVoiceQuestion()
    await vi.advanceTimersByTimeAsync(125_000)
    expect(getScreen()).toMatchObject({ timedOut: true })
    vi.setSystemTime(Date.now() - 90_000)
    const calls = relay.getRequest.mock.calls.length
    handleInput(CLICK) // re-check
    await flush()
    expect(relay.getRequest.mock.calls.length).toBe(calls + 1)
    expect(getScreen()).toMatchObject({ timedOut: true })
    await vi.advanceTimersByTimeAsync(20_000)
    expect(relay.getRequest.mock.calls.length).toBe(calls + 1) // automatic checking did not restart
  })

  it('a clock set back does not undo the timeout: with an interim update, until a newer one arrives', async () => {
    relay.getRequest.mockResolvedValue(working(1, '確認中'))
    await sendVoiceQuestion()
    await vi.advanceTimersByTimeAsync(2100)
    await vi.advanceTimersByTimeAsync(620_000)
    expect(getScreen()).toMatchObject({ timedOut: true })
    vi.setSystemTime(Date.now() - 300_000)
    handleInput(CLICK)
    await flush()
    expect(getScreen()).toMatchObject({ timedOut: true, progress: { seq: 1 } })
    relay.getRequest.mockResolvedValue(working(2, '返事が来ました'))
    handleInput(CLICK)
    await flush()
    expect(getScreen()).toMatchObject({ timedOut: false, progress: { seq: 2 } })
  })
})
