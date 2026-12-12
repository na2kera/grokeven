import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/env";
import { CANDIDATES, runCandidates, type Candidate, type Shared } from "../src/compare";
import { createLimiter } from "../src/transcribe";

const AUTH = { authorization: "Bearer test-device-token", "content-type": "application/octet-stream" };

function tone(seconds = 1): Uint8Array {
  const samples = Math.floor(16000 * seconds);
  const out = new Uint8Array(samples * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < samples; i++) view.setInt16(i * 2, Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 16000)), true);
  return out;
}

interface Call {
  model: string;
  input: any;
}

/** Fake Workers AI: answers each model in its own response shape. The real models are never called from tests. */
function fakeEnv(override: (call: Call) => unknown = () => undefined): { env: Env; calls: Call[] } {
  const calls: Call[] = [];
  const AI = {
    run: async (model: string, input: any) => {
      const call = { model, input };
      calls.push(call);
      const custom = await override(call);
      if (custom !== undefined) return custom;
      if (model === "@cf/deepgram/nova-3") return { results: { channels: [{ alternatives: [{ transcript: "ノヴァの結果" }] }] } };
      if (model === "@cf/openai/whisper") return { text: "旧モデルの結果" };
      return { text: input.initial_prompt ? " ヒントありの結果 " : input.vad_filter ? "無音除去ありの結果" : "無音除去なしの結果" };
    },
  } as unknown as Ai;
  return { env: { ...(env as unknown as Env), AI }, calls };
}

function post(e: Env, body: BodyInit | null, headers: Record<string, string> = AUTH, query = "") {
  return worker.fetch(new Request(`http://x/v1/transcriptions/compare${query}`, { method: "POST", headers, body }), e);
}

describe("POST /v1/transcriptions/compare", () => {
  it("requires the device token and answers the preflight", async () => {
    const { env: e, calls } = fakeEnv();
    expect((await post(e, tone(), { "content-type": "application/octet-stream" })).status).toBe(401);
    expect((await post(e, tone(), { authorization: "Bearer nope" })).status).toBe(401);
    expect(calls.length).toBe(0);
    const pre = await worker.fetch(
      new Request("http://x/v1/transcriptions/compare", { method: "OPTIONS", headers: { origin: "https://allowed.example" } }),
      e,
    );
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe("https://allowed.example");
  });

  it("runs every candidate on the same audio, each with its own input shape, one after another", async () => {
    const { env: e, calls } = fakeEnv();
    const res = await post(e, tone(2));
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.audio_seconds).toBe(2);
    expect(body.order).toBe("sequential");
    expect(body.retries).toBe(0);
    expect(body.pricing.as_of).toBe("2026-12-12");
    expect(body.rows.map((r: any) => r.id)).toEqual(["turbo-vad", "turbo", "turbo-hint", "whisper", "nova-3"]);
    expect(body.rows.map((r: any) => r.text)).toEqual(["無音除去ありの結果", "無音除去なしの結果", "ヒントありの結果", "旧モデルの結果", "ノヴァの結果"]);
    expect(body.rows.every((r: any) => r.error === null && typeof r.elapsed_ms === "number")).toBe(true);
    expect(body.audio_bytes).toBe(64000);
    expect(body.rows.map((r: any) => r.usd_per_minute)).toEqual([0.000513, 0.000513, 0.000513, 0.000453, 0.0052]);

    expect(calls.map((c) => c.model)).toEqual(CANDIDATES.map((c) => c.model));
    const [vad, plain, hint, old, nova] = calls;
    expect(vad.input).toMatchObject({ language: "ja", vad_filter: true });
    expect(vad.input.initial_prompt).toBeUndefined();
    expect(plain.input.vad_filter).toBe(false);
    // the hint differs from the production setting in exactly one variable
    expect(hint.input).toMatchObject({ language: "ja", vad_filter: true });
    expect(hint.input.initial_prompt).toBe(body.hint);
    // one base64 WAV shared by the three turbo calls
    expect(vad.input.audio).toBe(plain.input.audio);
    expect(atob(vad.input.audio).slice(0, 4)).toBe("RIFF");
    // older Whisper takes the WAV as a byte array
    expect(Array.isArray(old.input.audio)).toBe(true);
    expect(old.input.audio.length).toBe(44 + 64000);
    expect(String.fromCharCode(...old.input.audio.slice(0, 4))).toBe("RIFF");
    // Nova-3 takes a stream plus content type
    expect(nova.input.audio.contentType).toBe("audio/wav");
    expect(nova.input.language).toBe("ja");
    expect((await new Response(nova.input.audio.body).arrayBuffer()).byteLength).toBe(44 + 64000);
  });

  it("estimates cost from the audio length and each model's list price", async () => {
    const { env: e } = fakeEnv();
    const rows = ((await (await post(e, tone(30))).json()) as any).rows;
    const usd = Object.fromEntries(rows.map((r: any) => [r.id, r.usd]));
    expect(usd["turbo-vad"]).toBeCloseTo(0.0002565, 7);
    expect(usd.whisper).toBeCloseTo(0.0002265, 7);
    expect(usd["nova-3"]).toBeCloseTo(0.0026, 7);
  });

  it("keeps the other results when one model fails, and never leaks the provider message", async () => {
    const { env: e } = fakeEnv((c) => {
      if (c.model === "@cf/deepgram/nova-3") throw new Error("3040: capacity exceeded for 秘密の文");
      return undefined;
    });
    const res = await post(e, tone());
    expect(res.status).toBe(200);
    const rows = ((await res.json()) as any).rows;
    const nova = rows.find((r: any) => r.id === "nova-3");
    expect(nova.text).toBeNull();
    expect(nova.error).toBe("Error 3040");
    expect(JSON.stringify(rows)).not.toContain("秘密");
    expect(rows.filter((r: any) => r.error === null).length).toBe(4);
  });

  it("reports an unexpected response shape as an error, not as silence", async () => {
    const { env: e } = fakeEnv((c) => (c.model === "@cf/deepgram/nova-3" || c.model === "@cf/openai/whisper" ? { something: "else" } : undefined));
    const rows = ((await (await post(e, tone())).json()) as any).rows;
    expect(rows.find((r: any) => r.id === "nova-3")).toMatchObject({ text: null, error: "ShapeError" });
    expect(rows.find((r: any) => r.id === "whisper")).toMatchObject({ text: null, error: "ShapeError" });
  });

  it("treats a response without a text field as a shape error for every setting, VAD included", async () => {
    const { env: e } = fakeEnv((c) => (c.model.includes("turbo") ? { error: "something else" } : undefined));
    const rows = ((await (await post(e, tone())).json()) as any).rows;
    expect(rows.find((r: any) => r.id === "turbo-vad")).toMatchObject({ text: null, error: "ShapeError", keys: ["error"] });
    expect(rows.find((r: any) => r.id === "turbo")).toMatchObject({ text: null, error: "ShapeError" });
  });

  it("keeps an empty transcript as a result and reports the response keys", async () => {
    const { env: e } = fakeEnv((c) => (c.model.includes("turbo") ? { text: "", transcription_info: {} } : undefined));
    const rows = ((await (await post(e, tone())).json()) as any).rows;
    expect(rows.find((r: any) => r.id === "turbo-vad")).toMatchObject({ text: "", error: null, keys: ["text", "transcription_info"], usage: null });
  });

  it("passes through only the numeric usage fields a model reports", async () => {
    const { env: e } = fakeEnv((c) => (c.model.includes("turbo") ? { text: "はい", usage: { audio_seconds: 2, note: "秘密" } } : undefined));
    const rows = ((await (await post(e, tone())).json()) as any).rows;
    expect(rows.find((r: any) => r.id === "turbo").usage).toEqual({ audio_seconds: 2 });
    expect(rows.find((r: any) => r.id === "whisper").usage).toBeNull();
  });

  it("can run a subset with ?only=", async () => {
    const { env: e, calls } = fakeEnv();
    const rows = ((await (await post(e, tone(), AUTH, "?only=nova-3,turbo-vad")).json()) as any).rows;
    expect(rows.map((r: any) => r.id)).toEqual(["turbo-vad", "nova-3"]);
    expect(calls.length).toBe(2);
    expect((await post(e, tone(), AUTH, "?only=unknown")).status).toBe(400);
  });

  it("validates the audio before calling any model", async () => {
    const { env: e, calls } = fakeEnv();
    expect((await post(e, null)).status).toBe(400);
    expect((await post(e, tone(0.1))).status).toBe(400);
    expect((await post(e, tone(1).slice(0, 31999))).status).toBe(400);
    expect(calls.length).toBe(0);
    expect((await worker.fetch(new Request("http://x/v1/transcriptions/compare", { headers: AUTH }), e)).status).toBe(404);
  });
});

