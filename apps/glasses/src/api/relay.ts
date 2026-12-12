import { getSettings } from '../store/settings.ts'

export type RequestStatus =
  | 'accepted'
  | 'processing'
  | 'awaiting_approval'
  | 'completed'
  | 'failed'
  | 'delivery_unknown'

export interface RelayRequest {
  request_id: string
  conversation_id: string
  client_request_id: string
  text: string
  status: RequestStatus
  answer: string | null
  error: string | null
  /**
   * The Bot's latest interim update while the request is still open (for example while it asks another bot).
   * `seq` grows by one per update. Absent on relays that predate it.
   */
  progress?: { seq: number; message: string; partial_answer: string | null; at: string | null } | null
}

export class RelayError extends Error {
  constructor(
    message: string,
    public readonly code: 'network' | 'unauthorized' | 'in_flight' | 'not_found' | 'server',
    public readonly status?: number,
  ) {
    super(message)
  }
}

const FETCH_TIMEOUT_MS = 10000

async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const { baseUrl, deviceToken } = getSettings()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  let res: Response
  try {
    res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${deviceToken}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    })
  } catch (e) {
    throw new RelayError(`network error: ${(e as Error).message}`, 'network')
  } finally {
    clearTimeout(timer)
  }
  if (res.status === 401) throw new RelayError('unauthorized', 'unauthorized', 401)
  if (res.status === 404) throw new RelayError('not found', 'not_found', 404)
  if (res.status === 409) throw new RelayError('request in flight', 'in_flight', 409)
  if (!res.ok) throw new RelayError(`server error ${res.status}`, 'server', res.status)
  return (await res.json()) as T
}

export function createRequest(input: { conversationId: string; clientRequestId: string; text: string }) {
  return call<RelayRequest>('POST', '/v1/requests', {
    conversation_id: input.conversationId,
    client_request_id: input.clientRequestId,
    text: input.text,
  })
}

export function getRequest(requestId: string) {
  return call<RelayRequest>('GET', `/v1/requests/${encodeURIComponent(requestId)}`)
}

export function abandonRequest(requestId: string) {
  return call<RelayRequest>('POST', `/v1/requests/${encodeURIComponent(requestId)}/abandon`)
}

export interface Transcription {
  text: string
  audio_seconds: number
  elapsed_ms: number
  model: string
  vad: boolean
}

const TRANSCRIBE_TIMEOUT_MS = 40000
/** Five model calls one after another; each has a 30 s deadline on the relay, but they normally take 1-3 s. */
const COMPARE_TIMEOUT_MS = 100000

/** POSTs raw PCM (16 kHz s16le mono; the format is fixed server-side) and returns the parsed JSON body. */
async function postAudio(path: string, pcm: Uint8Array, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
  const { baseUrl, deviceToken } = getSettings()
  const controller = new AbortController()
  const abort = () => controller.abort()
  // The timer covers the response body too: headers arriving must not disarm it.
  const timer = setTimeout(abort, timeoutMs)
  if (signal?.aborted) abort()
  signal?.addEventListener('abort', abort, { once: true })
  try {
    let res: Response
    try {
      res = await fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${deviceToken}`, 'content-type': 'application/octet-stream' },
        // Copy into a plain ArrayBuffer so the body is exactly these bytes.
        body: pcm.slice().buffer,
        signal: controller.signal,
      })
    } catch (e) {
      throw new RelayError(`network error: ${(e as Error).message}`, 'network')
    }
    if (res.status === 401) throw new RelayError('unauthorized', 'unauthorized', 401)
    let body: unknown
    try {
      body = await res.json()
    } catch (e) {
      if (controller.signal.aborted) throw new RelayError(`network error: ${(e as Error).message}`, 'network')
      body = null
    }
    if (!res.ok) {
      const code = (body as { error?: { code?: string } } | null)?.error?.code ?? ''
      throw new RelayError(`server error ${res.status}${code ? ` ${code}` : ''}`, 'server', res.status)
    }
    if (!body || typeof body !== 'object') throw new RelayError('server error: invalid response', 'server', res.status)
    return body
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}

/** Speech-to-text for a question. Nothing is stored on the relay. */
export async function transcribe(pcm: Uint8Array, opts: { vad: boolean; signal?: AbortSignal }): Promise<Transcription> {
  const body = await postAudio(`/v1/transcriptions?vad=${opts.vad ? '1' : '0'}`, pcm, TRANSCRIBE_TIMEOUT_MS, opts.signal)
  if (typeof (body as Transcription).text !== 'string') throw new RelayError('server error: invalid response', 'server')
  return body as Transcription
}

export interface ComparisonRow {
  id: string
  label: string
  model: string
  note: string | null
  /** null when that model failed */
  text: string | null
  elapsed_ms: number
  /** list price per audio minute used for `usd` */
  usd_per_minute: number
  /** audio length x list price: an estimate, not the billed amount */
  usd: number
  error: string | null
  /** top-level key names of the model response */
  keys: string[] | null
  /** the usage numbers the model reported (e.g. neurons), when it reports any */
  usage: Record<string, number> | null
}

export interface Comparison {
  audio_seconds: number
  audio_bytes: number
  order: string
  retries: number
  hint: string
  pricing: { source: string; as_of: string }
  rows: ComparisonRow[]
}

/** Experiment: the same recording through several model configurations. Nothing is stored on the relay. */
export async function compareTranscriptions(pcm: Uint8Array, opts: { signal?: AbortSignal } = {}): Promise<Comparison> {
  const body = await postAudio('/v1/transcriptions/compare', pcm, COMPARE_TIMEOUT_MS, opts.signal)
  if (!Array.isArray((body as Comparison).rows)) throw new RelayError('server error: invalid response', 'server')
  return body as Comparison
}

export function whoami() {
  return call<{ origin: string | null; user_agent: string | null; cors_allowed: boolean }>('GET', '/v1/whoami')
}
