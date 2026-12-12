/**
 * Drop-in custom HTTP client that points the official `twilio` Node.js SDK
 * at your local `airfiber-web` voice-api container instead of `https://api.twilio.com`.
 *
 * Install in your app:
 *   npm install twilio   # or: bun add twilio
 *
 * Usage:
 *   import twilio from 'twilio'
 *   import { LocalTwilioHttpClient } from './twilio-node-client'
 *
 *   const client = twilio('AC_LOCAL', process.env.API_TOKEN || 'local', {
 *     httpClient: new LocalTwilioHttpClient('http://192.168.29.100:8089'),
 *   })
 *
 *   const call = await client.calls.create({
 *     to: '+919876543210',
 *     from: '+911234567890',
 *     twiml: '<Response><Connect><Stream url="ws://192.168.29.100:3000/stream" /></Connect></Response>',
 *   })
 */

export interface TwilioRequestOptions {
  method: string
  uri: string
  username?: string
  password?: string
  headers?: Record<string, string>
  params?: Record<string, string>
  data?: Record<string, unknown> | string
}

export class LocalTwilioHttpClient {
  private readonly base: URL

  constructor(baseUrl: string, private readonly timeoutMs = 15_000) {
    this.base = new URL(baseUrl)
  }

  async request(opts: TwilioRequestOptions) {
    const target = new URL(opts.uri)
    target.protocol = this.base.protocol
    target.host = this.base.host

    if (opts.params) {
      for (const [k, v] of Object.entries(opts.params)) {
        target.searchParams.set(k, String(v))
      }
    }

    const headers: Record<string, string> = { ...(opts.headers ?? {}) }
    if (opts.username !== undefined && opts.password !== undefined) {
      headers.Authorization = `Basic ${Buffer.from(`${opts.username}:${opts.password}`).toString('base64')}`
    }

    let body: string | undefined
    if (opts.data && opts.method.toUpperCase() !== 'GET') {
      if (typeof opts.data === 'string') {
        body = opts.data
      } else {
        const form = new URLSearchParams()
        for (const [k, v] of Object.entries(opts.data)) {
          if (v !== undefined && v !== null) form.set(k, String(v))
        }
        body = form.toString()
        headers['Content-Type'] ??= 'application/x-www-form-urlencoded'
      }
    }

    const response = await fetch(target.toString(), {
      method: opts.method,
      headers,
      body,
      signal: AbortSignal.timeout(this.timeoutMs),
    })

    const text = await response.text()
    let parsed: unknown = text
    try {
      parsed = JSON.parse(text)
    } catch {
      /* keep raw text */
    }

    return {
      statusCode: response.status,
      body: parsed,
      headers: Object.fromEntries(response.headers.entries()),
    }
  }
}
