import {
  gatewaySecretHeader,
  isTabToken,
  ownerKindHeader,
  ownerTokenHeader,
  type GatewayErrorPayload,
  type GatewayStatus,
} from '@airfiber/protocol'
import { RtcBridge } from './rtc'

const gatewayBaseUrl = () => (process.env.GATEWAY_URL || 'http://127.0.0.1:8087').replace(/\/$/, '')
const gatewaySecret = () => process.env.GATEWAY_SECRET?.trim() || ''

function gatewayHeaders(token?: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    [ownerKindHeader]: 'browser',
  }
  const secret = gatewaySecret()
  if (secret) headers[gatewaySecretHeader] = secret
  if (token) headers[ownerTokenHeader] = token
  return headers
}

async function gatewayFetch<T>(path: string, init: RequestInit = {}, token?: string | null): Promise<T> {
  const res = await fetch(`${gatewayBaseUrl()}${path}`, {
    ...init,
    headers: { ...gatewayHeaders(token), ...(init.headers as Record<string, string> | undefined) },
  })
  const text = await res.text()
  if (!res.ok) {
    let message = text || `Gateway HTTP ${res.status}`
    try {
      const parsed = JSON.parse(text) as GatewayErrorPayload
      if (parsed.error) message = parsed.error
    } catch {
      /* raw text error */
    }
    const err = new Error(message) as Error & { status?: number }
    err.status = res.status
    throw err
  }
  return JSON.parse(text) as T
}

class DialerBridge {
  private audioSocket: WebSocket | undefined
  private activeCallId: string | null = null
  private activeToken: string | null = null
  private readonly rtc = new RtcBridge((pcm16k) => {
    if (this.audioSocket?.readyState === WebSocket.OPEN) {
      this.audioSocket.send(new Uint8Array(pcm16k))
    }
  })

  async health() {
    try {
      return await gatewayFetch<{ ok: boolean; sipReady: boolean }>('/internal/health', {
        signal: AbortSignal.timeout(2000),
      })
    } catch {
      return { ok: true, sipReady: false }
    }
  }

  async statusFor(token?: string | null): Promise<GatewayStatus> {
    return gatewayFetch<GatewayStatus>('/internal/status', { signal: AbortSignal.timeout(3000) }, token)
  }

  async dial(number: string, token: unknown): Promise<GatewayStatus> {
    if (!isTabToken(token)) throw new Error('Missing browser tab token. Reload the dialer.')
    return gatewayFetch<GatewayStatus>(
      '/internal/calls/dial',
      { method: 'POST', body: JSON.stringify({ number, ownerKind: 'browser', token }) },
      token,
    )
  }

  async answer(callId: unknown, token: unknown): Promise<GatewayStatus> {
    if (!isTabToken(token)) throw new Error('Missing browser tab token. Reload the dialer.')
    return gatewayFetch<GatewayStatus>(
      '/internal/calls/answer',
      { method: 'POST', body: JSON.stringify({ callId, ownerKind: 'browser', token }) },
      token,
    )
  }

  async hangup(callId: unknown, token: unknown): Promise<GatewayStatus> {
    if (!isTabToken(token)) throw new Error('Missing browser tab token. Reload the dialer.')
    if (this.activeCallId === callId && this.activeToken === token) {
      this.closeAudio()
    }
    return gatewayFetch<GatewayStatus>(
      '/internal/calls/hangup',
      { method: 'POST', body: JSON.stringify({ callId, ownerKind: 'browser', token }) },
      token,
    )
  }

  async offerAudio(callId: unknown, sdp: string, token: unknown) {
    if (!isTabToken(token)) throw new Error('Missing browser tab token. Reload the dialer.')
    if (typeof callId !== 'string' || !callId) throw new Error('The call is no longer available')

    const before = await this.statusFor(token)
    const unclaimed = before.call.ownership === 'unclaimed'
    if (before.call.id !== callId) throw new Error('The call is no longer available')
    if (before.call.ownership === 'other') {
      throw new Error(before.call.ownerKind === 'api' ? 'Call active via API' : 'Call active in another window or device')
    }
    if (unclaimed && before.call.state !== 'active') throw new Error('The call has not been answered')

    await gatewayFetch<GatewayStatus>(
      '/internal/calls/claim',
      { method: 'POST', body: JSON.stringify({ callId, ownerKind: 'browser', token }) },
      token,
    )

    try {
      const answer = await this.rtc.offer(sdp)
      await this.connectGatewayAudio(callId, token)
      return answer
    } catch (error) {
      this.closeAudio()
      if (unclaimed) {
        await this.releaseAudio(callId, token).catch(() => {})
      }
      throw error
    }
  }

  async releaseAudio(callId: unknown, token: unknown) {
    if (this.activeCallId === callId && this.activeToken === token) {
      this.closeAudio()
    }
    if (!isTabToken(token) || typeof callId !== 'string') return
    await gatewayFetch('/internal/calls/release', {
      method: 'POST',
      body: JSON.stringify({ callId, token }),
    }, token).catch(() => {})
  }

  private async connectGatewayAudio(callId: string, token: string) {
    this.closeAudio(false)
    const wsBase = gatewayBaseUrl().replace(/^http/, 'ws')
    const url = new URL(`${wsBase}/internal/audio`)
    url.searchParams.set('callId', callId)
    url.searchParams.set('token', token)
    url.searchParams.set('kind', 'browser')
    const secret = gatewaySecret()
    if (secret) url.searchParams.set('secret', secret)

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url.toString())
      ws.binaryType = 'arraybuffer'
      const timer = setTimeout(() => {
        try {
          ws.close()
        } catch {
          /* ignore */
        }
        reject(new Error('Timed out connecting to SIP gateway audio'))
      }, 5000)

      ws.onopen = () => {
        clearTimeout(timer)
        this.audioSocket = ws
        this.activeCallId = callId
        this.activeToken = token
        resolve()
      }
      ws.onerror = () => {
        clearTimeout(timer)
        reject(new Error('Could not connect to SIP gateway audio'))
      }
      ws.onmessage = (event) => {
        if (event.data instanceof ArrayBuffer) {
          this.rtc.receiveSpeaker(Buffer.from(event.data))
        }
      }
      ws.onclose = () => {
        if (this.audioSocket === ws) {
          this.audioSocket = undefined
          this.activeCallId = null
          this.activeToken = null
          this.rtc.close()
        }
      }
    })
  }

  closeAudio(closeRtc = true) {
    const ws = this.audioSocket
    this.audioSocket = undefined
    this.activeCallId = null
    this.activeToken = null
    if (ws) {
      try {
        ws.close()
      } catch {
        /* ignore */
      }
    }
    if (closeRtc) this.rtc.close()
  }
}

export const dialer = new DialerBridge()
