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
 * - `micMaybeOpen`: whether the host mic may be open. It only goes back to false after the HOST confirmed a
 *   close. Silence is not proof (a stalled stream or a BLE delay is silent too), so an unconfirmed close is
 *   retried by the next start, by dispose, and whenever audio shows up while nothing is recording.
 * Whole operations (open, and close including its settle and retries) run one at a time, so an old close can
 * never act on a mic that a newer start has opened.
 */

/** Hard stop even when no frame arrives, so a stalled stream cannot keep the mic open. */
export const MAX_WALL_MS = 31000
const CLOSE_ATTEMPTS = 3
/** After a close the host did not confirm, wait this long, then look for this much silence. */
const CLOSE_SETTLE_MS = 500
const QUIET_MS = 300
/** Audio that shows up while nothing is recording triggers a close, at most this often. */
const STRAY_CLOSE_INTERVAL_MS = 2000
/** Frames still in flight right after a close are not "stray". */
const STRAY_GRACE_MS = 1000

/**
 * How a close ended:
 * - 'host': the host confirmed it. The only result that counts as closed.
 * - 'quiet': the host did not confirm, but no audio is arriving. Unconfirmed (the simulator answers false to
 *   every close although the stream stops; seen 2026-12-12). The mic stays "maybe open".
 * - 'streaming': the host did not confirm and audio kept arriving after every attempt. The mic is open.
 */
export type CloseResult = 'host' | 'quiet' | 'streaming'
export type LimitReason = 'cap' | 'deadline'

export interface Recording {
  pcm: Uint8Array
  stats: CaptureStats
  /** what ended the recording automatically, if anything */
  limit: LimitReason | null
  micClose: CloseResult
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
  /** false until this session asks the host to open: audio before that belongs to an earlier recording */
  accepting: boolean
  /** who started it; a stop from anyone else is ignored */
  owner: string
}

let bridge: EvenAppBridge | null = null
let session: Session | null = null
let starting = false
let micMaybeOpen = false
let disposed = false
let queue: Promise<unknown> = Promise.resolve()
/** Arrival time of the latest audio frame, whether or not a session wanted it. */
let lastFrameAt = 0
let lastCloseEndedAt = 0
let lastStrayCloseAt = 0
let closesPending = 0

export function initRecorder(b: EvenAppBridge): void {
  bridge = b
}

export function isRecording(): boolean {
  return session !== null
}

/** true while no close has been confirmed by the host since the mic was last opened */
export function micMaybeLeftOpen(): boolean {
  return micMaybeOpen && session === null && !starting
}

export function recordedSeconds(owner = 'default'): { seconds: number; events: number } {
  if (!session || session.owner !== owner) return { seconds: 0, events: 0 }
  return { seconds: session.bytes / 32000, events: session.chunkSizes.length }
}

/** Runs whole operations one at a time, in request order. */
function serial<T>(op: () => Promise<T>): Promise<T> {
  const run = queue.then(op, op)
  queue = run.catch(() => {})
  return run
}

/** One complete close: ask, and when the host does not confirm, settle and retry while audio keeps arriving. */
async function closeNow(): Promise<CloseResult> {
  let outcome: CloseResult = 'streaming'
  for (let attempt = 1; attempt <= CLOSE_ATTEMPTS; attempt++) {
    let confirmed = false
    try {
      confirmed = await bridge!.audioControl(false, AudioInputSource.Glasses)
      if (import.meta.env.DEV) console.log(`[mic-spike] audioControl(false) -> ${JSON.stringify(confirmed)}`)
    } catch {
      // unknown outcome: fall through to the settle
    }
    if (confirmed) {
      micMaybeOpen = false
      outcome = 'host'
      break
    }
    await new Promise(resolve => setTimeout(resolve, CLOSE_SETTLE_MS))
    if (Date.now() - lastFrameAt >= QUIET_MS) {
      // Not proof of a closed mic, so micMaybeOpen stays true; there is just nothing more to gain by asking again now.
      outcome = 'quiet'
      break
    }
  }
  lastCloseEndedAt = Date.now()
  return outcome
}

