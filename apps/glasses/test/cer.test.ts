import { describe, expect, it } from 'vitest'
import { editDistance, normalizeLenient, normalizeStrict, scoreTranscript, TEST_SENTENCES } from '../src/audio/cer.ts'

describe('normalizeStrict', () => {
  it('folds width and case and drops punctuation and spaces, but keeps long vowel marks', () => {
    expect(normalizeStrict('Ｅｖｅｎ　Ｇ２、と。')).toBe('eveng2と')
    expect(normalizeStrict('明日の東京の天気は？')).toBe(normalizeStrict('明日の東京の天気は?'))
    expect(normalizeStrict('ワーカーズ')).toBe('ワーカーズ')
    expect(normalizeStrict('1万2,800円')).toBe('1万2800円')
  })
})

describe('editDistance', () => {
  it('counts insertions, deletions and substitutions over code points', () => {
    expect(editDistance('', 'あい')).toBe(2)
    expect(editDistance('あい', '')).toBe(2)
    expect(editDistance('天気', '天気')).toBe(0)
    expect(editDistance('天気', '元気')).toBe(1)
    expect(editDistance('𠮷野家', '吉野家')).toBe(1) // a surrogate pair is one character
  })
})

describe('scoreTranscript', () => {
  it('scores an exact transcript as zero in both modes', () => {
    const s = scoreTranscript('12月24日の19時半に3人で予約できる店を探して', '12月24日の19時半に3人で予約できる店を探して')!
    expect(s.strict).toMatchObject({ errors: 0, cer: 0 })
    expect(s.lenient.cer).toBe(0)
  })

  it('counts katakana product names as errors in strict mode and as equal in lenient mode', () => {
    const s = scoreTranscript('Even G2 と Cloudflare Workers をつなぐ方法を調べて', 'イーブンG2とクラウドフレアワーカーズをつなぐ方法を調べて、')!
    expect(s.strict.errors).toBeGreaterThan(10)
    expect(s.lenient.errors).toBe(0)
  })

  it('does not let the lenient list hide a real misrecognition', () => {
    const s = scoreTranscript('Even G2 と Cloudflare Workers をつなぐ方法を調べて', 'イーブンG2とクラドフラーワーカーズをつなぐ方法を調べて')!
    expect(s.lenient.errors).toBeGreaterThan(0)
  })

  it('counts an added polite ending as an error in both modes', () => {
    const s = scoreTranscript('今日の予定を教えて', '今日の予定を教えてください。')!
    expect(s.strict.errors).toBe(4)
    expect(s.lenient.errors).toBe(4)
  })

  it('never forgives a dropped character', () => {
    expect(scoreTranscript('ゴミを捨てて', 'ゴミを捨て')!.lenient.errors).toBe(1)
    expect(scoreTranscript('教えてと伝えて', '教えてくださいと伝えて')!.lenient.errors).toBe(4)
  })

  it('reports more than 100% when the transcript is much longer, and 100% for an empty one', () => {
    expect(scoreTranscript('天気', 'ご視聴ありがとうございました')!.strict.cer).toBeGreaterThan(1)
    expect(scoreTranscript('天気は', '')!.strict.cer).toBe(1)
  })

  it('has no score when nothing was expected', () => {
    expect(scoreTranscript('', 'ありがとうございました')).toBeNull()
    expect(scoreTranscript('、。', 'x')).toBeNull()
  })

  it('normalises both sides the same way', () => {
    expect(normalizeLenient('15パーセント引き')).toBe(normalizeLenient('15%引き'))
    expect(normalizeLenient('1万2,800円')).toBe(normalizeLenient('12800円'))
  })
})

describe('TEST_SENTENCES', () => {
  it('lists twelve numbered sentences, the last one being silence', () => {
    expect(TEST_SENTENCES.map(s => s.no)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
    expect(TEST_SENTENCES[11].text).toBe('')
  })
})
