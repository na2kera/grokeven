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

/** Sends raw PCM (16 kHz s16le mono; the format is fixed server-side). Nothing is stored on the relay. */
export async function transcribe(pcm: Uint8Array, opts: { vad: boolean; signal?: AbortSignal }): Promise<Transcription> {
  const { baseUrl, deviceToken } = getSettings()
  const controller = new AbortController()
  const abort = () => controller.abort()
  // The timer covers the response body too: headers arriving must not disarm it.
  const timer = setTimeout(abort, TRANSCRIBE_TIMEOUT_MS)
  if (opts.signal?.aborted) abort()
  opts.signal?.addEventListener('abort', abort, { once: true })
  try {
    let res: Response
    try {
      res = await fetch(`${baseUrl}/v1/transcriptions?vad=${opts.vad ? '1' : '0'}`, {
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
    if (!body || typeof (body as Transcription).text !== 'string') throw new RelayError('server error: invalid response', 'server', res.status)
    return body as Transcription
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', abort)
  }
}

export function whoami() {
  return call<{ origin: string | null; user_agent: string | null; cors_allowed: boolean }>('GET', '/v1/whoami')
}
