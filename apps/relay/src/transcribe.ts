import type { Env } from "./env";
import { error, json } from "./http";

/**
 * POST /v1/transcriptions: raw PCM in, Japanese text out.
 *
 * The audio format is fixed server-side (what the Even Hub SDK delivers: 16 kHz, signed 16-bit little-endian, mono),
 * so the client sends only bytes. Nothing is stored: neither the audio nor the transcript is written to D1 or logs.
 */
export const SAMPLE_RATE = 16000;
const BYTES_PER_SECOND = SAMPLE_RATE * 2;
/** 30 s recording cap plus a little slack for the last chunks. */
export const MAX_PCM_BYTES = BYTES_PER_SECOND * 32;
/** Anything shorter than 0.3 s cannot be a question. */
export const MIN_PCM_BYTES = Math.floor(BYTES_PER_SECOND * 0.3);
export const MODEL = "@cf/openai/whisper-large-v3-turbo";
const MAX_ATTEMPTS = 2;
const RETRY_DELAY_MS = 300;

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

  const vad = new URL(request.url).searchParams.get("vad") === "1";
  const audioSeconds = pcm.length / BYTES_PER_SECOND;
  const started = Date.now();
  const input = { audio: toBase64(pcmToWav(pcm)), task: "transcribe", language: "ja", vad_filter: vad };
  let text = "";
  // The model occasionally fails fast (seen once in ~10 production calls on 2026-12-12), so try twice.
  // A failed call returns no transcript, so the second attempt cannot produce a duplicate result.
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await env.AI.run(MODEL, input);
      text = typeof result?.text === "string" ? result.text.trim() : "";
      const elapsedMs = Date.now() - started;
      console.log(JSON.stringify({ event: "transcription", audio_seconds: audioSeconds, elapsed_ms: elapsedMs, vad, attempt, empty: text === "" }));
      return json({ text, audio_seconds: Number(audioSeconds.toFixed(2)), elapsed_ms: elapsedMs, model: MODEL, vad });
    } catch (e) {
      // Never log audio or text; the provider's message is enough to diagnose.
      console.log(JSON.stringify({ event: "transcription_failed", audio_seconds: audioSeconds, attempt, reason: (e as Error).message }));
      if (attempt >= MAX_ATTEMPTS) return error(502, "transcription_failed");
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    }
  }
}

/** Read the body while enforcing the cap on actual bytes, not just on Content-Length. */
async function readCapped(request: Request, max: number): Promise<Uint8Array | null> {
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
