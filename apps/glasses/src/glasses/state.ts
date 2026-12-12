// Pure state machine for the glasses screen. No SDK, no network: fully unit-testable.
import type { RelayRequest, RequestStatus } from '../api/relay.ts'
import { LINES_PER_PAGE, wrapText } from './layout.ts'

export type InputMode = 'voice' | 'fixed'
export type ConfirmChoice = 'send' | 'retry'

export type Screen =
  | { kind: 'unconfigured' }
  /** `notice`: why the last voice attempt ended without a question (shown once, above the prompt). */
  | { kind: 'idle'; notice?: string }
  /** Mic opening or open. One screen for both, so nothing is redrawn while audio is streaming. */
  | { kind: 'recording'; startedAt: number }
  /** Mic closing, then speech-to-text. */
  | { kind: 'transcribing' }
  /** The recognized question, waiting for the user to send it or record again. Nothing is sent before this tap. */
  | { kind: 'confirm'; text: string; choice: ConfirmChoice }
  | { kind: 'sending' }
  /** `progress`: the Bot's latest interim update, shown instead of the plain waiting message. */
  | { kind: 'waiting'; requestId: string; startedAt: number; status: RequestStatus; timedOut: boolean; progress: ProgressView | null }
  | { kind: 'answer'; requestId: string; pages: string[][]; page: number }
  /** `text`: the question to re-send on retry when there is no request to resume. */
  | { kind: 'error'; message: string; requestId: string | null; retryable: boolean; text?: string }

/** An interim update as shown on the glasses: the status line, then the partial answer, paged like an answer. */
export interface ProgressView {
  seq: number
  message: string
  pages: string[][]
  page: number
  /** when this device first saw this update (ms); the wait limit counts from here */
  seenAt: number
}

export type AnswerScreen = Extract<Screen, { kind: 'answer' }>
export type WaitingScreen = Extract<Screen, { kind: 'waiting' }>
/** 'hold' / 'release': a long press started / ended (push-to-talk). */
export type Input = 'click' | 'double' | 'up' | 'down' | 'hold' | 'release'

export const WAIT_LIMIT_MS = 120_000
/**
 * Once the Bot has said it is working on it (an interim update), waiting is expected to take minutes:
 * keep checking by ourselves this long after the latest update before asking the user to tap.
 */
export const PROGRESS_WAIT_LIMIT_MS = 600_000
export const POLL_FAST_MS = 2_000
export const POLL_SLOW_MS = 5_000
export const POLL_IDLE_MS = 15_000
export const POLL_FAST_WINDOW_MS = 60_000
export const POLL_SLOW_WINDOW_MS = 300_000

/** Poll interval as a function of elapsed waiting time (spec 5.3: 2s, longer when waiting long). */
export function pollInterval(elapsedMs: number): number {
  if (elapsedMs < POLL_FAST_WINDOW_MS) return POLL_FAST_MS
  return elapsedMs < POLL_SLOW_WINDOW_MS ? POLL_SLOW_MS : POLL_IDLE_MS
}

/**
 * Whether automatic checking should stop and leave the next check to a tap. Without an interim update the
 * limit is 120 s from the send (spec 5.3). With one, it is 10 minutes from when the latest update was first
 * seen: a new update restarts it, re-reading the same update does not. Passing the limit never means the Bot
 * has stopped; the request is not abandoned.
 */
export function waitLimitPassed(startedAt: number, progress: Pick<ProgressView, 'seenAt'> | null, now: number): boolean {
  return progress ? now - progress.seenAt >= PROGRESS_WAIT_LIMIT_MS : now - startedAt >= WAIT_LIMIT_MS
}

/** The pages of an interim update: the status line in brackets, a blank line, then the partial answer. */
export function progressPages(message: string, partialAnswer: string | null): string[][] {
  const head = wrapText(`【${message}】`)
  const lines = partialAnswer && partialAnswer.trim() !== '' ? [...head, '', ...wrapText(partialAnswer)] : head
  const pages: string[][] = []
  for (let i = 0; i < lines.length; i += LINES_PER_PAGE) pages.push(lines.slice(i, i + LINES_PER_PAGE))
  return pages.length ? pages : [['']]
}

export function turnProgressPage(screen: WaitingScreen, input: Input): WaitingScreen {
  const p = screen.progress
  if (!p) return screen
  if (input === 'down' && p.page < p.pages.length - 1) return { ...screen, progress: { ...p, page: p.page + 1 } }
  if (input === 'up' && p.page > 0) return { ...screen, progress: { ...p, page: p.page - 1 } }
  return screen
}

export const STATUS_LABEL: Record<RequestStatus, string> = {
  accepted: '送信済み',
  processing: '処理中',
  awaiting_approval: '承認待ち',
  completed: '回答',
  failed: 'エラー',
  delivery_unknown: '送信結果不明',
}

/** Status text for the waiting screen. Never guesses awaiting_approval from elapsed time alone. */
export function waitingMessage(status: RequestStatus, elapsedMs: number, timedOut: boolean): string {
  const secs = Math.floor(elapsedMs / 1000)
  const known =
    status === 'awaiting_approval' ? 'Botが承認待ちです\n公式アプリで確認してください'
    : status === 'delivery_unknown' ? '送信結果が確認できません\n公式アプリで確認してください'
    : status === 'processing' ? 'Botが処理中です'
    : 'Botに送信しました'
  if (timedOut) return `${known}\n回答待ちが${Math.floor(WAIT_LIMIT_MS / 1000)}秒を超えました (${secs}秒)\nBotは処理中かもしれません`
  return `${known}\n回答を待っています… ${secs}秒`
}

