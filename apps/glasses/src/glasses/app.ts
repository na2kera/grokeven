import {
  type EvenAppBridge,
  CreateStartUpPageContainer,
  RebuildPageContainer,
  OsEventTypeList,
} from '@evenrealities/even_hub_sdk'
import { abandonRequest, createRequest, getRequest, RelayError, transcribe, type RelayRequest } from '../api/relay.ts'
import { MAX_WALL_MS, startRecording, stopRecording, type LimitReason } from '../audio/recorder.ts'
import { formatStats } from '../audio/stats.ts'
import { getPending, getSettings, isConfigured, setPending, type PendingRequest } from '../store/settings.ts'
import { buildScreen, centeredMessage, CONTAINER_TOTAL, paginate, wrapText } from './layout.ts'
import {
  type Input,
  type Screen,
  confirmLines,
  footerFor,
  headerFor,
  idlePreview,
  pollInterval,
  progressPages,
  RECORDING_MESSAGE,
  screenForRequest,
  toggleChoice,
  TRANSCRIBING_MESSAGE,
  turnPage,
  turnProgressPage,
  voiceIdleLines,
  waitingMessage,
  waitLimitPassed,
} from './state.ts'

/**
 * Glasses controller. Concurrency model:
 * - `generation` increments whenever the user starts or ends a request or a voice attempt; every async
 *   continuation (relay responses, poll timers, mic and transcription results) checks it and drops stale results.
 * - `busy` serializes user-initiated relay calls (send, abandon) so a second tap cannot double-post.
 *   It never wraps recording: stop and cancel must always get through.
 * - `voice` holds the one voice attempt in progress (mic opening, recording, or closing + speech-to-text).
 * - `disposed` stops every continuation after exit.
 */
let bridge: EvenAppBridge | null = null
let screen: Screen = { kind: 'idle' }
let pollTimer: ReturnType<typeof setTimeout> | null = null
let pollInFlight = false
let generation = 0
let busy = false
let disposed = false
const listeners = new Set<(s: Screen) => void>()

/** The mic is shared with the phone-screen test; this flow only ever stops its own recording. */
const VOICE_OWNER = 'glasses'
/** Relay limit for a question (apps/relay MAX_TEXT_LENGTH). */
const MAX_QUESTION_LENGTH = 2000
/** 0.3 s of audio: the relay rejects anything shorter (apps/relay MIN_PCM_BYTES). */
const MIN_QUESTION_BYTES = 9600

interface VoiceAttempt {
  gen: number
  phase: 'starting' | 'recording' | 'finishing'
  /** A stop (tap, release, 30 s cap, deadline) that arrived while the mic was still opening. */
  pendingStop: boolean
  abort: AbortController | null
  /** Push-to-talk: started by a long press, or adopted by one; only then does a release stop it. */
  hold: boolean
  /** Which input surface is being held (EventSourceType), when the host says. */
  holdSource: number | null
  /** For diagnostics: when the user asked to record, and when the mic was asked to open. */
  requestedAt: number
  openAskedAt: number | null
}
let voice: VoiceAttempt | null = null
/**
 * The host refused to close the mic and audio kept arriving. Shown in the header of every screen until a later
 * close or open succeeds, so the wearer knows even when the attempt went on to the confirm screen or was cancelled.
 */
let micStuckOpen = false
/** A tap on the confirm screen waiting to see whether it is the first half of a double tap. */
let confirmTap: ReturnType<typeof setTimeout> | null = null
/**
 * A tap on the confirm screen from an input surface whose behaviour is not known yet is acted on only after
 * this long without a double tap or a long press. A host could report CLICK as soon as the finger goes down
 * and DOUBLE_CLICK or LONG_PRESS only later; sending on that first CLICK would send a question the user was
 * about to discard or re-record.
 */
const CONFIRM_TAP_DELAY_MS = 800
/**
 * Surfaces measured on the real device to report a gesture only once it is decided: no CLICK precedes a
 * LONG_PRESS or a DOUBLE_CLICK, and none follows a release (ring, event log of 2026-12-12 21:14, app 0.1.3).
 * Their taps are acted on at once. The temples (1, 3) have not been measured.
 */
const DECIDED_GESTURE_SOURCES: ReadonlySet<number> = new Set([2])

// ---------- diagnostics (mirrored on the phone screen, so one screenshot explains a device test) ----------

