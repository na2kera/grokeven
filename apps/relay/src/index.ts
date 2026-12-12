import type { Env } from "./env";
import { bearer, corsHeaders, error, json, readJson, withHeaders } from "./http";
import { timingSafeEqual } from "./crypto";
import { createBotAdapter, DispatchError } from "./bot/adapter";
import { handleTranscription } from "./transcribe";
import { handleComparison } from "./compare";
import { abandon, createRequest, findById, markDispatched, markDispatchFailed, storeProgress, storeResult, toPublic } from "./requests";

const MAX_TEXT_LENGTH = 2000;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "GET" && path === "/healthz") return json({ ok: true });

    // Bot -> relay result delivery. Auth: per-request token, never request_id alone. No CORS: not called from a browser.
    if (request.method === "POST" && path === "/v1/bot-results") return handleBotPost(request, env, "results");
    if (request.method === "POST" && path === "/v1/bot-progress") return handleBotPost(request, env, "progress");

    // Client (G2 app / PC) endpoints. Auth: device token. CORS for the WebView origin.
    const cors = corsHeaders(request, env.ALLOWED_ORIGINS);
    if (path === "/v1/whoami" || path === "/v1/transcriptions" || path === "/v1/transcriptions/compare" || path.startsWith("/v1/requests")) {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
      const unauthorized = requireDevice(request, env);
      if (unauthorized) return withHeaders(unauthorized, cors);
    }
    // Speech-to-text for the G2 app. Device token required (above): the model call consumes the account's AI quota.
    if (path === "/v1/transcriptions") return withHeaders(await handleTranscription(request, env), cors);
    // Experiment: the same audio through several model configurations, for the accuracy / cost comparison.
    if (path === "/v1/transcriptions/compare") return withHeaders(await handleComparison(request, env), cors);
    // Diagnostic: lets the G2 app discover what Origin / User-Agent the WebView sends (no secrets involved).
    if (request.method === "GET" && path === "/v1/whoami") {
      return withHeaders(
        json({ origin: request.headers.get("origin"), user_agent: request.headers.get("user-agent"), cors_allowed: Boolean(cors["access-control-allow-origin"]) }),
        cors,
      );
    }
    const m = /^\/v1\/requests(?:\/([^/]+))?(?:\/(abandon))?$/.exec(path);
    if (m) {
      const res = await handleClient(request, env, m[1] ? decodeURIComponent(m[1]) : null, m[2] === "abandon");
      return withHeaders(res, cors);
    }

    return error(404, "not_found");
  },
} satisfies ExportedHandler<Env>;

function requireDevice(request: Request, env: Env): Response | null {
  const token = bearer(request);
  if (!env.DEVICE_TOKEN || !token || !timingSafeEqual(token, env.DEVICE_TOKEN)) return error(401, "unauthorized");
  return null;
}

async function handleClient(request: Request, env: Env, id: string | null, isAbandon: boolean): Promise<Response> {
  if (request.method === "POST" && !id) return handleCreateRequest(request, env);
  if (request.method === "GET" && id && !isAbandon) return handleGetRequest(env, id);
  if (request.method === "POST" && id && isAbandon) return handleAbandon(env, id);
  return error(404, "not_found");
}

interface CreateBody {
  conversation_id?: unknown;
  client_request_id?: unknown;
  text?: unknown;
}

async function handleCreateRequest(request: Request, env: Env): Promise<Response> {
  const body = await readJson<CreateBody>(request);
  if (!body) return error(400, "invalid_json");
  const conversationId = typeof body.conversation_id === "string" ? body.conversation_id.trim() : "";
  const clientRequestId = typeof body.client_request_id === "string" ? body.client_request_id.trim() : "";
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!conversationId || !clientRequestId || !text) return error(400, "missing_field");
  if (text.length > MAX_TEXT_LENGTH) return error(400, "text_too_long");

  const ownerId = env.OWNER_ID;
  const created = await createRequest(env, ownerId, { conversationId, clientRequestId, text });
  // Idempotency: same client_request_id -> existing request, no new dispatch.
  if (created.kind === "existing") return json(toPublic(created.row), 200);
  // MVP: one in-flight request per owner (enforced by the DB).
  if (created.kind === "in_flight") return error(409, "request_in_flight");
  const { row, resultToken } = created;

  try {
    const outcome = await createBotAdapter(env).dispatch({
      requestId: row.id,
      text: row.text,
      resultUrl: env.RESULT_URL,
      progressUrl: progressUrlFor(env.RESULT_URL),
      resultToken,
    });
    if (outcome.kind === "sent") await markDispatched(env, row.id, outcome.externalRunRef ?? null);
    const fresh = await findById(env, ownerId, row.id);
    const pub = toPublic(fresh ?? row);
    // Verification-only: in manual mode the operator hands the token to the Bot by hand.
    // Never enable BOT_ADAPTER=manual on a deployed Worker (see wrangler.jsonc env.production).
    const extra = outcome.kind === "manual" ? { manual_dispatch: { result_url: env.RESULT_URL, progress_url: progressUrlFor(env.RESULT_URL), result_token: resultToken } } : {};
    return json({ ...pub, ...extra }, 202);
  } catch (e) {
    // "no": certainly not delivered -> failed (slot freed). "unknown": may have been delivered -> delivery_unknown,
    // never retried automatically; the operator can abandon it.
    const delivered = e instanceof DispatchError ? e.delivered : "unknown";
    await markDispatchFailed(env, row.id, delivered);
    // DispatchError messages are written by the adapter and contain no secret; anything else is logged by class only.
    const reason = e instanceof DispatchError ? e.message : e instanceof Error ? e.name : "unknown";
    console.log(JSON.stringify({ event: "dispatch_failed", request_id: row.id, delivered, reason }));
    const fresh = await findById(env, ownerId, row.id);
    return json(toPublic(fresh ?? row), 202);
  }
}

