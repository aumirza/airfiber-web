import { createHmac } from 'node:crypto'
import type { CallAction } from '@airfiber/protocol'
import { isTwimlContent, parseTwiml } from './twiml'

export type WebhookFormat = 'json' | 'twilio'

export function signWebhookPayload(body: string, secret: string, timestamp = Math.floor(Date.now() / 1000)): string {
  const sig = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')
  return `t=${timestamp},v1=${sig}`
}

export function normalizeActionsResponse(
  raw: CallAction | CallAction[] | { actions?: CallAction[]; action?: string } | null | undefined,
): CallAction[] {
  if (!raw) return []
  if (Array.isArray(raw)) return raw
  if ('actions' in raw && Array.isArray(raw.actions)) return raw.actions
  if ('action' in raw && typeof raw.action === 'string') return [raw as CallAction]
  return []
}

/**
 * POSTs to a call control webhook (in either JSON or Twilio form-encoded format)
 * and accepts either JSON CallAction[] or TwiML XML (<Response>...</Response>) back.
 */
export async function fetchWebhookActions(
  url: string,
  payload: Record<string, unknown>,
  options: { timeoutMs?: number; secret?: string; format?: WebhookFormat } = {},
): Promise<CallAction[]> {
  const format = options.format ?? 'json'
  let body: string
  const headers: Record<string, string> = {}

  if (format === 'twilio') {
    const form = new URLSearchParams()
    for (const [k, v] of Object.entries(payload)) {
      if (v !== undefined && v !== null) form.set(k, String(v))
    }
    body = form.toString()
    headers['Content-Type'] = 'application/x-www-form-urlencoded'
  } else {
    body = JSON.stringify(payload)
    headers['Content-Type'] = 'application/json'
  }

  if (options.secret) {
    headers['X-AirFiber-Signature'] = signWebhookPayload(body, options.secret)
  }

  const response = await fetch(url, {
    method: 'POST',
    headers,
    body,
    signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
  })
  if (!response.ok) {
    throw new Error(`Webhook ${url} returned HTTP ${response.status}`)
  }

  const text = await response.text()
  if (!text.trim()) return []

  const contentType = response.headers.get('content-type')
  if (isTwimlContent(text, contentType)) {
    return parseTwiml(text)
  }
  return normalizeActionsResponse(JSON.parse(text) as CallAction | CallAction[] | { actions?: CallAction[] })
}

export function deliverStatusCallback(
  url: string | undefined,
  payload: Record<string, unknown>,
  options: { secret?: string; format?: WebhookFormat } = {},
) {
  if (!url) return
  const format = options.format ?? 'json'
  void (async () => {
    const delays = [0, 500, 2000]
    for (let attempt = 0; attempt < delays.length; attempt++) {
      if (delays[attempt] > 0) await Bun.sleep(delays[attempt])
      try {
        let body: string
        const headers: Record<string, string> = {}
        if (format === 'twilio') {
          const form = new URLSearchParams()
          for (const [k, v] of Object.entries(payload)) {
            if (v !== undefined && v !== null) form.set(k, String(v))
          }
          body = form.toString()
          headers['Content-Type'] = 'application/x-www-form-urlencoded'
        } else {
          body = JSON.stringify(payload)
          headers['Content-Type'] = 'application/json'
        }
        if (options.secret) {
          headers['X-AirFiber-Signature'] = signWebhookPayload(body, options.secret)
        }
        const res = await fetch(url, {
          method: 'POST',
          headers,
          body,
          signal: AbortSignal.timeout(4000),
        })
        if (res.ok) return
      } catch {
        /* retry up to delays.length */
      }
    }
  })()
}