// Long enough that a whole test session (hold, release, taps, a final double tap) stays on one screenshot.
const DIAG_EVENTS = 24
const SOURCE_NAME: Record<number, string> = { 1: '右', 2: 'リング', 3: '左' }
let inputLog: string[] = []
let lastVoiceReport = ''
const diagListeners = new Set<(text: string) => void>()

function diagnosticsText(): string {
  const parts: string[] = []
  if (lastVoiceReport) parts.push(`直近の音声入力:\n${lastVoiceReport}`)
  if (inputLog.length) parts.push(`直近の操作: ${inputLog.join(' → ')}`)
  return parts.join('\n\n')
}

function emitDiagnostics(): void {
  const text = diagnosticsText()
  for (const fn of diagListeners) fn(text)
}

export function onDiagnostics(fn: (text: string) => void): () => void {
  diagListeners.add(fn)
  fn(diagnosticsText())
  return () => diagListeners.delete(fn)
}

/** Lifecycle and input events as the host delivers them, with the gap since the previous one. */
let lastLoggedAt = 0
export function logEvent(label: string): void {
  const now = Date.now()
  // Gaps between RECEIVED events, in ms. The physical press itself is not reported, so this is not "press to event".
  const ms = now - lastLoggedAt
  const gap = lastLoggedAt ? (ms < 10000 ? `+${ms}ms` : `+${(ms / 1000).toFixed(0)}s`) : ''
  lastLoggedAt = now
  inputLog = [...inputLog, gap ? `${label}(${gap})` : label].slice(-DIAG_EVENTS)
  emitDiagnostics()
}

function reportVoice(text: string): void {
  lastVoiceReport = text
  emitDiagnostics()
}

// ---------- screen ----------

export function onScreenChange(fn: (s: Screen) => void): () => void {
  listeners.add(fn)
  fn(screen)
  return () => listeners.delete(fn)
}

export function getScreen(): Screen {
  return screen
}

function setScreen(next: Screen): void {
  if (disposed) return
  screen = next
  for (const fn of listeners) fn(screen)
  render()
}

const pagesOf = (text: string) => paginate(wrapText(text))
const voiceMode = () => getSettings().inputMode === 'voice'

export async function initGlasses(evenBridge: EvenAppBridge): Promise<void> {
  bridge = evenBridge
  disposed = false
  screen = initialScreen()
  const payload = buildScreen(header(), bodyLines(), footer())
  await bridge.createStartUpPageContainer(
    new CreateStartUpPageContainer({ containerTotalNum: CONTAINER_TOTAL, textObject: payload }),
  )
  for (const fn of listeners) fn(screen)
  // Reopened with a request still pending: re-fetch instead of re-sending (spec 5.3).
  if (screen.kind === 'waiting') schedulePoll(0)
  // Pending without a request_id: the create call never returned. Retry idempotently with the same key.
  else if (screen.kind === 'idle' && getPending() && !getPending()!.requestId) void sendQuestion()
}

function initialScreen(): Screen {
  if (!isConfigured()) return { kind: 'unconfigured' }
  const pending = getPending()
  if (pending?.requestId) {
    return { kind: 'waiting', requestId: pending.requestId, startedAt: pending.startedAt, status: 'accepted', timedOut: false, progress: null }
  }
  return { kind: 'idle' }
}

const inVoiceFlow = () => screen.kind === 'recording' || screen.kind === 'transcribing' || screen.kind === 'confirm'

/** Called on FOREGROUND_ENTER. Never restarts or re-sends anything; it only brings the display up to date. */
export function refresh(): void {
  if (disposed) return
  if (!isConfigured()) {
    if (screen.kind !== 'unconfigured') {
      cancelPoll()
      abandonVoice()
      setScreen({ kind: 'unconfigured' })
    }
    return
  }
  const pending = getPending()
  if (screen.kind === 'unconfigured') {
    // Token was just saved. Resume a pending request if there is one.
    if (pending?.requestId) {
      setScreen({ kind: 'waiting', requestId: pending.requestId, startedAt: pending.startedAt, status: 'accepted', timedOut: false, progress: null })
      schedulePoll(0)
    } else setScreen({ kind: 'idle' })
  } else if (screen.kind === 'waiting') {
    // An interim update is not redrawn by the check when nothing changed, so bring the display back in step here.
    if (screen.progress) render()
    schedulePoll(0)
  } else if (screen.kind === 'recording') {
    // No redraw while audio is streaming. Timers may have been frozen in the background, so enforce the
    // limit by the clock instead of trusting the recorder's timer.
    if (Date.now() - screen.startedAt >= MAX_WALL_MS) requestVoiceStop()
  } else render()
}