async function handleGetRequest(env: Env, id: string): Promise<Response> {
  const row = await findById(env, env.OWNER_ID, id);
  if (!row) return error(404, "not_found");
  return json(toPublic(row));
}

async function handleAbandon(env: Env, id: string): Promise<Response> {
  const row = await abandon(env, env.OWNER_ID, id);
  if (!row) return error(404, "not_found");
  return json(toPublic(row));
}

interface ResultBody {
  request_id?: unknown;
  answer?: unknown;
  status?: unknown;
  message?: unknown;
  partial_answer?: unknown;
}

const MAX_PROGRESS_MESSAGE_LENGTH = 500;
const MAX_PARTIAL_ANSWER_LENGTH = 20000;
const DEFAULT_PROGRESS_MESSAGE = "処理中です";

/**
 * Bot -> relay. Two kinds of post, both authenticated by the per-request result token:
 * - final (POST /v1/bot-results, `status` absent or "final"): { request_id, answer }. Completes the request.
 * - progress (POST /v1/bot-progress, or /v1/bot-results with status "progress"): { request_id, message,
 *   partial_answer? }. Keeps the request open and shows the wearer what is happening.
 * A `status` the relay does not know is rejected rather than guessed: treating a mistyped interim post as final
 * would store "still checking" as the answer and then refuse the real one.
 */
async function handleBotPost(request: Request, env: Env, endpoint: "results" | "progress"): Promise<Response> {
  const token = bearer(request);
  if (!token) return error(401, "unauthorized");
  const body = await readJson<ResultBody>(request);
  if (!body) return error(400, "invalid_json");
  const requestId = typeof body.request_id === "string" ? body.request_id : "";
  if (!requestId) return error(400, "missing_field");

  let kind: "final" | "progress";
  if (endpoint === "progress") {
    if (body.status !== undefined && body.status !== "progress") return error(400, "invalid_status", "this URL only accepts progress updates");
    kind = "progress";
  } else if (body.status === undefined || body.status === "final") kind = "final";
  else if (body.status === "progress") kind = "progress";
  else return error(400, "invalid_status", 'status must be "final" or "progress"');

  if (kind === "progress") {
    if (body.message !== undefined && typeof body.message !== "string") return error(400, "invalid_field", "message must be a string");
    // On the results URL an interim post may carry its partial answer in "answer".
    const rawPartial = body.partial_answer ?? (endpoint === "results" ? body.answer : undefined);
    if (rawPartial !== undefined && rawPartial !== null && typeof rawPartial !== "string") return error(400, "invalid_field", "partial_answer must be a string");
    const message = (typeof body.message === "string" ? body.message.trim() : "") || DEFAULT_PROGRESS_MESSAGE;
    const partial = typeof rawPartial === "string" && rawPartial.trim() !== "" ? rawPartial : null;
    if (message.length > MAX_PROGRESS_MESSAGE_LENGTH) return error(400, "message_too_long");
    if (partial !== null && partial.length > MAX_PARTIAL_ANSWER_LENGTH) return error(400, "partial_answer_too_long");

    const { outcome, seq } = await storeProgress(env, token, requestId, message, partial);
    console.log(JSON.stringify({ event: "bot_result", kind, request_id: requestId, outcome, seq }));
    switch (outcome) {
      case "stored":
        return json({ ok: true, request_id: requestId, kind, seq }, 200);
      case "duplicate":
        return json({ ok: true, request_id: requestId, kind, seq, duplicate: true }, 200);
      case "unauthorized":
        return error(401, "unauthorized");
      case "completed":
        return error(409, "result_already_stored", "the final answer has already been stored");
      case "not_active":
        return error(409, "request_not_active", "the request was abandoned or has failed");
      case "limit":
        return error(409, "too_many_updates", "send the final answer instead");
    }
  }

  const answer = typeof body.answer === "string" ? body.answer : "";
  if (!answer) return error(400, "missing_field");
  const outcome = await storeResult(env, token, requestId, answer);
  console.log(JSON.stringify({ event: "bot_result", kind, request_id: requestId, outcome }));
  switch (outcome) {
    case "stored":
      return json({ ok: true, request_id: requestId, kind }, 200);
    case "duplicate":
      return json({ ok: true, request_id: requestId, kind, duplicate: true }, 200);
    case "conflict":
      return error(409, "result_already_stored");
    case "unauthorized":
      return error(401, "unauthorized");
  }
}

/**
 * Where the Bot posts interim updates: the result URL with its last segment swapped, so a path prefix and a
 * query survive. A result URL that does not end in /bot-results gets no progress URL (better none than a wrong one).
 */
export function progressUrlFor(resultUrl: string): string {
  try {
    const u = new URL(resultUrl);
    if (!/\/bot-results\/?$/.test(u.pathname)) return "";
    u.pathname = u.pathname.replace(/\/bot-results\/?$/, "/bot-progress");
    return u.toString();
  } catch {
    return "";
  }
}
