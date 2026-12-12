import { AudioInputSource, type EvenAppBridge } from '@evenrealities/even_hub_sdk'
import { computeStats, concat, toBytes, MAX_RECORDING_BYTES, type CaptureStats } from './stats.ts'

/**
 * Glasses microphone capture (Phase 3 spike).
 *
 * The glasses mic needs the startup page to exist first, so initRecorder() is called after initGlasses().
 * Audio arrives through the shared onEvenHubEvent stream; main.ts forwards audio events to onAudioFrame().
 *
 * Two things are tracked separately on purpose:
 * - `session`: whether we are collecting audio. Frames that arrive with no session (late frames after stop,
 *   a cancelled start) are dropped.
 * - `micMaybeOpen`: whether the host mic may be open. It only goes back to false after a close the host
 *   confirmed, so a failed close can be retried by the next stop, start or dispose.
 * All audioControl calls go through one queue, so a close can never overtake the open it is meant to undo.
 */

/** Hard stop even when no frame arrives, so a stalled stream cannot keep the mic open. */
export const MAX_WALL_MS = 31000
const CLOSE_ATTEMPTS = 3
/** After an unconfirmed close, wait this long, then require this much silence. */
const CLOSE_SETTLE_MS = 500
const QUIET_MS = 300

export type CloseConfirmation = 'host' | 'silence'

export type LimitReason = 'cap' | 'deadline'

export interface Recording {
  pcm: Uint8Array
  stats: CaptureStats
  /** what ended the recording automatically, if anything */
  limit: LimitReason | null
  /** how the mic close was confirmed; null when audio kept arriving after every close attempt */
  micClosedBy: CloseConfirmation | null
}

interface Session {
  chunks: Uint8Array[]
  chunkSizes: number[]
  arrivals: number[]
  bytes: number
  startedAt: number
  limit: LimitReason | null
  onLimit: (reason: LimitReason) => void
  deadline: ReturnType<typeof setTimeout>
}

let bridge: EvenAppBridge | null = null
let session: Session | null = null
let starting = false
let micMaybeOpen = false
let disposed = false
let queue: Promise<unknown> = Promise.resolve()
/** Arrival time of the latest audio frame, whether or not a session wanted it. */
let lastFrameAt = 0

export function initRecorder(b: EvenAppBridge): void {
  bridge = b
}

export function isRecording(): boolean {
  return session !== null
}

/** true when a close was not confirmed and the mic may still be open */
export function micLeftOpen(): boolean {
  return micMaybeOpen && session === null && !starting
}

export function recordedSeconds(): { seconds: number; events: number } {
  if (!session) return { seconds: 0, events: 0 }
  return { seconds: session.bytes / 32000, events: session.chunkSizes.length }
}

function serial<T>(op: () => Promise<T>): Promise<T> {
  const run = queue.then(op, op)
  queue = run.catch(() => {})
  return run
}

/**
 * Asks the host to close the mic and returns how the close was confirmed, or null when it was not.
 *
 * The return value alone cannot be trusted: the simulator answers false to every close even though the stream
 * stops (seen 2026-12-12), and the real host is unverified. So a close also counts as confirmed when no audio
 * frame has arrived for QUIET_MS after the request. Only "host said no AND audio keeps flowing" is a failure.
 */
async function closeMic(): Promise<CloseConfirmation | null> {
  for (let attempt = 1; attempt <= CLOSE_ATTEMPTS; attempt++) {
    let result = false
    try {
      result = await serial(() => bridge!.audioControl(false, AudioInputSource.Glasses))
      if (import.meta.env.DEV) console.log(`[mic-spike] audioControl(false) -> ${JSON.stringify(result)}`)
    } catch {
      // unknown outcome: fall through to the silence check
    }
    if (result) {
      micMaybeOpen = false
      return 'host'
    }
    await new Promise(resolve => setTimeout(resolve, CLOSE_SETTLE_MS))
    if (Date.now() - lastFrameAt >= QUIET_MS) {
      micMaybeOpen = false
      return 'silence'
    }
  }
  return null
}

function signalLimit(s: Session, reason: LimitReason): void {
  if (session !== s || s.limit) return
  s.limit = reason
  s.onLimit(reason)
}

/**
 * Opens the glasses mic. Throws when the host refuses (permission denied, glasses not connected, ...),
 * or when the recording was stopped or the app disposed while the mic was still opening.
 * `onLimit` fires at most once, possibly before this promise resolves.
 */
export async function startRecording(onLimit: (reason: LimitReason) => void): Promise<void> {
  if (!bridge) throw new Error('bridge not ready')
  if (disposed) throw new Error('disposed')
  if (session || starting) throw new Error('already recording')
  starting = true
  // Accept frames from the moment we ask: the host may start streaming before the call resolves.
  const s: Session = {
    chunks: [], chunkSizes: [], arrivals: [], bytes: 0, startedAt: performance.now(), limit: null, onLimit,
    deadline: setTimeout(() => signalLimit(s, 'deadline'), MAX_WALL_MS),
  }
  session = s
  try {
    if (micMaybeOpen && !(await closeMic())) throw new Error('前回のマイクを閉じられませんでした')
    if (session !== s) throw new Error('cancelled')
    micMaybeOpen = true
    let ok: boolean
    try {
      ok = await serial(() => bridge!.audioControl(true, AudioInputSource.Glasses))
    } catch (e) {
      // Unknown outcome: the mic may be open. Try to close it before reporting.
      await closeMic()
      throw e
    }
    if (!ok) {
      micMaybeOpen = false
      throw new Error('マイクを開始できませんでした（audioControl が false を返しました）')
    }
    if (session !== s) {
      // Stopped or disposed while opening: the open succeeded after all, so undo it.
      await closeMic()
      throw new Error('cancelled')
    }
  } catch (e) {
    if (session === s) session = null
    clearTimeout(s.deadline)
    throw e
  } finally {
    starting = false
  }
}

export function onAudioFrame(audio: { audioPcm?: unknown }): void {
  lastFrameAt = Date.now()
  const s = session
  if (!s || s.limit) return
  const bytes = toBytes(audio.audioPcm)
  if (!bytes || bytes.length === 0) return
  s.chunks.push(bytes)
  s.chunkSizes.push(bytes.length)
  s.arrivals.push(performance.now())
  s.bytes += bytes.length
  if (s.bytes >= MAX_RECORDING_BYTES) signalLimit(s, 'cap')
}

/** Closes the mic and returns what was captured. Safe to call when not recording (returns null). */
export async function stopRecording(): Promise<Recording | null> {
  const s = session
  if (!s) return null
  session = null
  clearTimeout(s.deadline)
  const stoppedAt = performance.now()
  const micClosedBy = await closeMic()
  const pcm = concat(s.chunks)
  return {
    pcm,
    stats: computeStats({ chunkSizes: s.chunkSizes, arrivals: s.arrivals, startedAt: s.startedAt, stoppedAt, pcm }),
    limit: s.limit,
    micClosedBy,
  }
}

/** App is closing: stop collecting and make sure the mic is not left open. No start is accepted afterwards. */
export function disposeRecorder(): void {
  disposed = true
  if (session) clearTimeout(session.deadline)
  session = null
  if (micMaybeOpen) void closeMic()
}
