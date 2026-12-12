#!/usr/bin/env node
// Tabulates the transcription comparison trials exported from the phone-screen test.
// Usage: node scripts/stt-report.mjs [docs/stt-trials.jsonl]
// Input: one JSON object per line (the "比較の結果" box). Output: Markdown on stdout.
// Scores are taken as exported; the raw transcripts are in the file, so they can be recomputed.
import { readFileSync } from 'node:fs'

const USD_PER_1000_NEURONS = 0.011 // developers.cloudflare.com/workers-ai/platform/pricing (2026-12-12)
const file = process.argv[2] ?? new URL('../docs/stt-trials.jsonl', import.meta.url).pathname
const trials = readFileSync(file, 'utf8').split('\n').map(l => l.trim()).filter(Boolean).map(l => JSON.parse(l))
if (trials.length === 0) {
  console.error('no trials')
  process.exit(1)
}

const pct = v => `${(v * 100).toFixed(1)}%`
const secs = ms => (ms / 1000).toFixed(1)
const median = xs => {
  const s = [...xs].sort((a, b) => a - b)
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2
}
const usdOf = r => (r.usage?.neurons != null ? (r.usage.neurons / 1000) * USD_PER_1000_NEURONS : null)

// ---- per configuration, over the trials that have a reference sentence
const ids = [...new Set(trials.flatMap(t => t.rows.map(r => r.id)))]
const labelOf = Object.fromEntries(trials.flatMap(t => t.rows.map(r => [r.id, r.label])))
const scored = trials.filter(t => t.reference && t.reference.text !== '')

console.log(`## 設定ごとの集計（正解文のある ${scored.length} 件）\n`)
console.log('| 設定 | 誤り率（厳密） | 誤り率（表記ゆれ許容） | 完全一致 | 時間の中央値 | 費用（実測 neurons から） | 失敗 |')
console.log('| --- | --- | --- | --- | --- | --- | --- |')
for (const id of ids) {
  const rows = scored.map(t => t.rows.find(r => r.id === id)).filter(Boolean)
  const ok = rows.filter(r => r.text !== null && r.strict)
  const sum = (k, f) => ok.reduce((n, r) => n + r[k][f], 0)
  const strict = ok.length ? pct(sum('strict', 'errors') / sum('strict', 'length')) : '-'
  const lenient = ok.length ? pct(sum('lenient', 'errors') / sum('lenient', 'length')) : '-'
  const exact = `${ok.filter(r => r.lenient.errors === 0).length}/${rows.length}`
  const time = ok.length ? `${secs(median(ok.map(r => r.elapsed_ms)))} 秒` : '-'
  const all = trials.map(t => t.rows.find(r => r.id === id)).filter(Boolean)
  const metered = all.map(usdOf).filter(v => v !== null)
  const cost = metered.length
    ? `$${metered.reduce((a, b) => a + b, 0).toFixed(6)}（${metered.length} 回）`
    : `定価概算 $${all.reduce((n, r) => n + r.usd, 0).toFixed(6)}`
  console.log(`| ${labelOf[id]} | ${strict} | ${lenient} | ${exact} | ${time} | ${cost} | ${all.filter(r => r.text === null).length} |`)
}
console.log('\n誤り率は「誤りの文字数の合計 ÷ 正解の文字数の合計」。完全一致は表記ゆれを許した場合。時間はモデル呼び出し 1 回ぶんで、5 つを順番に実行したときの値。')

// ---- silence trials: what each configuration made up
const silent = trials.filter(t => t.reference && t.reference.text === '')
if (silent.length) {
  console.log(`\n## 無音の録音（${silent.length} 件）で返ってきた文\n`)
  console.log('| 設定 | 返ってきた文 | 時間 |')
  console.log('| --- | --- | --- |')
  for (const t of silent) for (const r of t.rows) console.log(`| ${r.label} | ${r.text === null ? `失敗: ${r.error}` : r.text === '' ? '（空）' : `「${r.text.slice(0, 60)}${r.text.length > 60 ? '…' : ''}」`} | ${secs(r.elapsed_ms)} 秒 |`)
}

// ---- every trial, raw
console.log('\n## 録音ごとの結果\n')
for (const t of trials) {
  const ref = t.reference ? (t.reference.text ? `No.${t.reference.no}（${t.reference.kind}）「${t.reference.text}」` : `No.${t.reference.no}（無音）`) : '正解文なし'
  console.log(`### #${t.trial} ${ref}\n`)
  console.log(`音声 ${t.audio_seconds} 秒 / 音量 peak ${t.capture.peak}・rms ${t.capture.rms} / 受信率 ${t.capture.coverage} / アプリ ${t.app_version} / ${t.at}\n`)
  console.log('| 設定 | 認識結果 | 厳密 | 許容 | 時間 | neurons |')
  console.log('| --- | --- | --- | --- | --- | --- |')
  for (const r of t.rows) {
    const text = r.text === null ? `失敗: ${r.error}` : r.text === '' ? '（空）' : r.text.length > 80 ? `${r.text.slice(0, 80)}…` : r.text
    console.log(`| ${r.label} | ${text} | ${r.strict ? pct(r.strict.cer) : '-'} | ${r.lenient ? pct(r.lenient.cer) : '-'} | ${secs(r.elapsed_ms)} 秒 | ${r.usage?.neurons != null ? r.usage.neurons.toFixed(2) : '-'} |`)
  }
  console.log('')
}
