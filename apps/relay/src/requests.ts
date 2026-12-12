import type { Env } from "./env";
import { randomToken, sha256Hex } from "./crypto";

export type RequestStatus =
  | "accepted"
  | "processing"
  | "awaiting_approval"
  | "completed"
  | "failed"
  | "delivery_unknown";

export const ACTIVE_STATUSES: RequestStatus[] = ["accepted", "processing", "awaiting_approval", "delivery_unknown"];

export interface RequestRow {
  id: string;
  owner_id: string;
  conversation_id: string;
  client_request_id: string;
  text: string;
  status: RequestStatus;
  answer: string | null;
  error_code: string | null;
  external_run_ref: string | null;
  result_token_hash: string;
  result_token_expires_at: string;
  result_received_at: string | null;
  created_at: string;
  updated_at: string;
  // Latest interim update, present when the row was read through SELECT_REQUEST (joined).
  progress_seq?: number | null;
  progress_message?: string | null;
  progress_partial?: string | null;
  progress_at?: string | null;
}

/** Statuses in which the Bot may still post interim updates. */
const PROGRESS_STATUSES = "('accepted', 'processing', 'delivery_unknown')";
export const MAX_PROGRESS_UPDATES = 50;

/** Every read of a request carries its latest interim update, so all responses have the same shape. */
const SELECT_REQUEST = `SELECT r.*, u.seq AS progress_seq, u.message AS progress_message,
    u.partial_answer AS progress_partial, u.created_at AS progress_at
  FROM requests r
  LEFT JOIN request_updates u
    ON u.request_id = r.id AND u.seq = (SELECT MAX(seq) FROM request_updates WHERE request_id = r.id)`;

