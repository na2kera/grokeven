import { describe, expect, it } from 'vitest'
import { pollInterval, screenForRequest, turnPage, waitingMessage, type Screen } from '../src/glasses/state.ts'
import type { RelayRequest } from '../src/api/relay.ts'

const base: RelayRequest = {
  request_id: 'r1', conversation_id: 'c', client_request_id: 'k', text: 't', status: 'accepted', answer: null, error: null,
}
const pagesOf = (t: string) => [[t]]

describe('state', () => {
  it('polls every 2s for the first minute, then 5s', () => {
    expect(pollInterval(0)).toBe(2000)
    expect(pollInterval(59_999)).toBe(2000)
    expect(pollInterval(60_000)).toBe(5000)
  })
  it('keeps waiting on in-flight statuses', () => {
    for (const status of ['accepted', 'processing', 'awaiting_approval', 'delivery_unknown'] as const) {
      expect(screenForRequest({ ...base, status }, pagesOf)).toBeNull()
    }
  })
  it('maps completed to the answer screen and failed to error', () => {
    expect(screenForRequest({ ...base, status: 'completed', answer: 'A' }, pagesOf)).toEqual({ kind: 'answer', requestId: 'r1', pages: [['A']], page: 0 })
    const err = screenForRequest({ ...base, status: 'failed', error: 'abandoned' }, pagesOf)
    expect(err?.kind).toBe('error')
  })
  it('does not claim approval from elapsed time', () => {
    expect(waitingMessage('accepted', 130_000, true)).toContain('超えました')
    expect(waitingMessage('accepted', 130_000, true)).not.toContain('承認')
    expect(waitingMessage('awaiting_approval', 1000, false)).toContain('承認待ち')
  })
  it('turns pages within bounds', () => {
    const s: Extract<Screen, { kind: 'answer' }> = { kind: 'answer', requestId: 'r', pages: [['a'], ['b']], page: 0 }
    expect(turnPage(s, 'up').page).toBe(0)
    expect(turnPage(s, 'down').page).toBe(1)
    expect(turnPage(turnPage(s, 'down'), 'down').page).toBe(1)
  })
})

describe('interim updates (pure helpers)', () => {
  it('slows polling in three steps', async () => {
    const { pollInterval } = await import('../src/glasses/state.ts')
    expect(pollInterval(0)).toBe(2000)
    expect(pollInterval(59_999)).toBe(2000)
    expect(pollInterval(60_000)).toBe(5000)
    expect(pollInterval(299_999)).toBe(5000)
    expect(pollInterval(300_000)).toBe(15_000)
  })

  it('counts the wait limit from the send, or from when the latest update was first seen', async () => {
    const { waitLimitPassed } = await import('../src/glasses/state.ts')
    expect(waitLimitPassed(0, null, 119_999)).toBe(false)
    expect(waitLimitPassed(0, null, 120_000)).toBe(true)
    expect(waitLimitPassed(0, { seenAt: 100_000 }, 500_000)).toBe(false)
    expect(waitLimitPassed(0, { seenAt: 100_000 }, 700_000)).toBe(true)
  })

  it('lays out the status line, a blank line and the partial answer, eight lines to a page', async () => {
    const { progressPages } = await import('../src/glasses/state.ts')
    expect(progressPages('確認中', null)).toEqual([['【確認中】']])
    expect(progressPages('確認中', '  ')).toEqual([['【確認中】']])
    expect(progressPages('確認中', '途中の答え')).toEqual([['【確認中】', '', '途中の答え']])
    const pages = progressPages('確認中', 'あ'.repeat(22 * 20))
    expect(pages.length).toBe(3)
    expect(pages.every(p => p.length <= 8)).toBe(true)
  })

  it('explains an expired request', async () => {
    const { screenForRequest } = await import('../src/glasses/state.ts')
    const s = screenForRequest({ request_id: 'r', conversation_id: 'c', client_request_id: 'k', text: 'q', status: 'failed', answer: null, error: 'expired' }, () => [['']])
    expect(s).toMatchObject({ kind: 'error', retryable: false })
    expect((s as any).message).toContain('期限が切れました')
  })
})