/**
 * Call synchronously BEFORE the settings are written: the store updates its in-memory copy at once, so a voice
 * attempt still in flight would otherwise transcribe or send under the new URL and token.
 */
export function beforeSettingsChange(): void {
  if (disposed) return
  if (inVoiceFlow()) cancelVoice('設定を変更したため、音声入力をやめました')
}

/** The phone-side settings were saved. */
export function settingsChanged(): void {
  if (disposed) return
  beforeSettingsChange()
  refresh()
}

/** The glasses app left the foreground on the glasses: the user can no longer see what the mic is doing. */
export function leftForeground(): void {
  if (disposed) return
  if (inVoiceFlow()) cancelVoice('アプリが背面に移ったため、音声入力をやめました')
}

function header(): string {
  return micStuckOpen ? `${headerFor(screen)}  ⚠マイク未停止` : headerFor(screen)
}

function noteMicClose(result: 'host' | 'quiet' | 'streaming' | undefined): void {
  if (result === undefined) return
  const stuck = result === 'streaming'
  if (stuck === micStuckOpen) return
  micStuckOpen = stuck
  if (stuck) reportVoice('⚠ マイクを閉じられませんでした（音声が届き続けています）')
  if (!disposed && screen.kind !== 'recording') render()
}

function footer(): string {
  return footerFor(screen, voiceMode() ? 'voice' : 'fixed')
}

function bodyLines(): string[] {
  switch (screen.kind) {
    case 'unconfigured':
      return centeredMessage('スマホ側の画面で\n接続先と端末トークンを設定してください')
    case 'idle':
      return voiceMode() ? centeredMessage(voiceIdleLines(screen.notice).join('\n')) : idlePreview(getSettings().fixedText)
    case 'recording':
      return centeredMessage(RECORDING_MESSAGE)
    case 'transcribing':
      return centeredMessage(TRANSCRIBING_MESSAGE)
    case 'confirm':
      return confirmLines(screen.text, screen.choice)
    case 'sending':
      return centeredMessage('送信しています…')
    case 'waiting':
      if (screen.progress) return screen.progress.pages[screen.progress.page] ?? ['']
      return centeredMessage(waitingMessage(screen.status, Date.now() - screen.startedAt, screen.timedOut))
    case 'answer':
      return screen.pages[screen.page] ?? ['']
    case 'error':
      return centeredMessage(screen.message)
  }
}

// Rebuilds are serialized (navigateven idiom): overlapping BLE writes could apply out of order.
let renderInFlight = false
let renderDirty = false
let lastRenderOk = true
let renderWaiters: Array<(ok: boolean) => void> = []

function render(): void {
  if (renderInFlight) {
    renderDirty = true
    return
  }
  void renderLoop()
}

/** Resolves once the pending draw has finished, with whether the display accepted the current screen. */
function rendered(): Promise<boolean> {
  if (!renderInFlight) return Promise.resolve(lastRenderOk)
  return new Promise(resolve => renderWaiters.push(resolve))
}

async function renderLoop(): Promise<void> {
  if (!bridge) return
  renderInFlight = true
  try {
    do {
      renderDirty = false
      const payload = buildScreen(header(), bodyLines(), footer())
      try {
        const ok = await bridge.rebuildPageContainer(
          new RebuildPageContainer({ containerTotalNum: CONTAINER_TOTAL, textObject: payload }),
        )
        lastRenderOk = ok !== false
        if (ok === false) console.error('rebuildPageContainer returned false')
      } catch (err) {
        lastRenderOk = false
        console.error('rebuildPageContainer failed', err)
      }
    } while (renderDirty && !disposed)
  } finally {
    renderInFlight = false
    const waiters = renderWaiters
    renderWaiters = []
    for (const resolve of waiters) resolve(lastRenderOk)
  }
}

// ---------- voice flow ----------

const CLOSE_WARNING = '⚠ マイクを閉じられませんでした\nアプリを開き直してください'

/**
 * Idle (or "record again" on the confirm screen) -> recording.
 * `hold`: started by a long press, so releasing it stops the recording (a tap still stops it too).
 */
