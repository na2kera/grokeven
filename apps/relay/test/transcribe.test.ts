import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/env";
import { MAX_PCM_BYTES, createLimiter, describeError, pcmToWav, toBase64 } from "../src/transcribe";

const AUTH = { authorization: "Bearer test-device-token", "content-type": "application/octet-stream" };

/** One second of a 440 Hz tone as 16 kHz s16le mono. */
function tone(seconds = 1): Uint8Array {
  const samples = Math.floor(16000 * seconds);
  const out = new Uint8Array(samples * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < samples; i++) view.setInt16(i * 2, Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 16000)), true);
  return out;
}

interface Call {
  model: string;
  input: Record<string, unknown>;
}

/** The real model is never called from tests: env.AI is replaced by a recorder. */
function fakeEnv(run: (call: Call) => unknown): { env: Env; calls: Call[] } {
  const calls: Call[] = [];
  const AI = {
    run: async (model: string, input: Record<string, unknown>) => {
      const call = { model, input };
      calls.push(call);
      return run(call);
    },
  } as unknown as Ai;
  return { env: { ...(env as unknown as Env), AI }, calls };
}

function post(e: Env, body: BodyInit | null, headers: Record<string, string> = AUTH, query = "") {
  return worker.fetch(new Request(`http://x/v1/transcriptions${query}`, { method: "POST", headers, body }), e);
}

describe("wav helpers", () => {
  it("writes a 44-byte PCM header for 16 kHz mono s16le", () => {
    const pcm = tone(0.5);
    const wav = pcmToWav(pcm);
    const view = new DataView(wav.buffer);
    expect(wav.length).toBe(44 + pcm.length);
    expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe("RIFF");
    expect(new TextDecoder().decode(wav.subarray(8, 16))).toBe("WAVEfmt ");
    expect(view.getUint32(4, true)).toBe(36 + pcm.length);
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getUint32(28, true)).toBe(32000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(pcm.length);
  });

  it("base64-encodes a 1 MB buffer without blowing the stack", () => {
    const big = new Uint8Array(MAX_PCM_BYTES).fill(7);
    const decoded = Uint8Array.from(atob(toBase64(big)), (c) => c.charCodeAt(0));
    expect(decoded.length).toBe(big.length);
    expect(decoded[decoded.length - 1]).toBe(7);
  });
});

describe("limiter", () => {
  it("bounds concurrency and frees the slot exactly once per release", () => {
    const l = createLimiter({ maxConcurrent: 2, maxPerWindow: 100, windowMs: 1000, now: () => 0 });
    const a = l.acquire();
    const b = l.acquire();
    expect(a && b).toBeTruthy();
    expect(l.acquire()).toBeNull();
    a!();
    a!();
    expect(l.acquire()).toBeTruthy();
    expect(l.acquire()).toBeNull();
  });

  it("bounds calls per window and recovers when the window slides", () => {
    let t = 0;
    const l = createLimiter({ maxConcurrent: 10, maxPerWindow: 3, windowMs: 1000, now: () => t });
    for (let i = 0; i < 3; i++) l.acquire()!();
    expect(l.acquire()).toBeNull();
    t = 999;
    expect(l.acquire()).toBeNull();
    t = 1000;
    expect(l.acquire()).toBeTruthy();
  });
});

describe("describeError", () => {
  it("keeps only the class name and a leading numeric code", () => {
    const e = new Error("3040: Capacity temporarily exceeded for 今日の天気");
    e.name = "InferenceUpstreamError";
    expect(describeError(e)).toEqual({ error_name: "InferenceUpstreamError", error_code: "3040" });
    expect(describeError(new Error("transcript was: 秘密の予定 12345678"))).toEqual({ error_name: "Error", error_code: null });
    expect(describeError("boom")).toEqual({ error_name: "unknown", error_code: null });
    const odd = new Error("x");
    odd.name = "has spaces and 秘密";
    expect(describeError(odd).error_name).toBe("unknown");
  });
});

