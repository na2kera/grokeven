/**
 * Character error rate for the transcription comparison (phone-screen experiment only).
 *
 * Two scores per result, both against the sentence the user was asked to read:
 * - strict: after normalising width, case, punctuation and whitespace only.
 * - lenient: additionally treats a fixed list of spelling variants as equal (e.g. "イーブン" and "Even").
 *   The list was fixed before any result was seen and is exported with every trial; it is not tuned afterwards.
 *   It only maps one spelling of the same word to another. It does not forgive added or dropped words, so a
 *   polite ending the speaker did not say ("教えてください" for "教えて") counts as an error in both scores.
 * Kanji readings are never converted: that would hide real homophone errors.
 * The raw texts are always exported, so either score can be recomputed later.
 */

/** [variant, canonical] pairs, applied to BOTH the reference and the transcript, longest variant first. */
export const LENIENT_VARIANTS: ReadonlyArray<readonly [string, string]> = [
  ['クラウドフレア', 'cloudflare'],
  ['タイプスクリプト', 'typescript'],
  ['プルリクエスト', 'pullrequest'],
  ['タイムアウト', 'timeout'],
  ['パーセント', '%'],
  ['ワーカーズ', 'workers'],
  ['イーブン', 'even'],
  ['フェッチ', 'fetch'],
  ['ジーツー', 'g2'],
  ['1万2800', '12800'],
  ['十二月二十四日', '12月24日'],
  ['十九時半', '19時半'],
  ['三人', '3人'],
]

/** Identifies the scoring rules; exported with every trial so old results can be told apart after a change. */
export const SCORING_VERSION = 'cer-1'

/** Width and case folded, punctuation and whitespace removed. Long vowel marks and "%" (it carries meaning) are kept. */
export function normalizeStrict(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{P}\p{Z}\s]/gu, m => (m === '%' ? m : ''))
}

export function normalizeLenient(text: string): string {
  let out = normalizeStrict(text)
  for (const [variant, canonical] of LENIENT_VARIANTS) out = out.split(normalizeStrict(variant)).join(canonical)
  return out
}

/** Levenshtein distance over Unicode code points. */
export function editDistance(a: string, b: string): number {
  const s = Array.from(a)
  const t = Array.from(b)
  if (s.length === 0) return t.length
  if (t.length === 0) return s.length
  let prev = Array.from({ length: t.length + 1 }, (_, i) => i)
  for (let i = 1; i <= s.length; i++) {
    const cur = [i]
    for (let j = 1; j <= t.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (s[i - 1] === t[j - 1] ? 0 : 1))
    }
    prev = cur
  }
  return prev[t.length]
}

export interface Score {
  /** edit distance */
  errors: number
  /** reference length in characters (the denominator) */
  length: number
  /** errors / length; can exceed 1 when the transcript is much longer than the reference */
  cer: number
}

function score(reference: string, transcript: string, normalize: (s: string) => string): Score | null {
  const ref = normalize(reference)
  const length = Array.from(ref).length
  if (length === 0) return null
  const errors = editDistance(ref, normalize(transcript))
  return { errors, length, cer: errors / length }
}

/** Both scores, or null when there is no reference to compare with. */
export function scoreTranscript(reference: string, transcript: string): { strict: Score; lenient: Score } | null {
  const strict = score(reference, transcript, normalizeStrict)
  const lenient = score(reference, transcript, normalizeLenient)
  return strict && lenient ? { strict, lenient } : null
}

export function percent(s: Score): string {
  return `${(s.cer * 100).toFixed(1)}%`
}

/** The sentences to read aloud (docs/transcription-options.md, section 6). An empty text means "expect nothing". */
export const TEST_SENTENCES: ReadonlyArray<{ no: number; kind: string; text: string }> = [
  { no: 1, kind: '短い質問', text: '今日の予定を教えて' },
  { no: 2, kind: '短い質問', text: '明日の東京の天気は？' },
  { no: 3, kind: '長い質問', text: '来週の水曜日に大阪へ出張するんだけど、朝いちばんの新幹線に乗るには何時に家を出ればいいか、乗り換えも含めて教えて' },
  { no: 4, kind: '製品名', text: 'Even G2 と Cloudflare Workers をつなぐ方法を調べて' },
  { no: 5, kind: '人名', text: 'オギコ、田中さんに明日のミーティングの件を伝えておいて' },
  { no: 6, kind: '数字と日付', text: '12月24日の19時半に3人で予約できる店を探して' },
  { no: 7, kind: '数字と金額', text: '1万2,800円の15パーセント引きはいくら？' },
  { no: 8, kind: '外来語', text: '次のスプリントのバックログとプルリクエストのレビュー状況をまとめて' },
  { no: 9, kind: '英語まじり', text: 'TypeScript で fetch のタイムアウトを設定するには？' },
  { no: 10, kind: '小声', text: '今日の予定を教えて' },
  { no: 11, kind: '騒がしい場所', text: '明日の東京の天気は？' },
  { no: 12, kind: '無音', text: '' },
]