async function startVoice(hold: { source: number | null } | null = null): Promise<void> {
  // busy: a send has been decided on the confirm screen and is being stored; do not start over under it.
  if (disposed || busy || voice || !isConfigured()) return
  if (screen.kind !== 'idle' && screen.kind !== 'confirm') return
  clearConfirmTap()
  const gen = ++generation
  const attempt: VoiceAttempt = {
    gen, phase: 'starting', pendingStop: false, abort: null,
    hold: hold !== null, holdSource: hold?.source ?? null, requestedAt: Date.now(), openAskedAt: null,
  }
  voice = attempt
  setScreen({ kind: 'recording', startedAt: Date.now() })
  // Draw "recording" before the mic opens, so the display is not rewritten while audio is streaming.
  // If the display did not take it, the wearer would not know the mic is on: do not open it.
  const shown = await rendered()
  if (stale(gen) || voice !== attempt) return
  if (!shown) {
    voice = null
    reportVoice('開始せず: 録音中の画面を表示できませんでした')
    setScreen({ kind: 'idle', notice: '画面を更新できなかったため\n録音を始めませんでした' })
    return
  }
  try {
    attempt.openAskedAt = Date.now()
    await startRecording(reason => onVoiceLimit(attempt, reason), VOICE_OWNER)
    // The recorder closes a leftover mic before it opens, so a successful start clears the warning.
    micStuckOpen = false
  } catch (e) {
    if (stale(gen) || voice !== attempt) return
    voice = null
    reportVoice(`開始失敗: ${(e as Error).message}`)
    const busyElsewhere = (e as Error).message === 'already recording'
    setScreen({ kind: 'idle', notice: busyElsewhere ? 'スマホ側でマイクを使用中です' : 'マイクを開始できませんでした' })
    return
  }
  // Cancelled while opening: cancelVoice() has already asked the recorder to stop this owner's recording.
  if (stale(gen) || voice !== attempt) return
  attempt.phase = 'recording'
  if (attempt.pendingStop) void finishVoice(attempt)
}

function onVoiceLimit(attempt: VoiceAttempt, _reason: LimitReason): void {
  if (voice !== attempt || stale(attempt.gen)) return
  requestVoiceStop()
}

/**
 * A long press reported while a recording is starting or running: from now on, releasing stops it.
 * This also covers a host that reports CLICK first (the click started a tap recording) and LONG_PRESS after.
 * Idempotent: a host may repeat LONG_PRESS while the finger is down. A recording already asked to stop is left alone.
 */
function adoptHold(source: number | null): void {
  const attempt = voice
  if (!attempt || attempt.pendingStop || (attempt.phase !== 'starting' && attempt.phase !== 'recording')) return
  if (attempt.hold) return
  attempt.hold = true
  attempt.holdSource = source
}

/** The finger was lifted. Only ends a recording that a long press started or adopted, from the same surface. */
function releaseHold(source: number | null): void {
  const attempt = voice
  if (!attempt || !attempt.hold) return
  if (attempt.holdSource !== null && source !== null && attempt.holdSource !== source) return
  requestVoiceStop()
}

/** Tap, release, 30 s cap or deadline. While the mic is still opening the stop is remembered, never dropped. */
function requestVoiceStop(): void {
  const attempt = voice
  if (!attempt) return
  if (attempt.phase === 'starting') attempt.pendingStop = true
  else if (attempt.phase === 'recording') void finishVoice(attempt)
}