describe("runCandidates", () => {
  const shared: Shared = { wav: new Uint8Array(44), wavBase64: () => "" };
  const candidate = (id: string, run: () => Promise<unknown>): Candidate => ({
    id, label: id, model: `m/${id}`, usdPerMinute: 0.001, run, read: (raw) => (raw as any)?.text,
  });
  const never = () => new Promise<unknown>(() => {});

  it("does not start the next model while an abandoned one may still be running", async () => {
    let thirdStarted = false;
    const rows = await runCandidates(
      {} as Env,
      [
        candidate("a", async () => ({ text: "ok" })),
        candidate("b", never),
        candidate("c", async () => {
          thirdStarted = true;
          return { text: "late" };
        }),
      ],
      shared,
      1,
      { candidateDeadlineMs: 30, totalBudgetMs: 5000 },
    );
    expect(rows.map((r) => [r.id, r.text, r.error])).toEqual([
      ["a", "ok", null],
      ["b", null, "timeout"],
      ["c", null, "not_run_after_timeout"],
    ]);
    expect(thirdStarted).toBe(false);
  });

  it("stops starting models when the time budget is nearly used up, and still returns every row", async () => {
    const slow = () => new Promise<unknown>((resolve) => setTimeout(() => resolve({ text: "slow" }), 60));
    const rows = await runCandidates({} as Env, [candidate("a", slow), candidate("b", slow), candidate("c", slow)], shared, 1, {
      candidateDeadlineMs: 1000,
      totalBudgetMs: 2050,
    });
    expect(rows.length).toBe(3);
    expect(rows[0]).toMatchObject({ text: "slow", error: null });
    // 2050 ms budget, 60 ms used: less than the 2000 ms reserve remains for the second model
    expect(rows[1]).toMatchObject({ text: null, error: "not_run_time_budget" });
    expect(rows[2].error).toBe("not_run_time_budget");
  });
});

describe("limiter weight", () => {
  it("counts a comparison as one concurrent request but as many window slots as its model calls", () => {
    const l = createLimiter({ maxConcurrent: 2, maxPerWindow: 12, windowMs: 1000, now: () => 0 });
    l.acquire(5)!();
    l.acquire(5)!();
    expect(l.acquire(5)).toBeNull(); // 10 used, 5 more would exceed 12
    expect(l.acquire(2)).toBeTruthy();
    expect(l.acquire(1)).toBeNull();
  });
});