export function toPublic(r: RequestRow) {
  return {
    request_id: r.id,
    conversation_id: r.conversation_id,
    client_request_id: r.client_request_id,
    text: r.text,
    status: r.status,
    answer: r.answer,
    // The latest interim update from the Bot, or null. `seq` grows by one per update; `at` is when the relay
    // accepted it. It stays after completion as a record; `answer` is always the final answer only.
    progress:
      r.progress_seq != null
        ? { seq: r.progress_seq, message: r.progress_message ?? "", partial_answer: r.progress_partial ?? null, at: r.progress_at ?? null }
        : null,
    error: r.error_code,
    result_token_expires_at: r.result_token_expires_at,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

export async function findByClientRequestId(env: Env, ownerId: string, clientRequestId: string) {
  return env.DB.prepare(`${SELECT_REQUEST} WHERE r.owner_id = ? AND r.client_request_id = ?`)
    .bind(ownerId, clientRequestId)
    .first<RequestRow>();
}

export async function findById(env: Env, ownerId: string, id: string) {
  return env.DB.prepare(`${SELECT_REQUEST} WHERE r.owner_id = ? AND r.id = ?`).bind(ownerId, id).first<RequestRow>();
}

export type CreateOutcome =
  | { kind: "created"; row: RequestRow; resultToken: string }
  | { kind: "existing"; row: RequestRow }
  | { kind: "in_flight" };

/**
 * Insert a new request. Both the idempotency key (owner_id, client_request_id) and the
 * one-in-flight limit are UNIQUE constraints, so concurrent inserts cannot bypass them.
 */
export async function createRequest(
  env: Env,
  ownerId: string,
  input: { conversationId: string; clientRequestId: string; text: string },
  retried = false,
): Promise<CreateOutcome> {
  const now = new Date();
  const ttl = Number(env.RESULT_TOKEN_TTL_SECONDS || "1800");
  const id = crypto.randomUUID();
  const resultToken = randomToken();
  const row: RequestRow = {
    id,
    owner_id: ownerId,
    conversation_id: input.conversationId,
    client_request_id: input.clientRequestId,
    text: input.text,
    status: "accepted",
    answer: null,
    error_code: null,
    external_run_ref: null,
    result_token_hash: await sha256Hex(resultToken),
    result_token_expires_at: new Date(now.getTime() + ttl * 1000).toISOString(),
    result_received_at: null,
    created_at: now.toISOString(),
    updated_at: now.toISOString(),
  };
  try {
    await env.DB.prepare(
      `INSERT INTO requests (id, owner_id, conversation_id, client_request_id, text, status, answer, error_code,
         external_run_ref, result_token_hash, result_token_expires_at, result_received_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, NULL, ?, ?)`,
    )
      .bind(
        row.id,
        row.owner_id,
        row.conversation_id,
        row.client_request_id,
        row.text,
        row.status,
        row.result_token_hash,
        row.result_token_expires_at,
        row.created_at,
        row.updated_at,
      )
      .run();
    return { kind: "created", row, resultToken };
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    const existing = await findByClientRequestId(env, ownerId, input.clientRequestId);
    if (existing) return { kind: "existing", row: existing };
    // The slot is taken. If it is held by a request whose result token has expired, no answer can ever be
    // stored for it any more: close it and try once more, instead of blocking until someone abandons it by hand.
    if (!retried && (await expireStale(env, ownerId)) > 0) return createRequest(env, ownerId, input, true);
    return { kind: "in_flight" };
  }
}

/** Marks open requests with an expired result token as failed ("expired"). Returns how many were closed. */
export async function expireStale(env: Env, ownerId: string): Promise<number> {
  const placeholders = ACTIVE_STATUSES.map(() => "?").join(",");
  const nowIso = new Date().toISOString();
  const res = await env.DB.prepare(
    `UPDATE requests SET status = 'failed', error_code = 'expired', updated_at = ?
     WHERE owner_id = ? AND result_received_at IS NULL AND result_token_expires_at <= ? AND status IN (${placeholders})`,
  )
    .bind(nowIso, ownerId, nowIso, ...ACTIVE_STATUSES)
    .run();
  return res.meta.changes;
}

function isUniqueViolation(e: unknown): boolean {
  const msg = (e as Error)?.message ?? "";
  return /UNIQUE constraint failed/i.test(msg);
}

/** Record the dispatch outcome without touching a request that has already received its result. */
export async function markDispatched(env: Env, id: string, externalRunRef: string | null) {
  await env.DB.prepare("UPDATE requests SET external_run_ref = ?, updated_at = ? WHERE id = ? AND external_run_ref IS NULL")
    .bind(externalRunRef, new Date().toISOString(), id)
    .run();
}

export async function markDispatchFailed(env: Env, id: string, delivered: "no" | "unknown") {
  const status: RequestStatus = delivered === "no" ? "failed" : "delivery_unknown";
  await env.DB.prepare(
    "UPDATE requests SET status = ?, error_code = 'dispatch_failed', updated_at = ? WHERE id = ? AND result_received_at IS NULL AND status = 'accepted'",
  )
    .bind(status, new Date().toISOString(), id)
    .run();
}

/** Operator gives up waiting. Frees the in-flight slot; a late result can still be stored. */
export async function abandon(env: Env, ownerId: string, id: string): Promise<RequestRow | null> {
  const placeholders = ACTIVE_STATUSES.map(() => "?").join(",");
  await env.DB.prepare(
    `UPDATE requests SET status = 'failed', error_code = 'abandoned', updated_at = ? WHERE owner_id = ? AND id = ? AND status IN (${placeholders})`,
  )
    .bind(new Date().toISOString(), ownerId, id, ...ACTIVE_STATUSES)
    .run();
  return findById(env, ownerId, id);
}

export type ResultOutcome = "stored" | "duplicate" | "conflict" | "unauthorized";

/**
 * Store a Bot result. Auth is the per-request token (never the request_id alone).
 * - token must hash to the row's result_token_hash and be unexpired (checked first, and again in the UPDATE)
 * - first delivery stores the answer and completes the request (also for an abandoned request: late answers are kept)
 * - same answer again -> "duplicate" (no change); different answer -> "conflict" (rejected)
 */
export async function storeResult(env: Env, token: string, requestId: string, answer: string): Promise<ResultOutcome> {
  const hash = await sha256Hex(token);
  const nowIso = new Date().toISOString();
  const row = await env.DB.prepare("SELECT * FROM requests WHERE id = ? AND result_token_hash = ?")
    .bind(requestId, hash)
    .first<RequestRow>();
  if (!row) return "unauthorized";
  if (row.result_token_expires_at <= nowIso) return "unauthorized";
  if (row.result_received_at) return row.answer === answer ? "duplicate" : "conflict";

  const res = await env.DB.prepare(
    `UPDATE requests SET answer = ?, status = 'completed', error_code = NULL, result_received_at = ?, updated_at = ?
     WHERE id = ? AND result_token_hash = ? AND result_received_at IS NULL AND result_token_expires_at > ?`,
  )
    .bind(answer, nowIso, nowIso, requestId, hash, nowIso)
    .run();
  if (res.meta.changes === 1) return "stored";
  // Lost a race with another delivery, or expired between the check and the update.
  const again = await env.DB.prepare("SELECT answer, result_received_at FROM requests WHERE id = ?")
    .bind(requestId)
    .first<{ answer: string | null; result_received_at: string | null }>();
  if (!again?.result_received_at) return "unauthorized";
  return again.answer === answer ? "duplicate" : "conflict";
}

export type ProgressOutcome = "stored" | "duplicate" | "unauthorized" | "completed" | "not_active" | "limit";

/**
 * Store an interim update from the Bot. Same auth as the final result: the per-request token.
 *
 * Everything that decides whether the row may be written (token, expiry, no final answer yet, an active status,
 * the cap, not a repeat of the latest update) and the sequence number are evaluated inside ONE INSERT ... SELECT,
 * so two posts arriving together cannot both pass a check or take the same number. The status change rides in
 * the same batch and only applies to a request that is still open, so it can never reopen a finished one.
 *
 * - `message` replaces the previous status line; `partialAnswer` replaces the previous partial answer, or is
 *   carried forward when null (a later "still checking" must not erase what was already answered).
 * - A repeat of the latest update (the routine retries once on failure) writes nothing and reports "duplicate".
 * - A first update also proves the webhook was delivered: delivery_unknown becomes processing and its error clears.
 */
export async function storeProgress(
  env: Env,
  token: string,
  requestId: string,
  message: string,
  partialAnswer: string | null,
): Promise<{ outcome: ProgressOutcome; seq: number | null }> {
  const hash = await sha256Hex(token);
  const nowIso = new Date().toISOString();
  const updateId = crypto.randomUUID();
  const latest = "(SELECT MAX(seq) FROM request_updates WHERE request_id = r.id)";
  const insert = env.DB.prepare(
    `INSERT INTO request_updates (id, request_id, seq, message, partial_answer, created_at)
     SELECT ?1, r.id, COALESCE(${latest}, 0) + 1, ?2,
            COALESCE(?3, (SELECT partial_answer FROM request_updates WHERE request_id = r.id AND seq = ${latest})),
            ?4
     FROM requests r
     WHERE r.id = ?5 AND r.result_token_hash = ?6 AND r.result_token_expires_at > ?4
       AND r.result_received_at IS NULL
       AND r.status IN ${PROGRESS_STATUSES}
       AND (SELECT COUNT(*) FROM request_updates WHERE request_id = r.id) < ?7
       AND NOT EXISTS (
         SELECT 1 FROM request_updates l
         WHERE l.request_id = r.id AND l.seq = ${latest}
           AND l.message = ?2 AND (?3 IS NULL OR l.partial_answer IS ?3)
       )`,
  ).bind(updateId, message, partialAnswer, nowIso, requestId, hash, MAX_PROGRESS_UPDATES);
  const markProcessing = env.DB.prepare(
    `UPDATE requests SET status = 'processing', error_code = NULL, updated_at = ?1
     WHERE id = ?2 AND result_token_hash = ?3 AND result_received_at IS NULL
       AND status IN ('accepted', 'delivery_unknown')
       AND EXISTS (SELECT 1 FROM request_updates WHERE id = ?4)`,
  ).bind(nowIso, requestId, hash, updateId);
  // Read back in the SAME batch: the outcome is then judged from the state this post saw, not from whatever
  // another post left a moment later (a repeat must not be reported as "limit" because a newer update landed).
  const readRequest = env.DB.prepare("SELECT status, result_received_at, result_token_expires_at FROM requests WHERE id = ?1 AND result_token_hash = ?2").bind(requestId, hash);
  const readLatest = env.DB.prepare(
    `SELECT seq, message, partial_answer, (SELECT COUNT(*) FROM request_updates WHERE request_id = ?1) AS total
     FROM request_updates WHERE request_id = ?1 ORDER BY seq DESC LIMIT 1`,
  ).bind(requestId);
  const [inserted, , reqResult, latestResult] = await env.DB.batch([insert, markProcessing, readRequest, readLatest]);
  const req = (reqResult.results[0] ?? null) as Pick<RequestRow, "status" | "result_received_at" | "result_token_expires_at"> | null;
  const last = (latestResult.results[0] ?? null) as { seq: number; message: string; partial_answer: string | null; total: number } | null;

  // Inside one batch nothing else can write in between, so after a successful insert the latest row is ours.
  if (inserted.meta.changes === 1) return { outcome: "stored", seq: last?.seq ?? null };
  // Nothing was written: say why, in the same order the conditions are meant to be read.
  if (!req || req.result_token_expires_at <= nowIso) return { outcome: "unauthorized", seq: null };
  if (req.result_received_at) return { outcome: "completed", seq: null };
  if (!["accepted", "processing", "delivery_unknown"].includes(req.status)) return { outcome: "not_active", seq: null };
  if (last && last.message === message && (partialAnswer === null || last.partial_answer === partialAnswer)) {
    return { outcome: "duplicate", seq: last.seq };
  }
  return { outcome: "limit", seq: last?.seq ?? null };
}