/** recording -> transcribing -> confirm (or back to idle with a reason). Runs at most once per attempt. */
async function finishVoice(attempt: VoiceAttempt): Promise<void> {
  if (voice !== attempt || attempt.phase !== 'recording') return
  attempt.phase = 'finishing'
  const gen = attempt.gen
  setScreen({ kind: 'transcribing' })
  const stoppedAt = Date.now()
  const backToIdle = (notice: string) => {
    voice = null
    setScreen({ kind: 'idle', notice })
  }

  const rec = await stopRecording(VOICE_OWNER)
  // Before the staleness check: whether the mic closed is a fact about the device, and it must reach the
  // glasses even when this attempt was cancelled while the close was still in flight.
  noteMicClose(rec?.micClose)
  if (stale(gen) || voice !== attempt) return
  if (!rec) {
    reportVoice('録音がありません')
    backToIdle('録音できませんでした')
    return
  }
  const closeNote =
    rec.micClose === 'host' ? 'マイク停止: ホストが成功を返しました'
    : rec.micClose === 'quiet' ? 'マイク停止: 未確認（音声は届いていません）'
    : '⚠ マイクを閉じられませんでした（音声が届き続けています）'
  const header = `${formatStats(rec.stats)}\n${rec.limit ? `自動停止: ${rec.limit}\n` : ''}${closeNote}`
  const warn = rec.micClose === 'streaming' ? `\n${CLOSE_WARNING}` : ''
  const how = attempt.hold ? `長押し${attempt.holdSource ? `[${SOURCE_NAME[attempt.holdSource] ?? attempt.holdSource}]` : ''}` : 'タップ'
  const lead =
    attempt.openAskedAt !== null && rec.stats.firstFrameDelayMs !== null
      ? `\n開始: ${how} / 操作の受信から最初の音声まで ${attempt.openAskedAt - attempt.requestedAt + rec.stats.firstFrameDelayMs} ms（うち画面表示 ${attempt.openAskedAt - attempt.requestedAt} ms）`
      : `\n開始: ${how}`
  if (rec.pcm.length === 0) {
    reportVoice(header + lead)
    backToIdle(`音声が届きませんでした${warn}`)
    return
  }
  // Judged by the audio that arrived, not by the clock: frames can already flow while the mic is opening.
  if (rec.pcm.length < MIN_QUESTION_BYTES) {
    reportVoice(`${header}${lead}\n短すぎるため送らず`)
    backToIdle(`短すぎました\n${attempt.hold ? '押している間に話してください' : 'もう一度話してください'}${warn}`)
    return
  }

  attempt.abort = new AbortController()
  let text: string
  try {
    const t = await transcribe(rec.pcm, { vad: true, signal: attempt.abort.signal })
    if (stale(gen) || voice !== attempt) return
    text = t.text.trim()
    reportVoice(`${header}${lead}\n文字起こし: ${text === '' ? '（空）' : `${text.length} 文字`} / 停止から ${((Date.now() - stoppedAt) / 1000).toFixed(1)} 秒（うちモデル ${(t.elapsed_ms / 1000).toFixed(1)} 秒）`)
  } catch (e) {
    if (stale(gen) || voice !== attempt) return
    reportVoice(`${header}${lead}\n文字起こし失敗: ${(e as Error).message}`)
    // Not the retryable error screen: its tap means "re-send a request", and there is no request yet.
    const reason =
      e instanceof RelayError && e.code === 'unauthorized' ? '認証に失敗しました\nスマホ側で端末トークンを確認してください'
      : e instanceof RelayError && e.code === 'network' ? '通信できませんでした'
      : '文字起こしに失敗しました'
    backToIdle(`${reason}${warn}`)
    return
  }
  if (text === '') {
    backToIdle(`聞き取れませんでした${warn}`)
    return
  }
  voice = null
  setScreen({ kind: 'confirm', text: text.slice(0, MAX_QUESTION_LENGTH), choice: 'send' })
}

function clearConfirmTap(): void {
  if (confirmTap !== null) clearTimeout(confirmTap)
  confirmTap = null
}

function decideConfirm(): void {
  if (screen.kind !== 'confirm' || busy) return
  if (screen.choice === 'send') void sendQuestion(screen.text)
  else void startVoice()
}

/**
 * Confirm screen tap. From a surface known to report decided gestures it acts at once; otherwise it waits, so a
 * double tap or long press that the host might report as CLICK first can still discard or re-record.
 */
function scheduleConfirmDecision(source: number | null): void {
  if (confirmTap !== null) return
  if (source !== null && DECIDED_GESTURE_SOURCES.has(source)) {
    decideConfirm()
    return
  }
  const gen = generation
  confirmTap = setTimeout(() => {
    confirmTap = null
    if (!stale(gen)) decideConfirm()
  }, CONFIRM_TAP_DELAY_MS)
}

/** Drops the voice attempt without touching the screen. The mic close keeps running in the recorder. */
function abandonVoice(): void {
  const attempt = voice
  voice = null
  if (!attempt) return
  generation++
  attempt.abort?.abort()
  // Owner-scoped: this can only stop a recording this flow started, never the phone-screen test's.
  // The result is not dropped: a mic that would not close is shown on the glasses even after a cancel.
  void stopRecording(VOICE_OWNER).then(rec => noteMicClose(rec?.micClose), () => {})
}

