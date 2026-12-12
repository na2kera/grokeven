import { AudioInputSource, type EvenAppBridge } from '@evenrealities/even_hub_sdk'
import { computeStats, concat, toBytes, MAX_RECORDING_BYTES, type CaptureStats } from './stats.ts'

/**
 * Glasses microphone capture (Phase 3 spike).
 *
 * The glasses mic needs the startup page to exist first, so initRecorder() is called after initGlasses().
 * Audio arrives through the shared onEvenHubEvent stream; main.ts forwards audio events to onAudioFrame().
 * Frames that arrive when no session is active (late frames after stop, or a previous session) are dropped.
 */

export interface Recording {
  pcm: Uint8Array
  stats: CaptureStats
  /** true when the 30 s cap ended the recording */
  capped: boolean
}

interface Session {
  chunks: Uint8Array[]
  chunkSizes: number[]
  arrivals: number[]
  bytes: number
  startedAt: number
  capped: boolean
  onCap: () => void
}

let bridge: EvenAppBridge | null = null
let session: Session | null = null
let starting = false

export function initRecorder(b: EvenAppBridge): void {
  bridge = b
}

export function isRecording(): boolean {
  return session !== null
}

export function recordedSeconds(): { seconds: number; events: number } {
  if (!session) return { seconds: 0, events: 0 }
  return { seconds: session.bytes / 32000, events: session.chunkSizes.length }
}

/** Opens the glasses mic. Throws when the host refuses (permission denied, glasses not connected, ...). */
export async function startRecording(onCap: () => void): Promise<void> {
  if (!bridge) throw new Error('bridge not ready')
  if (session || starting) throw new Error('already recording')
  starting = true
  try {
    // Accept frames from the moment we ask: the host may start streaming before the call resolves.
    session = { chunks: [], chunkSizes: [], arrivals: [], bytes: 0, startedAt: performance.now(), capped: false, onCap }
    const ok = await bridge.audioControl(true, AudioInputSource.Glasses)
    if (!ok) {
      session = null
      throw new Error('マイクを開始できませんでした（audioControl が false を返しました）')
    }
  } catch (e) {
    session = null
    throw e
  } finally {
    starting = false
  }
}

export function onAudioFrame(audio: { audioPcm?: unknown }): void {
  const s = session
  if (!s || s.capped) return
  const bytes = toBytes(audio.audioPcm)
  if (!bytes || bytes.length === 0) return
  s.chunks.push(bytes)
  s.chunkSizes.push(bytes.length)
  s.arrivals.push(performance.now())
  s.bytes += bytes.length
  if (s.bytes >= MAX_RECORDING_BYTES) {
    s.capped = true
    s.onCap()
  }
}

/** Closes the mic and returns what was captured. Safe to call when not recording (returns null). */
export async function stopRecording(): Promise<Recording | null> {
  const s = session
  if (!s) return null
  session = null
  const stoppedAt = performance.now()
  try {
    await bridge?.audioControl(false, AudioInputSource.Glasses)
  } catch {
    // The capture result is still valid; a failed close is reported by the next start.
  }
  const pcm = concat(s.chunks)
  return {
    pcm,
    stats: computeStats({ chunkSizes: s.chunkSizes, arrivals: s.arrivals, startedAt: s.startedAt, stoppedAt, pcm }),
    capped: s.capped,
  }
}

/** App is closing: make sure the mic is not left open. */
export function disposeRecorder(): void {
  if (!session) return
  session = null
  void bridge?.audioControl(false, AudioInputSource.Glasses).catch(() => {})
}