describe("POST /v1/transcriptions", () => {
  it("requires the device token and never reaches the model without it", async () => {
    const { env: e, calls } = fakeEnv(() => ({ text: "x" }));
    expect((await post(e, tone(), { "content-type": "application/octet-stream" })).status).toBe(401);
    expect((await post(e, tone(), { authorization: "Bearer nope" })).status).toBe(401);
    expect(calls.length).toBe(0);
  });

  it("answers the WebView preflight with CORS headers", async () => {
    const { env: e } = fakeEnv(() => ({ text: "x" }));
    const res = await worker.fetch(
      new Request("http://x/v1/transcriptions", { method: "OPTIONS", headers: { origin: "https://allowed.example" } }),
      e,
    );
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://allowed.example");
  });

  it("sends a Japanese-hinted WAV to the model and returns the trimmed text", async () => {
    const { env: e, calls } = fakeEnv(() => ({ text: "  今日の天気は？ " }));
    const res = await post(e, tone(2));
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.text).toBe("今日の天気は？");
    expect(body.audio_seconds).toBe(2);
    expect(body.vad).toBe(false);
    expect(calls.length).toBe(1);
    expect(calls[0].model).toBe("@cf/openai/whisper-large-v3-turbo");
    expect(calls[0].input.language).toBe("ja");
    expect(calls[0].input.vad_filter).toBe(false);
    const wav = Uint8Array.from(atob(calls[0].input.audio as string), (c) => c.charCodeAt(0));
    expect(wav.length).toBe(44 + 64000);
    expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe("RIFF");
  });

  it("passes vad=1 through", async () => {
    const { env: e, calls } = fakeEnv(() => ({ text: "はい" }));
    const body = (await (await post(e, tone(), AUTH, "?vad=1")).json()) as any;
    expect(body.vad).toBe(true);
    expect(calls[0].input.vad_filter).toBe(true);
  });

  it("returns an empty text when the model hears nothing", async () => {
    const { env: e } = fakeEnv(() => ({ text: "" }));
    const body = (await (await post(e, tone())).json()) as any;
    expect(body.text).toBe("");
  });

  it("treats a response without a text field as a failure, not as silence", async () => {
    const { env: e, calls } = fakeEnv(() => ({ error: "changed" }));
    const res = await post(e, tone());
    expect(res.status).toBe(502);
    expect(calls.length).toBe(2);
  });

  it("rejects empty, too short, odd-length and oversized audio before calling the model", async () => {
    const { env: e, calls } = fakeEnv(() => ({ text: "x" }));
    expect((await post(e, null)).status).toBe(400);
    expect((await post(e, tone(0.1))).status).toBe(400);
    expect((await post(e, tone(1).slice(0, 31999))).status).toBe(400);
    expect((await post(e, new Uint8Array(MAX_PCM_BYTES + 2))).status).toBe(413);
    expect(calls.length).toBe(0);
  });

  it("retries once when the model fails, then succeeds", async () => {
    let n = 0;
    const { env: e, calls } = fakeEnv(() => {
      if (++n === 1) throw new Error("capacity");
      return { text: "二回目" };
    });
    const res = await post(e, tone());
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).text).toBe("二回目");
    expect(calls.length).toBe(2);
  });

  it("maps a repeated model failure to 502 without leaking details", async () => {
    const { env: e, calls } = fakeEnv(() => {
      throw new Error("capacity");
    });
    const res = await post(e, tone());
    expect(res.status).toBe(502);
    expect(JSON.stringify(await res.json())).not.toContain("capacity");
    expect(calls.length).toBe(2);
  });

  it("never writes the provider message to the log", async () => {
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => void lines.push(args.join(" "));
    try {
      const { env: e } = fakeEnv(() => {
        throw new Error("5001: failed on transcript 秘密の予定");
      });
      await post(e, tone());
    } finally {
      console.log = original;
    }
    const failed = lines.filter((l) => l.includes("transcription_failed"));
    expect(failed.length).toBe(2);
    expect(failed.join("")).not.toContain("秘密");
    expect(failed.join("")).toContain("\"error_code\":\"5001\"");
  });

  it("rejects a third concurrent call with 429 and recovers afterwards", async () => {
    let unblock!: () => void;
    const gate = new Promise<void>((resolve) => (unblock = resolve));
    const { env: e, calls } = fakeEnv(async () => {
      await gate;
      return { text: "ok" };
    });
    const first = post(e, tone());
    const second = post(e, tone());
    while (calls.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
    const third = await post(e, tone());
    expect(third.status).toBe(429);
    expect(calls.length).toBe(2);
    unblock();
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    expect((await post(e, tone())).status).toBe(200);
  });

  it("only accepts POST", async () => {
    const { env: e } = fakeEnv(() => ({ text: "x" }));
    const res = await worker.fetch(new Request("http://x/v1/transcriptions", { headers: AUTH }), e);
    expect(res.status).toBe(404);
  });
});