/** Ends recording / transcribing / confirm without sending anything. The recognized text is forgotten. */
function cancelVoice(notice: string): void {
  if (!voice && !inVoiceFlow()) return
  clearConfirmTap()
  if (voice) abandonVoice()
  else generation++
  setScreen({ kind: 'idle', notice })
}

/** Dev only (simulator): jump to the confirm screen to check its layout without speaking. */
export function devShowConfirm(text: string): void {
  if (!import.meta.env.DEV || disposed || voice || screen.kind !== 'idle') return
  generation++
  setScreen({ kind: 'confirm', text: text.slice(0, MAX_QUESTION_LENGTH), choice: 'send' })
}

// ---------- request flow ----------

/**
 * Sends a question. `text` is the confirmed transcript (voice mode) or the text to re-send after an error.
 * Without `text` it resumes an earlier create that never answered, or sends the fixed text in fixed mode.
 */
export async function sendQuestion(text?: string): Promise<void> {
  if (busy || disposed || !isConfigured()) return
  if (screen.kind !== 'idle' && screen.kind !== 'confirm') return
  // A pending entry without request_id means an earlier create never answered. Reuse ITS key and text so the
  // relay's idempotency returns the same request, but only when that is the question being sent now: a new
  // transcript must never go out under an old key, or be replaced by the old text.
  const prior = getPending()
  const resumable = prior && !prior.requestId && prior.text ? prior : null
  const { conversationId, fixedText } = getSettings()
  const wanted = text ?? (resumable ? resumable.text : voiceMode() ? null : fixedText)
  if (!wanted) return
  busy = true
  const gen = ++generation
  try {
    const pending: PendingRequest =
      resumable && resumable.text === wanted
        ? resumable
        : { clientRequestId: crypto.randomUUID(), requestId: null, conversationId, text: wanted, startedAt: Date.now() }
    await setPending(pending)
    if (stale(gen)) return
    setScreen({ kind: 'sending' })
    let req: RelayRequest
    try {
      req = await createRequest({ conversationId: pending.conversationId, clientRequestId: pending.clientRequestId, text: pending.text })
    } catch (e) {
      if (stale(gen)) return
      await handleRelayError(e, null, gen, pending.text)
      return
    }
    if (stale(gen)) return
    await setPending({ ...pending, requestId: req.request_id })
    if (stale(gen)) return
    await applyRequest(req, pending.startedAt, gen)
  } finally {
    busy = false
  }
}

function stale(gen: number): boolean {
  return disposed || gen !== generation
}

async function applyRequest(req: RelayRequest, startedAt: number, gen: number): Promise<void> {
  if (stale(gen)) return
  if (screen.kind !== 'waiting' && screen.kind !== 'sending') return
  const done = screenForRequest(req, pagesOf)
  if (done) {
    // Answer: keep the pending entry so reopening restores it (cleared when the user moves on).
    // Definite failure: nothing left to resume, so forget it and let "戻る" go to idle.
    if (done.kind === 'error') await setPending(null)
    if (stale(gen)) return
    setScreen(done)
    return
  }
  const now = Date.now()
  const prev = screen.kind === 'waiting' ? screen : null
  let progress = prev?.progress ?? null
  let isNew = false
  if (req.progress && req.progress.seq > (progress?.seq ?? 0)) {
    // A newer interim update. If this device had already shown it before the app was reopened, keep counting
    // from then; otherwise the clock starts now.
    const pending = getPending()
    const known = pending?.requestId === req.request_id && pending.progressSeq === req.progress.seq && pending.progressSeenAt !== undefined
    const seenAt = known ? pending!.progressSeenAt! : now
    progress = { seq: req.progress.seq, message: req.progress.message, pages: progressPages(req.progress.message, req.progress.partial_answer), page: 0, seenAt }
    isNew = true
    if (!known && pending?.requestId === req.request_id) void setPending({ ...pending, progressSeq: progress.seq, progressSeenAt: seenAt })
  }
  // Once the limit has passed it stays passed until a NEWER update arrives: re-reading the same state, or the
  // device clock being set back, must not quietly restart automatic checking.
  const timedOut = isNew ? waitLimitPassed(startedAt, progress, now) : (prev?.timedOut ?? false) || waitLimitPassed(startedAt, progress, now)
  // While an interim update is on screen, redraw only when something changed: the wearer may be reading or
  // paging it. (If the last draw failed, the display is behind and must be redrawn anyway.) The plain waiting
  // screen is redrawn on every check so that its seconds counter moves.
  const unchanged = lastRenderOk && prev !== null && prev.progress !== null && !isNew && prev.status === req.status && prev.timedOut === timedOut
  if (!unchanged) setScreen({ kind: 'waiting', requestId: req.request_id, startedAt, status: req.status, timedOut, progress })
  if (!timedOut) schedulePoll(pollInterval(now - startedAt))
}