function fitOneBody(lines: string[], maxLines = LINES_PER_PAGE): string[] {
  if (lines.length <= maxLines) return lines
  return [...lines.slice(0, maxLines - 1), '…']
}

/** The idle screen in fixed mode shows the question that a tap will send, truncated to fit one body. */
export function idlePreview(fixedText: string): string[] {
  return fitOneBody(wrapText(`タップで送信:\n「${fixedText}」`))
}

/** The idle screen in voice mode: what a tap does, plus why the last attempt produced nothing. */
export function voiceIdleLines(notice?: string): string[] {
  return fitOneBody(wrapText(`${notice ? `${notice}\n\n` : ''}長押ししている間、またはタップして\n質問を話してください`))
}

// One message for both ways of recording, so nothing is redrawn while audio is streaming.
export const RECORDING_MESSAGE = '録音中… 話してください\n終わったら指を離す、またはタップ\n（最長30秒）'
export const TRANSCRIBING_MESSAGE = '文字にしています…'

/** Lines kept for the recognized text on the confirm screen; the rest of the body holds the choice. */
export const CONFIRM_TEXT_LINES = LINES_PER_PAGE - 2

export function choiceLine(choice: ConfirmChoice): string {
  return choice === 'send' ? '▶ 送信　　　録り直し' : '　 送信　　▶ 録り直し'
}

/**
 * Confirm screen body: the recognized text (truncated with "…" when it does not fit; the full text is still
 * what gets sent), a blank line, and the choice.
 */
export function confirmLines(text: string, choice: ConfirmChoice): string[] {
  const shown = fitOneBody(wrapText(`「${text}」`), CONFIRM_TEXT_LINES)
  const pad = Array<string>(CONFIRM_TEXT_LINES - shown.length + 1).fill('')
  return [...shown, ...pad, choiceLine(choice)]
}

export function toggleChoice(choice: ConfirmChoice): ConfirmChoice {
  return choice === 'send' ? 'retry' : 'send'
}

export function headerFor(screen: Screen): string {
  switch (screen.kind) {
    case 'unconfigured': return 'Bot Relay  未設定'
    case 'idle': return 'Bot Relay'
    case 'recording': return 'Bot Relay  録音中'
    case 'transcribing': return 'Bot Relay  文字起こし中'
    case 'confirm': return 'Bot Relay  確認'
    case 'sending': return 'Bot Relay  送信中'
    case 'waiting':
      if (screen.progress) return `途中経過  ${screen.progress.page + 1}/${screen.progress.pages.length}${screen.timedOut ? '  時間超過' : ''}`
      return `Bot Relay  ${screen.timedOut ? '時間超過' : STATUS_LABEL[screen.status]}`
    case 'answer': return `回答  ${screen.page + 1}/${screen.pages.length}`
    case 'error': return 'Bot Relay  エラー'
  }
}

export function footerFor(screen: Screen, mode: InputMode = 'fixed'): string {
  switch (screen.kind) {
    case 'unconfigured': return '2回タップ: 終了'
    case 'idle': return mode === 'voice' ? '長押し/タップ: 録音   2回: 終了' : 'タップ: 送信   2回タップ: 終了'
    case 'recording': return '離す/タップ: 完了   2回: やめる'
    case 'transcribing': return '2回タップ: やめる'
    case 'confirm': return 'スワイプ: 選択  タップ: 決定  2回: やめる'
    case 'sending': return ' '
    case 'waiting':
      if (screen.timedOut) return 'タップ: 再確認   2回: 中断'
      return screen.progress && screen.progress.pages.length > 1 ? 'スワイプ: ページ  2回タップ: 中断' : '2回タップ: 中断'
    case 'answer': return mode === 'voice' ? 'スワイプ:ページ 長押し/タップ:新規 2回:終了' : 'スワイプ: ページ  タップ: 新規  2回: 終了'
    case 'error': return screen.retryable ? 'タップ: 再試行   2回: 戻る' : '2回タップ: 戻る'
  }
}

/** Map a finished relay request to the next screen. Returns null while still in flight. */
export function screenForRequest(req: RelayRequest, pagesOf: (text: string) => string[][]): Screen | null {
  switch (req.status) {
    case 'completed':
      return { kind: 'answer', requestId: req.request_id, pages: pagesOf(req.answer ?? ''), page: 0 }
    case 'failed':
      return {
        kind: 'error',
        message:
          req.error === 'abandoned' ? '依頼を中断しました'
          : req.error === 'expired' ? '回答が届かないまま\n期限が切れました'
          : `Botへの送信に失敗しました\n(${req.error ?? 'failed'})`,
        requestId: req.request_id,
        retryable: false,
      }
    default:
      return null
  }
}

/** Page navigation on the answer screen; the caller handles click/double. */
export function turnPage(screen: AnswerScreen, input: Input): AnswerScreen {
  if (input === 'down' && screen.page < screen.pages.length - 1) return { ...screen, page: screen.page + 1 }
  if (input === 'up' && screen.page > 0) return { ...screen, page: screen.page - 1 }
  return screen
}
