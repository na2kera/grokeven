import type { Env } from "../env";

/**
 * Bot connection adapter. Keeps the relay independent from how the master Bot is reached,
 * so the connection method can change without touching the API or the G2 UI.
 */
export interface DispatchInput {
  requestId: string;
  text: string;
  resultUrl: string;
  /** Where interim updates go (same host and token as resultUrl). */
  progressUrl: string;
  resultToken: string;
}

export interface DispatchOutcome {
  /** "sent" = the Bot side accepted delivery; "manual" = nothing sent, operator sends by hand. */
  kind: "sent" | "manual";
  externalRunRef?: string;
}

/** delivered = "no": the request certainly never reached the Bot. "unknown": it may have. */
export class DispatchError extends Error {
  constructor(
    message: string,
    public readonly delivered: "no" | "unknown",
  ) {
    super(message);
  }
}

export interface BotAdapter {
  dispatch(input: DispatchInput): Promise<DispatchOutcome>;
}

export function createBotAdapter(env: Env): BotAdapter {
  switch (env.BOT_ADAPTER) {
    case "routine-webhook":
      return new RoutineWebhookAdapter(env);
    case "manual":
      return new ManualAdapter();
    default:
      throw new DispatchError(`unknown BOT_ADAPTER: ${String(env.BOT_ADAPTER)}`, "no");
  }
}

class ManualAdapter implements BotAdapter {
  async dispatch(): Promise<DispatchOutcome> {
    return { kind: "manual" };
  }
}

/**
 * Posts to a Grok Bot routine webhook URL.
 * The auth scheme was verified in Phase 0 (docs/phase0-report.md): the key goes in the Authorization header.
 * The secret goes in ROUTINE_WEBHOOK_AUTH_HEADER (default "Authorization", sent as "Bearer <secret>").
 * Payload is what the routine was instructed to read: { text, request_id, result_url, result_token }, plus
 * progress_url for interim updates (a routine that does not know it simply ignores the field).
 */
class RoutineWebhookAdapter implements BotAdapter {
  constructor(private env: Env) {}

  async dispatch(input: DispatchInput): Promise<DispatchOutcome> {
    const url = this.env.ROUTINE_WEBHOOK_URL;
    if (!url) throw new DispatchError("ROUTINE_WEBHOOK_URL is not set", "no");
    const headers: Record<string, string> = { "content-type": "application/json" };
    Object.assign(headers, webhookAuthHeaders(this.env));
    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          text: input.text,
          request_id: input.requestId,
          result_url: input.resultUrl,
          progress_url: input.progressUrl,
          result_token: input.resultToken,
        }),
      });
    } catch (e) {
      // Connection-level failure: cannot tell whether the request body was received.
      // Only the error class: a runtime fetch message is not guaranteed to leave out the URL, and the URL is a secret.
      throw new DispatchError(`routine webhook fetch failed (${e instanceof Error ? e.name : "unknown"})`, "unknown");
    }
    if (res.status >= 200 && res.status < 300) {
      return { kind: "sent", externalRunRef: res.headers.get("x-request-id") ?? undefined };
    }
    // 4xx: rejected before running. 5xx: may or may not have been accepted.
    throw new DispatchError(`routine webhook responded ${res.status}`, res.status < 500 ? "no" : "unknown");
  }
}

export function webhookAuthHeaders(env: Pick<Env, "ROUTINE_WEBHOOK_SECRET" | "ROUTINE_WEBHOOK_AUTH_HEADER">): Record<string, string> {
  const secret = env.ROUTINE_WEBHOOK_SECRET;
  if (!secret) return {};
  const name = (env.ROUTINE_WEBHOOK_AUTH_HEADER || "Authorization").split(":")[0].trim();
  const value = name.toLowerCase() === "authorization" && !/^bearer\s/i.test(secret) ? `Bearer ${secret}` : secret;
  return { [name]: value };
}