function schedulePoll(delayMs: number): void {
  if (disposed) return
  if (pollTimer) clearTimeout(pollTimer)
  const gen = generation
  pollTimer = setTimeout(() => void poll(gen), delayMs)
}

function cancelPoll(): void {
  if (pollTimer) clearTimeout(pollTimer)
  pollTimer = null
}

async function poll(gen: number): Promise<void> {
  if (stale(gen) || screen.kind !== 'waiting' || pollInFlight) return
  const { requestId, startedAt } = screen
  pollInFlight = true
  try {
    const req = await getRequest(requestId)
    await applyRequest(req, startedAt, gen)
  } catch (e) {
    if (stale(gen) || screen.kind !== 'waiting') return
    if (e instanceof RelayError && e.code === 'network') {
      // Transient: keep waiting, but the wait limit still applies (spec 5.3).
      const now = Date.now()
      const timedOut = screen.timedOut || waitLimitPassed(startedAt, screen.progress, now)
      if (timedOut !== screen.timedOut || !screen.progress || !lastRenderOk) setScreen({ ...screen, timedOut })
      if (!timedOut) schedulePoll(pollInterval(now - startedAt))
      return
    }
    await handleRelayError(e, requestId, gen)
  } finally {
    pollInFlight = false
  }
}

/**
 * Errors keep the pending entry (except not_found): the relay may still finish it, and 409 would block otherwise.
 * `text` is the question that was being sent, kept on the error screen so a retry re-sends exactly that.
 */
async function handleRelayError(e: unknown, requestId: string | null, gen: number, text?: string): Promise<void> {
  cancelPoll()
  if (stale(gen)) return
  if (e instanceof RelayError) {
    switch (e.code) {
      case 'unauthorized':
        setScreen({ kind: 'error', message: '認証に失敗しました\nスマホ側で端末トークンを確認してください', requestId, retryable: true, text })
        return
      case 'in_flight':
        // The relay still has an unfinished request we do not know about (e.g. storage was lost). Nothing to resume.
        await setPending(null)
        if (stale(gen)) return
        setScreen({ kind: 'error', message: '前の依頼がまだ処理中です\nしばらく待ってから再試行してください', requestId, retryable: true, text })
        return
      case 'not_found':
        await setPending(null)
        if (stale(gen)) return
        setScreen({ kind: 'error', message: '依頼が見つかりません', requestId: null, retryable: false })
        return
      case 'network':
        setScreen({ kind: 'error', message: '通信できませんでした\nスマホの接続を確認してください', requestId, retryable: true, text })
        return
      case 'server':
        setScreen({ kind: 'error', message: `中継サーバーのエラー (${e.status ?? '?'})`, requestId, retryable: true, text })
        return
    }
  }
  console.error(e)
  setScreen({ kind: 'error', message: '予期しないエラーが発生しました', requestId, retryable: true, text })
}

async function abandonCurrent(): Promise<void> {
  if (busy || disposed || screen.kind !== 'waiting') return
  busy = true
  const { requestId } = screen
  const gen = ++generation
  cancelPoll()
  try {
    try {
      await abandonRequest(requestId)
    } catch (e) {
      // Could not tell the relay. Keep the pending entry so the request can still be resumed/re-fetched.
      console.error('abandon failed', e)
      if (stale(gen)) return
      setScreen({ kind: 'error', message: '中断を送れませんでした\n通信を確認して再試行してください', requestId, retryable: true })
      return
    }
    if (stale(gen)) return
    await setPending(null)
    setScreen({ kind: 'idle' })
  } finally {
    busy = false
  }
}

/** Resume polling a known request (from error screens and reopen). */
function resume(requestId: string): void {
  const startedAt = getPending()?.startedAt ?? Date.now()
  generation++
  setScreen({ kind: 'waiting', requestId, startedAt, status: 'accepted', timedOut: false, progress: null })
  schedulePoll(0)
}

// ---------- input ----------

