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
/** Where usdPerMinute comes from. usd in the response is audio length x list price, not the billed amount. */
export const PRICING = { source: "https://developers.cloudflare.com/workers-ai/platform/pricing/", as_of: "2026-12-12" };

class ShapeError extends Error {
  constructor() {
    super("unexpected response shape");
    this.name = "ShapeError";
  }
}

interface Shared {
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
  run(env: Env, shared: Shared): Promise<string>;
}

const turbo = (id: string, label: string, extra: Record<string, unknown>, note?: string): Candidate => ({
  id,
  label,
  model: WHISPER_TURBO,
  usdPerMinute: 0.000513,
  note,
  async run(env, shared) {
    const out = await env.AI.run(WHISPER_TURBO, { audio: shared.wavBase64(), task: "transcribe", language: "ja", ...extra });
    // VAD can legitimately return no text field for silence; anything else without text is a shape mismatch.
    if (typeof out?.text === "string") return out.text;
    if (out && typeof out === "object" && extra.vad_filter === true) return "";
    throw new ShapeError();
  },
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
    async run(env, shared) {
      const out = await env.AI.run("@cf/openai/whisper", { audio: Array.from(shared.wav) });
      if (typeof out?.text !== "string") throw new ShapeError();
      return out.text;
    },
  },
  {
    id: "nova-3",
    label: "Deepgram Nova-3",
    model: "@cf/deepgram/nova-3",
    usdPerMinute: 0.0052,
    async run(env, shared) {
      // A stream can be read once, so each call builds its own.
      const body = new Blob([shared.wav]).stream();
      const out = await env.AI.run("@cf/deepgram/nova-3", { audio: { body, contentType: "audio/wav" }, language: "ja" });
      const transcript = out?.results?.channels?.[0]?.alternatives?.[0]?.transcript;
      // A missing transcript is a different response shape, not "heard nothing".
      if (typeof transcript !== "string") throw new ShapeError();
      return transcript;
    },
  },
];

export interface ComparisonRow {
  id: string;
  label: string;
  model: string;
  note: string | null;
  /** null when the candidate failed */
  text: string | null;
  elapsed_ms: number;
  usd: number;
  error: string | null;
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
    const rows: ComparisonRow[] = [];
    for (const c of candidates) {
      const started = Date.now();
      const base = { id: c.id, label: c.label, model: c.model, note: c.note ?? null, usd: Number(((audioSeconds / 60) * c.usdPerMinute).toFixed(7)) };
      try {
        const text = (await withDeadline(c.run(env, shared), CANDIDATE_DEADLINE_MS)).trim();
        rows.push({ ...base, text, elapsed_ms: Date.now() - started, error: null });
      } catch (e) {
        // One model failing (unsupported language, capacity, timeout) must not hide the others.
        const d = describeError(e);
        const code = e instanceof DeadlineError ? "timeout" : `${d.error_name}${d.error_code ? ` ${d.error_code}` : ""}`;
        rows.push({ ...base, text: null, elapsed_ms: Date.now() - started, error: code });
      }
    }
    console.log(JSON.stringify({ event: "transcription_compare", audio_seconds: audioSeconds, candidates: rows.map((r) => ({ id: r.id, elapsed_ms: r.elapsed_ms, error: r.error })) }));
    return json({ audio_seconds: Number(audioSeconds.toFixed(2)), order: "sequential", retries: 0, hint: HINT, pricing: PRICING, rows });
  } finally {
    release();
  }
}
