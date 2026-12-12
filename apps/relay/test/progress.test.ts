import { env, SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { MAX_PROGRESS_UPDATES } from "../src/requests";
import { progressUrlFor } from "../src/index";

const DEVICE = { authorization: "Bearer test-device-token", "content-type": "application/json" };
let seq = 0;
const uid = () => `pr-${Date.now()}-${++seq}`;

async function create() {
  const res = await SELF.fetch("http://x/v1/requests", {
    method: "POST",
    headers: DEVICE,
    body: JSON.stringify({ conversation_id: "c1", client_request_id: uid(), text: "他のボットに聞いて" }),
  });
  expect(res.status).toBe(202);
  const body = (await res.json()) as any;
  return { id: body.request_id as string, token: body.manual_dispatch.result_token as string, dispatch: body.manual_dispatch };
}

function post(path: string, token: string | null, body: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  return SELF.fetch(`http://x${path}`, { method: "POST", headers, body: JSON.stringify(body) });
}
const progress = (token: string | null, id: string, message?: string, partial?: string | null) =>
  post("/v1/bot-progress", token, { request_id: id, ...(message !== undefined ? { message } : {}), ...(partial !== undefined ? { partial_answer: partial } : {}) });
const final = (token: string, id: string, answer: string, extra: Record<string, unknown> = {}) => post("/v1/bot-results", token, { request_id: id, answer, ...extra });
const get = async (id: string) => (await (await SELF.fetch(`http://x/v1/requests/${id}`, { headers: DEVICE })).json()) as any;
const rows = async (id: string) =>
  (await env.DB.prepare("SELECT seq, message, partial_answer FROM request_updates WHERE request_id = ? ORDER BY seq").bind(id).all()).results as any[];

// One in-flight request per owner: free the slot between tests.
beforeEach(async () => {
  await env.DB.prepare("UPDATE requests SET status='failed', error_code='abandoned' WHERE status IN ('accepted','processing','awaiting_approval','delivery_unknown')").run();
});

describe("final posts keep working as before", () => {
  it("completes with no status (the current routine) and with status final", async () => {
    const a = await create();
    expect((await final(a.token, a.id, "答え")).status).toBe(200);
    expect(await get(a.id)).toMatchObject({ status: "completed", answer: "答え", progress: null });
    const b = await create();
    expect((await final(b.token, b.id, "答え2", { status: "final" })).status).toBe(200);
    expect((await get(b.id)).status).toBe("completed");
  });

  it("rejects a status it does not know instead of guessing final", async () => {
    const a = await create();
    for (const status of ["interim", "Progress", null, 1]) {
      const res = await final(a.token, a.id, "確認中です", { status });
      expect(res.status).toBe(400);
      expect(((await res.json()) as any).error.code).toBe("invalid_status");
    }
    expect(await get(a.id)).toMatchObject({ status: "accepted", answer: null, progress: null });
  });
});

describe("POST /v1/bot-progress", () => {
  it("tells the Bot where to send interim updates", async () => {
    const a = await create();
    expect(a.dispatch.progress_url).toBe("http://example/v1/bot-progress");
    expect(a.dispatch.result_url).toBe("http://example/v1/bot-results");
  });

  it("stores an interim update: the request stays open, shows processing, and keeps the slot", async () => {
    const a = await create();
    const res = await progress(a.token, a.id, "ハッカソンマンに確認中", "いま分かるのはここまでです");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, kind: "progress", seq: 1 });
    const g = await get(a.id);
    expect(g).toMatchObject({ status: "processing", answer: null, error: null });
    expect(g.progress).toMatchObject({ seq: 1, message: "ハッカソンマンに確認中", partial_answer: "いま分かるのはここまでです" });
    expect(typeof g.progress.at).toBe("string");
    expect(JSON.stringify(g)).not.toContain("result_token_hash");
    // still the one in-flight request
    const second = await SELF.fetch("http://x/v1/requests", { method: "POST", headers: DEVICE, body: JSON.stringify({ conversation_id: "c1", client_request_id: uid(), text: "別の質問" }) });
    expect(second.status).toBe(409);
  });

  it("uses a default message when only a partial answer is sent", async () => {
    const a = await create();
    expect((await progress(a.token, a.id, undefined, "途中の答え")).status).toBe(200);
    expect((await get(a.id)).progress).toMatchObject({ message: "処理中です", partial_answer: "途中の答え" });
  });

  it("a repeat of the latest update writes nothing and keeps its number and time", async () => {
    const a = await create();
    await progress(a.token, a.id, "確認中", "途中");
    const before = (await get(a.id)).progress;
    const again = await progress(a.token, a.id, "確認中", "途中");
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ duplicate: true, seq: 1 });
    // a status-only repeat is the same snapshot too
    expect(await (await progress(a.token, a.id, "確認中")).json()).toMatchObject({ duplicate: true, seq: 1 });
    expect((await get(a.id)).progress).toEqual(before);
    expect((await rows(a.id)).length).toBe(1);
  });

  it("a later status line does not erase the partial answer; a new partial answer replaces it", async () => {
    const a = await create();
    await progress(a.token, a.id, "確認中", "最初の答え");
    await progress(a.token, a.id, "まだ確認中");
    expect((await get(a.id)).progress).toMatchObject({ seq: 2, message: "まだ確認中", partial_answer: "最初の答え" });
    await progress(a.token, a.id, "まだ確認中", "直した答え");
    expect((await get(a.id)).progress).toMatchObject({ seq: 3, partial_answer: "直した答え" });
    expect((await rows(a.id)).map((r) => r.seq)).toEqual([1, 2, 3]);
  });

  it("accepts an interim update on the results URL when it says status progress, and does not complete", async () => {
    const a = await create();
    const res = await final(a.token, a.id, "いま分かる範囲の答え", { status: "progress", message: "他のボットに確認中" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ kind: "progress", seq: 1 });
    expect(await get(a.id)).toMatchObject({ status: "processing", answer: null });
    expect((await get(a.id)).progress).toMatchObject({ message: "他のボットに確認中", partial_answer: "いま分かる範囲の答え" });
  });

  it("the progress URL refuses anything that claims to be final", async () => {
    const a = await create();
    const res = await post("/v1/bot-progress", a.token, { request_id: a.id, status: "final", answer: "最終" });
    expect(res.status).toBe(400);
    expect((await get(a.id)).status).toBe("accepted");
  });

  it("the final answer completes a request that had interim updates, and later updates are refused", async () => {
    const a = await create();
    await progress(a.token, a.id, "確認中", "途中");
    expect((await final(a.token, a.id, "最終の答え")).status).toBe(200);
    const g = await get(a.id);
    expect(g).toMatchObject({ status: "completed", answer: "最終の答え" });
    expect(g.progress.seq).toBe(1); // kept as a record
    const late = await progress(a.token, a.id, "まだ確認中");
    expect(late.status).toBe(409);
    expect(((await late.json()) as any).error.code).toBe("result_already_stored");
    // even an identical repeat is refused once the request is complete
    expect((await progress(a.token, a.id, "確認中", "途中")).status).toBe(409);
    expect((await get(a.id)).status).toBe("completed");
    expect((await rows(a.id)).length).toBe(1);
  });

  it("refuses updates for an abandoned request and never reopens it; a late final is still kept", async () => {
    const a = await create();
    await progress(a.token, a.id, "確認中");
    await SELF.fetch(`http://x/v1/requests/${a.id}/abandon`, { method: "POST", headers: DEVICE });
    const res = await progress(a.token, a.id, "まだ確認中");
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).error.code).toBe("request_not_active");
    expect(await get(a.id)).toMatchObject({ status: "failed", error: "abandoned" });
    // the slot is free for a new question, and the old final does not disturb it
    const b = await create();
    expect((await final(a.token, a.id, "遅れて届いた答え")).status).toBe(200);
    expect(await get(a.id)).toMatchObject({ status: "completed", answer: "遅れて届いた答え" });
    expect((await get(b.id)).status).toBe("accepted");
  });

  it("an update proves delivery: delivery_unknown becomes processing and the error clears", async () => {
    const a = await create();
    await env.DB.prepare("UPDATE requests SET status='delivery_unknown', error_code='dispatch_failed' WHERE id=?").bind(a.id).run();
    expect((await progress(a.token, a.id, "確認中")).status).toBe(200);
    expect(await get(a.id)).toMatchObject({ status: "processing", error: null });
  });

  it("requires the request's own unexpired token", async () => {
    const a = await create();
    expect((await progress(null, a.id, "x")).status).toBe(401);
    expect((await progress("wrong-token", a.id, "x")).status).toBe(401);
    await env.DB.prepare("UPDATE requests SET status='failed' WHERE id=?").bind(a.id).run();
    const b = await create();
    expect((await progress(a.token, b.id, "他の依頼のトークン")).status).toBe(401);
    await env.DB.prepare("UPDATE requests SET result_token_expires_at='2000-01-01T00:00:00.000Z' WHERE id=?").bind(b.id).run();
    expect((await progress(b.token, b.id, "期限切れ")).status).toBe(401);
    expect(await get(b.id)).toMatchObject({ status: "accepted", progress: null });
  });

  it("validates the fields", async () => {
    const a = await create();
    expect((await post("/v1/bot-progress", a.token, { message: "idなし" })).status).toBe(400);
    expect((await progress(a.token, a.id, "あ".repeat(501))).status).toBe(400);
    expect((await progress(a.token, a.id, "ok", "あ".repeat(20001))).status).toBe(400);
    expect((await post("/v1/bot-progress", a.token, { request_id: a.id, message: 5 })).status).toBe(400);
    expect((await post("/v1/bot-progress", a.token, { request_id: a.id, message: "x", partial_answer: 5 })).status).toBe(400);
    expect((await progress(a.token, a.id, "あ".repeat(500), "あ".repeat(20000))).status).toBe(200);
  });

  it("gives every update its own number when several arrive together, and stores a repeated one once", async () => {
    const a = await create();
    const many = await Promise.all(["一", "二", "三", "四", "五"].map((m) => progress(a.token, a.id, m)));
    expect(many.every((r) => r.status === 200)).toBe(true);
    expect((await rows(a.id)).map((r) => r.seq)).toEqual([1, 2, 3, 4, 5]);
    const same = await Promise.all(Array.from({ length: 5 }, () => progress(a.token, a.id, "同じ文")));
    expect(same.every((r) => r.status === 200)).toBe(true);
    const all = await rows(a.id);
    expect(all.filter((r) => r.message === "同じ文").length).toBe(1);
    expect(all.map((r) => r.seq)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("an update and the final arriving together end completed, whichever lands first", async () => {
    const a = await create();
    const [p, f] = await Promise.all([progress(a.token, a.id, "確認中"), final(a.token, a.id, "最終")]);
    expect(f.status).toBe(200);
    expect([200, 409]).toContain(p.status);
    expect(await get(a.id)).toMatchObject({ status: "completed", answer: "最終" });
  });

  it("never reports a repeat as over the cap, even when a newer update lands at the same moment", async () => {
    const a = await create();
    await progress(a.token, a.id, "B");
    for (let round = 0; round < 5; round++) {
      const [repeat, fresh] = await Promise.all([progress(a.token, a.id, round === 0 ? "B" : `C${round - 1}`), progress(a.token, a.id, `C${round}`)]);
      // the repeat is either still the latest (duplicate) or was overtaken and stored again; never 409
      expect(repeat.status).toBe(200);
      expect(fresh.status).toBe(200);
    }
    expect((await rows(a.id)).length).toBeLessThan(MAX_PROGRESS_UPDATES);
  });

  it("caps the number of updates but never blocks the final answer", async () => {
    const a = await create();
    for (let i = 1; i <= MAX_PROGRESS_UPDATES; i++) expect((await progress(a.token, a.id, `更新 ${i}`)).status).toBe(200);
    const over = await progress(a.token, a.id, "これ以上は入らない");
    expect(over.status).toBe(409);
    expect(((await over.json()) as any).error.code).toBe("too_many_updates");
    // a repeat of the latest one is still acknowledged
    expect((await progress(a.token, a.id, `更新 ${MAX_PROGRESS_UPDATES}`)).status).toBe(200);
    expect((await rows(a.id)).length).toBe(MAX_PROGRESS_UPDATES);
    expect((await final(a.token, a.id, "最終")).status).toBe(200);
    expect((await get(a.id)).status).toBe("completed");
  });
});

describe("progressUrlFor", () => {
  it("swaps only the last path segment, keeping a prefix and the query", () => {
    expect(progressUrlFor("https://h.example/v1/bot-results")).toBe("https://h.example/v1/bot-progress");
    expect(progressUrlFor("https://h.example/relay/v1/bot-results?key=x")).toBe("https://h.example/relay/v1/bot-progress?key=x");
    expect(progressUrlFor("https://h.example/v1/bot-results/")).toBe("https://h.example/v1/bot-progress");
  });
  it("gives none when the result URL is not the expected shape", () => {
    expect(progressUrlFor("https://h.example/hook")).toBe("");
    expect(progressUrlFor("not a url")).toBe("");
  });
});

describe("expired requests do not hold the slot", () => {
  it("a new question closes an open request whose result token has expired, and only that", async () => {
    const stale = await create();
    await progress(stale.token, stale.id, "確認中");
    // still valid: the slot is held
    const blocked = await SELF.fetch("http://x/v1/requests", { method: "POST", headers: DEVICE, body: JSON.stringify({ conversation_id: "c1", client_request_id: uid(), text: "次の質問" }) });
    expect(blocked.status).toBe(409);
    await env.DB.prepare("UPDATE requests SET result_token_expires_at='2000-01-01T00:00:00.000Z' WHERE id=?").bind(stale.id).run();
    const next = await create();
    expect(await get(stale.id)).toMatchObject({ status: "failed", error: "expired" });
    expect((await get(next.id)).status).toBe("accepted");
    // the expired token cannot complete the old request afterwards
    expect((await final(stale.token, stale.id, "遅すぎる答え")).status).toBe(401);
    expect((await get(stale.id)).status).toBe("failed");
  });

  it("a completed request with an old token is left alone", async () => {
    const done = await create();
    await final(done.token, done.id, "答え");
    await env.DB.prepare("UPDATE requests SET result_token_expires_at='2000-01-01T00:00:00.000Z' WHERE id=?").bind(done.id).run();
    await create();
    expect(await get(done.id)).toMatchObject({ status: "completed", answer: "答え" });
  });
});
