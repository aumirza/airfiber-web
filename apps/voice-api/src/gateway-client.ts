import {
  gatewaySecretHeader,
  ownerKindHeader,
  ownerTokenHeader,
  type CallOwnerKind,
  type GatewayAudioControlMessage,
  type GatewayErrorPayload,
  type GatewayEventMessage,
  type GatewayStatus,
} from '@airfiber/protocol'

export class GatewayApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: GatewayErrorPayload['code'],
    readonly ownerKind?: CallOwnerKind | null,
    readonly activeCallId?: string | null,
  ) {
    super(message)
    this.name = 'GatewayApiError'
  }
}

export interface GatewayAudioHandle {
  sendAudio(pcm16k: Buffer): void
  clearAudio(): void
  close(): void
}

export class GatewayClient {
  private eventWs: WebSocket | undefined
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private stopped = false
  private lastStatus: GatewayStatus | null = null
  private readonly listeners = new Set<(event: GatewayEventMessage) => void>()

  constructor(
    private readonly baseUrl: string,
    private readonly secret = '',
  ) {}

  get status(): GatewayStatus | null {
    return this.lastStatus
  }

  private get normalizedUrl() {
    return this.baseUrl.replace(/\/$/, '')
  }

  private get wsBaseUrl() {
    return this.normalizedUrl.replace(/^http/, 'ws')
  }

  private headers(token?: string): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      [ownerKindHeader]: 'api',
    }
    if (this.secret) headers[gatewaySecretHeader] = this.secret
    if (token) headers[ownerTokenHeader] = token
    return headers
  }

  onEvent(listener: (event: GatewayEventMessage) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  start() {
    this.stopped = false
    this.connectEvents()
  }

  stop() {
    this.stopped = true
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
    if (this.eventWs) {
      try {
        this.eventWs.close()
      } catch {
        /* ignore */
      }
      this.eventWs = undefined
    }
  }

  private connectEvents() {
    if (this.stopped) return
    const url = new URL(`${this.wsBaseUrl}/internal/events`)
    if (this.secret) url.searchParams.set('secret', this.secret)
    const ws = new WebSocket(url.toString())
    this.eventWs = ws
    ws.onmessage = (event) => {
      if (typeof event.data !== 'string') return
      try {
        const msg = JSON.parse(event.data) as GatewayEventMessage
        if (msg.type === 'status') this.lastStatus = msg.status
        for (const listener of this.listeners) {
          try {
            listener(msg)
          } catch {
            /* ignore listener errors */
          }
        }
      } catch {
        /* ignore malformed event */
      }
    }
    ws.onclose = () => {
      if (this.eventWs === ws) this.eventWs = undefined
      if (!this.stopped) {
        this.reconnectTimer = setTimeout(() => this.connectEvents(), 1000)
        if (typeof this.reconnectTimer.unref === 'function') this.reconnectTimer.unref()
      }
    }
    ws.onerror = () => {
      try {
        ws.close()
      } catch {
        /* ignore */
      }
    }
  }

  private async request<T>(path: string, init: RequestInit = {}, token?: string): Promise<T> {
    const response = await fetch(`${this.normalizedUrl}${path}`, {
      ...init,
      headers: { ...this.headers(token), ...(init.headers as Record<string, string> | undefined) },
      signal: init.signal ?? AbortSignal.timeout(5000),
    })
    const text = await response.text()
    if (!response.ok) {
      let parsed: GatewayErrorPayload = { error: text || `Gateway HTTP ${response.status}` }
      try {
        parsed = JSON.parse(text) as GatewayErrorPayload
      } catch {
        /* raw text */
      }
      throw new GatewayApiError(
        parsed.error || `Gateway HTTP ${response.status}`,
        response.status,
        parsed.code,
        parsed.ownerKind,
        parsed.activeCallId,
      )
    }
    return JSON.parse(text) as T
  }

  async getStatus(token?: string): Promise<GatewayStatus> {
    const status = await this.request<GatewayStatus>('/internal/status', { method: 'GET' }, token)
    this.lastStatus = status
    return status
  }

  async dial(number: string, token: string, label?: string): Promise<GatewayStatus> {
    return this.request<GatewayStatus>(
      '/internal/calls/dial',
      { method: 'POST', body: JSON.stringify({ number, ownerKind: 'api', token, label }) },
      token,
    )
  }

  async answer(callId: string, token: string, label?: string): Promise<GatewayStatus> {
    return this.request<GatewayStatus>(
      '/internal/calls/answer',
      { method: 'POST', body: JSON.stringify({ callId, ownerKind: 'api', token, label }) },
      token,
    )
  }

  async hangup(callId: string, token: string, statusCode?: number): Promise<GatewayStatus> {
    return this.request<GatewayStatus>(
      '/internal/calls/hangup',
      { method: 'POST', body: JSON.stringify({ callId, ownerKind: 'api', token, statusCode }) },
      token,
    )
  }

  async dtmf(callId: string, token: string, digits: string): Promise<GatewayStatus> {
    return this.request<GatewayStatus>(
      '/internal/calls/dtmf',
      { method: 'POST', body: JSON.stringify({ callId, ownerKind: 'api', token, digits }) },
      token,
    )
  }

  async release(callId: string, token: string): Promise<void> {
    await this.request('/internal/calls/release', {
      method: 'POST',
      body: JSON.stringify({ callId, token }),
    }, token)
  }

  async openAudioStream(
    callId: string,
    token: string,
    callbacks: { onRemoteAudio: (pcm16k: Buffer) => void; onClose?: () => void },
  ): Promise<GatewayAudioHandle> {
    const url = new URL(`${this.wsBaseUrl}/internal/audio`)
    url.searchParams.set('callId', callId)
    url.searchParams.set('token', token)
    url.searchParams.set('kind', 'api')
    if (this.secret) url.searchParams.set('secret', this.secret)

    return new Promise<GatewayAudioHandle>((resolve, reject) => {
      const ws = new WebSocket(url.toString())
      ws.binaryType = 'arraybuffer'
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try {
          ws.close()
        } catch {
          /* ignore */
        }
        reject(new Error('Timed out opening gateway audio stream'))
      }, 5000)

      ws.onopen = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({
          sendAudio(pcm16k: Buffer) {
            if (ws.readyState === WebSocket.OPEN) ws.send(new Uint8Array(pcm16k))
          },
          clearAudio() {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'clear' } satisfies GatewayAudioControlMessage))
            }
          },
          close() {
            try {
              ws.close(1000, 'Done')
            } catch {
              /* ignore */
            }
          },
        })
      }

      ws.onerror = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(new Error('Failed to open gateway audio stream'))
      }

      ws.onmessage = (event) => {
        if (event.data instanceof ArrayBuffer) {
          callbacks.onRemoteAudio(Buffer.from(event.data))
        }
      }

      ws.onclose = () => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          reject(new Error('Gateway audio stream closed before opening'))
          return
        }
        callbacks.onClose?.()
      }
    })
  }
}
