import type { Env } from "./env";
import { error, json } from "./http";
import {
  BYTES_PER_SECOND,
  DeadlineError,
  MAX_PCM_BYTES,
  MIN_PCM_BYTES,
  describeError,
  limiter,
  pcmToWav,
  readCapped,
  toBase64,
  withDeadline,
} from "./transcribe";

/**
 * POST /v1/transcriptions/compare: the same recording through several speech-to-text configurations.
 *
 * An experiment for choosing (and writing about) the transcription model, not part of the question flow.
 * Same contract as /v1/transcriptions: raw PCM in (16 kHz s16le mono), device token required, nothing stored
 * or logged. Candidates run one after another, so one model's latency is not inflated by the others.
 * Only models reachable through the existing Workers AI binding are listed: no new account or API key.
 */

/** Proper nouns the user actually says, for the "with a hint" configuration. */
const HINT = "Even G2、Cloudflare Workers、Grok、オギコ、TypeScript、プルリクエスト、バックログ。";
const WHISPER_TURBO = "@cf/openai/whisper-large-v3-turbo";
const CANDIDATE_DEADLINE_MS = 30000;
/** The whole run must answer well inside the client timeout (100 s), whatever the models do. */
const TOTAL_BUDGET_MS = 75000;
/** Where usdPerMinute comes from. usd in the response is audio length x list price, not the billed amount. */
export const PRICING = { source: "https://developers.cloudflare.com/workers-ai/platform/pricing/", as_of: "2026-12-12" };



export interface Shared {
  wav: Uint8Array;
  /** Built once and reused by every candidate that takes base64. */
  wavBase64(): string;
}

export interface Candidate {
  id: string;
  label: string;
  model: string;
  /** Documented price per audio minute (developers.cloudflare.com/workers-ai/platform/pricing, 2026-12-12). */
  usdPerMinute: number;
  /** Anything that makes this row not directly comparable with the others. */
  note?: string;
  /** Calls the model and returns its raw response. */
  run(env: Env, shared: Shared): Promise<unknown>;
  /** Pulls the transcript out of the raw response; undefined when the response has an unknown shape. */
  read(raw: unknown): string | undefined;
}

const textField = (raw: unknown): string | undefined => {
  const text = (raw as { text?: unknown } | null)?.text;
  return typeof text === "string" ? text : undefined;
};

const turbo = (id: string, label: string, extra: Record<string, unknown>, note?: string): Candidate => ({
  id,
  label,
  model: WHISPER_TURBO,
  usdPerMinute: 0.000513,
  note,
  run: (env, shared) => env.AI.run(WHISPER_TURBO, { audio: shared.wavBase64(), task: "transcribe", language: "ja", ...extra }),
  read: textField,
});

export const CANDIDATES: Candidate[] = [
  turbo("turbo-vad", "Whisper large-v3-turbo（無音除去あり）", { vad_filter: true }, "本番の設定"),
  turbo("turbo", "Whisper large-v3-turbo（無音除去なし）", { vad_filter: false }),
  turbo("turbo-hint", "Whisper large-v3-turbo（無音除去あり + 固有名詞のヒント）", { vad_filter: true, initial_prompt: HINT }),
  {
    id: "whisper",
    label: "Whisper（旧モデル）",
    model: "@cf/openai/whisper",
    usdPerMinute: 0.000453,
    note: "言語を指定できない（自動判定）",
    run: (env, shared) => env.AI.run("@cf/openai/whisper", { audio: Array.from(shared.wav) }),
    read: textField,
  },
  {
    id: "nova-3",
    label: "Deepgram Nova-3",
    model: "@cf/deepgram/nova-3",
    usdPerMinute: 0.0052,
    run: (env, shared) => {
      // A stream can be read once, so each call builds its own.
      const body = new Blob([shared.wav]).stream();
      return env.AI.run("@cf/deepgram/nova-3", { audio: { body, contentType: "audio/wav" }, language: "ja" });
    },
    read: (raw) => {
      const transcript = (raw as Ai_Cf_Deepgram_Nova_3_Output | null)?.results?.channels?.[0]?.alternatives?.[0]?.transcript;
      return typeof transcript === "string" ? transcript : undefined;
    },
  },
];

export interface ComparisonRow {
  id: string;
  label: string;
  model: string;
  note: string | null;
  /** null when the candidate failed or was not run */
  text: string | null;
  elapsed_ms: number;
  /** list price used for `usd` */
  usd_per_minute: number;
  /** audio length x list price: an estimate, not the billed amount (a failed call may or may not be billed) */
  usd: number;
  error: string | null;
  /** Top-level keys of the raw response (names only), to tell "empty transcript" from "different response". */
  keys: string[] | null;
  /** The usage block the model reports, when it has one (numbers only; no audio or text). */
  usage: Record<string, number> | null;
}

