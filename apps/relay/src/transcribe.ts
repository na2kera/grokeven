import type { Env } from "./env";
import { error, json } from "./http";

/**
 * POST /v1/transcriptions: raw PCM in, Japanese text out.
 *
 * The audio format is fixed server-side (what the Even Hub SDK delivers: 16 kHz, signed 16-bit little-endian, mono),
 * so the client sends only bytes. Nothing is stored: neither the audio nor the transcript is written to D1 or logs.
 */
export const SAMPLE_RATE = 16000;
export const BYTES_PER_SECOND = SAMPLE_RATE * 2;
/** 30 s recording cap plus a little slack for the last chunks. */
export const MAX_PCM_BYTES = BYTES_PER_SECOND * 32;
/** Anything shorter than 0.3 s cannot be a question. */
export const MIN_PCM_BYTES = Math.floor(BYTES_PER_SECOND * 0.3);
export const MODEL = "@cf/openai/whisper-large-v3-turbo";
const MAX_ATTEMPTS = 2;
const RETRY_DELAY_MS = 300;
/** Retry only failures that came back quickly. */
const RETRY_WINDOW_MS = 5000;
/** No model call may run past this point after the request started (the client gives up at 40 s). */
const DEADLINE_MS = 30000;

/** Wrap raw PCM in a 44-byte WAV (RIFF) header. */
export function pcmToWav(pcm: Uint8Array, sampleRate = SAMPLE_RATE): Uint8Array {
  const out = new Uint8Array(44 + pcm.length);
  const view = new DataView(out.buffer);
  const ascii = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) out[offset + i] = s.charCodeAt(i);
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + pcm.length, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  ascii(36, "data");
  view.setUint32(40, pcm.length, true);
  out.set(pcm, 44);
  return out;
}

/** Base64 without spreading a ~1 MB array onto the stack (no nodejs_compat here). */
export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

export async function handleTranscription(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return error(404, "not_found");

  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_PCM_BYTES) return error(413, "audio_too_long");
  const pcm = await readCapped(request, MAX_PCM_BYTES);
  if (pcm === null) return error(413, "audio_too_long");
  if (pcm.length < MIN_PCM_BYTES) return error(400, "audio_too_short");
  if (pcm.length % 2 !== 0) return error(400, "invalid_audio", "expected 16-bit samples");

  // Only calls that would reach the model count against the limits.
  const release = limiter.acquire();
  if (!release) return error(429, "rate_limited", "too many transcriptions; try again shortly");
  try {
    return await transcribe(pcm, new URL(request.url).searchParams.get("vad") === "1", env);
  } finally {
    release();
  }
}

async function transcribe(pcm: Uint8Array, vad: boolean, env: Env): Promise<Response> {
  const audioSeconds = pcm.length / BYTES_PER_SECOND;
  const started = Date.now();
  const input = { audio: toBase64(pcmToWav(pcm)), task: "transcribe", language: "ja", vad_filter: vad };
  // The model occasionally fails fast (seen once in ~10 production calls on 2026-12-12), so try twice, but only
  // while the request is still young: a slow failure is not retried, and no attempt may run past the deadline.
  // A failed call returns no transcript, so the second attempt cannot produce a duplicate result.
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await withDeadline(env.AI.run(MODEL, input), started + DEADLINE_MS - Date.now());
      // Silence comes back as text: "" (checked in production 2026-12-12). No text field at all means the
      // response changed shape, which must not be shown to the user as "heard nothing".
      if (typeof result?.text !== "string") throw new ShapeError();
      const text = result.text.trim();
      const elapsedMs = Date.now() - started;
      console.log(JSON.stringify({ event: "transcription", audio_seconds: audioSeconds, elapsed_ms: elapsedMs, vad, attempt, empty: text === "" }));
      return json({ text, audio_seconds: Number(audioSeconds.toFixed(2)), elapsed_ms: elapsedMs, model: MODEL, vad });
    } catch (e) {
      const elapsedMs = Date.now() - started;
      // Never log audio, text or the provider message (it could echo input); a name and a numeric code are enough.
      console.log(JSON.stringify({ event: "transcription_failed", audio_seconds: audioSeconds, elapsed_ms: elapsedMs, attempt, ...describeError(e) }));
      if (e instanceof DeadlineError) return error(504, "transcription_timeout");
      if (attempt >= MAX_ATTEMPTS || elapsedMs > RETRY_WINDOW_MS) return error(502, "transcription_failed");
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    }
  }
}

export class DeadlineError extends Error {}

class ShapeError extends Error {
  constructor() {
    super("unexpected response shape");
    this.name = "ShapeError";
  }
}

export function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new DeadlineError("deadline")), Math.max(ms, 0));
    work.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** Loggable facts about a failure: the error class and, if the message starts with one, a numeric provider code. */
export function describeError(e: unknown): { error_name: string; error_code: string | null } {
  const name = e instanceof Error && /^[A-Za-z]{1,40}$/.test(e.name) ? e.name : "unknown";
  const message = e instanceof Error ? e.message : "";
  const code = /^\D{0,40}?\b(\d{3,5})\b/.exec(message.slice(0, 60))?.[1] ?? null;
  return { error_name: e instanceof DeadlineError ? "DeadlineError" : name, error_code: code };
}

/**
 * Best-effort guard against a runaway or abusive client holding the device token. State lives in one isolate, so
 * this bounds bursts, not the account total: Cloudflare may run several isolates, and each has its own counters.
 * (The Workers AI free allocation is itself a hard daily cap on the Free plan.)
 */
export function createLimiter(opts: { maxConcurrent: number; maxPerWindow: number; windowMs: number; now?: () => number }) {
  const now = opts.now ?? Date.now;
  let inFlight = 0;
  let recent: number[] = [];
  return {
    /**
     * Returns a release function, or null when the call must be rejected. `weight` is the number of model
     * calls the request will make: it takes one concurrency slot but that many places in the window.
     */
    acquire(weight = 1): (() => void) | null {
      const t = now();
      recent = recent.filter((x) => t - x < opts.windowMs);
      if (inFlight >= opts.maxConcurrent || recent.length + weight > opts.maxPerWindow) return null;
      inFlight++;
      for (let i = 0; i < weight; i++) recent.push(t);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        inFlight--;
      };
    },
  };
}

// 60 model calls a minute: a comparison run weighs 5, and reading test sentences one after another needs ~4 a minute.
export const limiter = createLimiter({ maxConcurrent: 2, maxPerWindow: 60, windowMs: 60_000 });

/** Read the body while enforcing the cap on actual bytes, not just on Content-Length. */
export async function readCapped(request: Request, max: number): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}