function closeMic(): Promise<CloseResult> {
  closesPending++
  return serial(closeNow).finally(() => {
    closesPending--
  })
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
 * The mic is shared by the glasses flow and the phone-screen test: `owner` names the caller, and only the
 * same owner can stop the recording.
 */
export async function startRecording(onLimit: (reason: LimitReason) => void, owner = 'default'): Promise<void> {
  if (!bridge) throw new Error('bridge not ready')
  if (disposed) throw new Error('disposed')
  if (session || starting) throw new Error('already recording')
  starting = true
  const s: Session = {
    chunks: [], chunkSizes: [], arrivals: [], bytes: 0, startedAt: performance.now(), limit: null, onLimit,
    deadline: setTimeout(() => signalLimit(s, 'deadline'), MAX_WALL_MS),
    accepting: false,
    owner,
  }
  session = s
  try {
    // Queued behind any close still in progress, so that close finishes before this open begins.
    await serial(async () => {
      if (session !== s) throw new Error('cancelled')
      if (micMaybeOpen && (await closeNow()) === 'streaming') throw new Error('前回のマイクを閉じられませんでした')
      if (session !== s) throw new Error('cancelled')
      micMaybeOpen = true
      // Accept frames from the moment we ask: the host may start streaming before the call resolves.
      s.accepting = true
      s.startedAt = performance.now()
      let ok: boolean
      try {
        ok = await bridge!.audioControl(true, AudioInputSource.Glasses)
      } catch (e) {
        // Unknown outcome: the mic may be open. Try to close it before reporting.
        await closeNow()
        throw e
      }
      if (!ok) {
        micMaybeOpen = false
        throw new Error('マイクを開始できませんでした（audioControl が false を返しました）')
      }
      // Stopped or disposed while opening: the open succeeded after all, so undo it before anything else runs.
      if (session !== s) {
        await closeNow()
        throw new Error('cancelled')
      }
    })
  } catch (e) {
    if (session === s) session = null
    clearTimeout(s.deadline)
    throw e
  } finally {
    starting = false
  }
}

export function onAudioFrame(audio: { audioPcm?: unknown }): void {
  const now = Date.now()
  lastFrameAt = now
  const s = session
  if (!s) {
    // Audio while nothing is recording means the mic is open after all (a close that was only "quiet", or a
    // stream that resumed). Ask again, but not for the frames still in flight right after a close.
    if (!starting && !disposed && closesPending === 0 && now - lastCloseEndedAt > STRAY_GRACE_MS && now - lastStrayCloseAt > STRAY_CLOSE_INTERVAL_MS) {
      lastStrayCloseAt = now
      micMaybeOpen = true
      void closeMic()
    }
    return
  }
  if (!s.accepting || s.limit) return
  const bytes = toBytes(audio.audioPcm)
  if (!bytes || bytes.length === 0) return
  s.chunks.push(bytes)
  s.chunkSizes.push(bytes.length)
  s.arrivals.push(performance.now())
  s.bytes += bytes.length
  if (s.bytes >= MAX_RECORDING_BYTES) signalLimit(s, 'cap')
}

/**
 * Closes the mic and returns what was captured. When nothing is being recorded it returns null, after
 * retrying a close the host has not confirmed yet. A recording started by another owner is left alone.
 */
export async function stopRecording(owner = 'default'): Promise<Recording | null> {
  const s = session
  if (s && s.owner !== owner) return null
  if (!s) {
    if (micMaybeOpen && !starting) await closeMic()
    return null
  }
  session = null
  clearTimeout(s.deadline)
  const stoppedAt = performance.now()
  const micClose = await closeMic()
  const pcm = concat(s.chunks)
  return {
    pcm,
    stats: computeStats({ chunkSizes: s.chunkSizes, arrivals: s.arrivals, startedAt: s.startedAt, stoppedAt, pcm }),
    limit: s.limit,
    micClose,
  }
}

/** App is closing: stop collecting and make sure the mic is not left open. No start is accepted afterwards. */
export function disposeRecorder(): void {
  disposed = true
  if (session) clearTimeout(session.deadline)
  session = null
  if (micMaybeOpen) void closeMic()
}