/** Keeps only numeric fields, so nothing but metering can pass through. */
function usageOf(raw: unknown): Record<string, number> | null {
  const usage = (raw as { usage?: unknown } | null)?.usage;
  if (!usage || typeof usage !== "object") return null;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(usage)) if (typeof v === "number") out[k] = v;
  return Object.keys(out).length ? out : null;
}

/** Runs the candidates one at a time and never throws: every candidate gets a row. */
export async function runCandidates(
  env: Env,
  candidates: Candidate[],
  shared: Shared,
  audioSeconds: number,
  limits = { candidateDeadlineMs: CANDIDATE_DEADLINE_MS, totalBudgetMs: TOTAL_BUDGET_MS },
): Promise<ComparisonRow[]> {
  const rows: ComparisonRow[] = [];
  const runStarted = Date.now();
  // Set when a model had to be abandoned at its deadline: the call cannot be cancelled and may still be
  // running, so starting the next one would no longer be "one at a time". The rest are reported as not run.
  let abandoned = false;
  for (const c of candidates) {
    const started = Date.now();
    const base = {
      id: c.id, label: c.label, model: c.model, note: c.note ?? null,
      usd_per_minute: c.usdPerMinute, usd: Number(((audioSeconds / 60) * c.usdPerMinute).toFixed(7)),
    };
    const remaining = limits.totalBudgetMs - (started - runStarted);
    if (abandoned || remaining < 2000) {
      rows.push({ ...base, text: null, elapsed_ms: 0, error: abandoned ? "not_run_after_timeout" : "not_run_time_budget", keys: null, usage: null });
      continue;
    }
    try {
      const raw = await withDeadline(c.run(env, shared), Math.min(limits.candidateDeadlineMs, remaining));
      const keys = raw && typeof raw === "object" ? Object.keys(raw).sort() : null;
      const text = c.read(raw);
      const usage = usageOf(raw);
      if (text === undefined) rows.push({ ...base, text: null, elapsed_ms: Date.now() - started, error: "ShapeError", keys, usage });
      else rows.push({ ...base, text: text.trim(), elapsed_ms: Date.now() - started, error: null, keys, usage });
    } catch (e) {
      // One model failing (unsupported language, capacity, timeout) must not hide the others.
      const d = describeError(e);
      if (e instanceof DeadlineError) abandoned = true;
      const code = e instanceof DeadlineError ? "timeout" : `${d.error_name}${d.error_code ? ` ${d.error_code}` : ""}`;
      rows.push({ ...base, text: null, elapsed_ms: Date.now() - started, error: code, keys: null, usage: null });
    }
  }
  return rows;
}

export async function handleComparison(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return error(404, "not_found");

  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_PCM_BYTES) return error(413, "audio_too_long");
  const pcm = await readCapped(request, MAX_PCM_BYTES);
  if (pcm === null) return error(413, "audio_too_long");
  if (pcm.length < MIN_PCM_BYTES) return error(400, "audio_too_short");
  if (pcm.length % 2 !== 0) return error(400, "invalid_audio", "expected 16-bit samples");

  const only = new URL(request.url).searchParams.get("only");
  const wanted = only ? only.split(",").map((s) => s.trim()).filter(Boolean) : null;
  const candidates = wanted ? CANDIDATES.filter((c) => wanted.includes(c.id)) : CANDIDATES;
  if (candidates.length === 0) return error(400, "no_candidates");

  // One request, several model calls: it weighs that many against the per-minute limit.
  const release = limiter.acquire(candidates.length);
  if (!release) return error(429, "rate_limited", "too many transcriptions; try again shortly");
  try {
    const audioSeconds = pcm.length / BYTES_PER_SECOND;
    const wav = pcmToWav(pcm);
    let base64: string | null = null;
    const shared: Shared = { wav, wavBase64: () => (base64 ??= toBase64(wav)) };
    const rows = await runCandidates(env, candidates, shared, audioSeconds);
    console.log(JSON.stringify({ event: "transcription_compare", audio_seconds: audioSeconds, candidates: rows.map((r) => ({ id: r.id, elapsed_ms: r.elapsed_ms, error: r.error })) }));
    return json({ audio_seconds: Number(audioSeconds.toFixed(2)), audio_bytes: pcm.length, order: "sequential", retries: 0, hint: HINT, pricing: PRICING, rows });
  } finally {
    release();
  }
}