function toInput(eventType: OsEventTypeList): Input | null {
  switch (eventType) {
    case OsEventTypeList.CLICK_EVENT: return 'click'
    case OsEventTypeList.DOUBLE_CLICK_EVENT: return 'double'
    case OsEventTypeList.SCROLL_TOP_EVENT: return 'up'
    case OsEventTypeList.SCROLL_BOTTOM_EVENT: return 'down'
    case OsEventTypeList.LONG_PRESS_EVENT: return 'hold'
    case OsEventTypeList.LONG_PRESS_RELEASE_EVENT: return 'release'
    default: return null
  }
}

export function handleInput(eventType: OsEventTypeList, source: number | null = null): void {
  if (disposed) return
  const input = toInput(eventType)
  if (!input) return
  logEvent(`${input}${source !== null ? `[${SOURCE_NAME[source] ?? source}]` : ''}@${screen.kind}`)
  switch (screen.kind) {
    case 'unconfigured':
      if (input === 'double') void bridge?.shutDownPageContainer(1)
      break
    case 'idle':
      if (input === 'click' || input === 'hold') {
        // Voice mode: an earlier create that never answered is finished first, exactly as on reopen.
        const resumable = getPending() && !getPending()!.requestId
        if (voiceMode() && !resumable) void startVoice(input === 'hold' ? { source } : null)
        else if (input === 'click') void sendQuestion()
      } else if (input === 'double') void bridge?.shutDownPageContainer(1)
      break
    case 'recording':
      if (input === 'click') requestVoiceStop()
      else if (input === 'double') cancelVoice('録音をやめました')
      else if (input === 'hold') adoptHold(source)
      else if (input === 'release') releaseHold(source)
      break
    case 'transcribing':
      if (input === 'double') cancelVoice('音声入力をやめました')
      break
    case 'confirm':
      if (busy) break
      // Every input is named: nothing reaches "send" by falling through.
      if (input === 'double') cancelVoice('送信をやめました')
      // A long press always means "record again", whatever is selected; it also withdraws a tap being decided
      // (a host may report CLICK first and LONG_PRESS after).
      else if (input === 'hold') void startVoice({ source })
      else if (input === 'release') break
      else if (confirmTap !== null) break // a tap is being decided; ignore everything but the above
      else if (input === 'up' || input === 'down') setScreen({ ...screen, choice: toggleChoice(screen.choice) })
      else if (input === 'click') scheduleConfirmDecision(source)
      break
    case 'sending':
      break
    case 'waiting':
      if (input === 'double') void abandonCurrent()
      else if (input === 'click' && screen.timedOut) schedulePoll(0) // 状況を再確認
      else if ((input === 'up' || input === 'down') && screen.progress) {
        const next = turnProgressPage(screen, input)
        if (next !== screen) setScreen(next)
      }
      break
    case 'answer':
      if (busy) break
      if (input === 'click') {
        // New question: this is the point where the answered request is forgotten.
        generation++
        void setPending(null)
        setScreen({ kind: 'idle' })
      } else if (input === 'hold' && voiceMode()) {
        // Push-to-talk straight from an answer: the same as "new question", then record. (If the host reports
        // CLICK first, that click has already gone to idle and this hold arrives there: same result.)
        generation++
        void setPending(null)
        setScreen({ kind: 'idle' })
        void startVoice({ source })
      } else if (input === 'double') void bridge?.shutDownPageContainer(1)
      else if (input === 'up' || input === 'down') setScreen(turnPage(screen, input))
      break
    case 'error':
      if (busy) break
      if (input === 'double') {
        // Back: resume a known request rather than dropping it.
        if (screen.requestId && getPending()?.requestId === screen.requestId) resume(screen.requestId)
        else {
          generation++
          // Voice mode: "back" gives the question up, so the next tap records a new one instead of
          // re-sending this one. (Fixed mode keeps it: the next tap sends the same text under the same key.)
          if (voiceMode() && getPending() && !getPending()!.requestId) void setPending(null)
          setScreen(isConfigured() ? { kind: 'idle' } : { kind: 'unconfigured' })
        }
      } else if (input === 'click' && screen.retryable) {
        if (screen.requestId) resume(screen.requestId)
        else {
          // Re-send exactly the question that failed (never the fixed text by accident).
          const text = screen.text
          generation++
          setScreen({ kind: 'idle' })
          void sendQuestion(text)
        }
      }
      break
  }
}

export function dispose(): void {
  clearConfirmTap()
  abandonVoice()
  disposed = true
  generation++
  cancelPoll()
}
