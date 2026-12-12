import {
  AudioPacer,
  decodeToPcm16k,
  encodeFromPcm16k,
  type MediaEncoding,
  type MediaStreamIncomingMessage,
  type MediaStreamOutgoingMessage,
} from '@airfiber/protocol'

export interface StreamBridgeOptions {
  url: string
  encoding: MediaEncoding
  callId: string
  accountSid?: string
  from: string
  to: string
  direction: 'incoming' | 'outgoing'
  parameters?: Record<string, string>
  sendToGateway: (pcm16k: Buffer) => void
  clearGatewayAudio: () => void
  sendDtmf: (digits: string) => void
  hangup: () => void
  onClosed?: (reason: string) => void
}

/**
 * Bidirectional Twilio-compatible Media Stream WebSocket bridge.
 * Connects outbound from voice-api to your LAN app (e.g. ElevenLabs / OpenAI / custom adapter).
 */
export class MediaStreamBridge {
  readonly streamSid = `MZ${crypto.randomUUID().replace(/-/g, '')}`
  private ws: WebSocket | undefined
  private sequenceNumber = 0
  private startedAt = 0
  private closed = false
  private readonly pacer: AudioPacer

  constructor(private readonly opts: StreamBridgeOptions) {
    this.pacer = new AudioPacer(
      (frame) => this.opts.sendToGateway(frame),
      (markName) => {
        this.emit({ event: 'mark', streamSid: this.streamSid, mark: { name: markName } })
      },
    )
  }

  async connect(): Promise<void> {
    if (this.closed) return
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.opts.url)
      this.ws = ws
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try {
          ws.close()
        } catch {
          /* ignore */
        }
        reject(new Error(`Timed out connecting to media stream ${this.opts.url}`))
      }, 6000)

      ws.onopen = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.startedAt = Date.now()
        this.emit({ event: 'connected', protocol: 'Call', version: '1.0.0' })
        this.emit({
          event: 'start',
          streamSid: this.streamSid,
          start: {
            streamSid: this.streamSid,
            accountSid: this.opts.accountSid ?? 'AC00000000000000000000000000000000',
            callSid: this.opts.callId,
            callId: this.opts.callId,
            from: this.opts.from,
            to: this.opts.to,
            direction: this.opts.direction,
            tracks: ['inbound'],
            mediaFormat: {
              encoding: this.opts.encoding,
              sampleRate: this.opts.encoding === 'pcm_16000' ? 16000 : 8000,
              channels: 1,
            },
            customParameters: this.opts.parameters ?? {},
          },
        })
        resolve()
      }

      ws.onerror = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(new Error(`Failed to connect to media stream ${this.opts.url}`))
      }

      ws.onmessage = (event) => {
        if (typeof event.data !== 'string') return
        this.handleIncoming(event.data)
      }

      ws.onclose = () => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          reject(new Error(`Media stream ${this.opts.url} closed before opening`))
          return
        }
        if (!this.closed) {
          this.closed = true
          this.pacer.close()
          this.opts.onClosed?.('stream_closed')
        }
      }
    })
  }

  pushRemoteAudio(pcm16k: Buffer) {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return
    const encoded = encodeFromPcm16k(pcm16k, this.opts.encoding)
    this.sequenceNumber++
    this.emit({
      event: 'media',
      streamSid: this.streamSid,
      sequenceNumber: this.sequenceNumber,
      media: {
        track: 'inbound',
        timestamp: Date.now() - this.startedAt,
        payload: encoded.toString('base64'),
      },
    })
  }

  pushDtmf(digit: string) {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return
    this.emit({ event: 'dtmf', streamSid: this.streamSid, dtmf: { digit } })
  }

  close(reason = 'completed') {
    if (this.closed) return
    this.closed = true
    this.pacer.close()
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.emit({ event: 'stop', streamSid: this.streamSid, stop: { callId: this.opts.callId, reason } })
    }
    try {
      this.ws?.close(1000, reason)
    } catch {
      /* ignore */
    }
    this.ws = undefined
  }

  private emit(message: MediaStreamOutgoingMessage) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(message))
    }
  }

  private handleIncoming(raw: string) {
    try {
      const msg = JSON.parse(raw) as MediaStreamIncomingMessage
      switch (msg.event) {
        case 'media': {
          if (typeof msg.media?.payload !== 'string') return
          const decoded = decodeToPcm16k(Buffer.from(msg.media.payload, 'base64'), this.opts.encoding)
          this.pacer.pushAudio(decoded)
          break
        }
        case 'mark': {
          if (typeof msg.mark?.name === 'string') {
            this.pacer.pushMark(msg.mark.name)
          }
          break
        }
        case 'clear': {
          this.pacer.clear()
          this.opts.clearGatewayAudio()
          break
        }
        case 'dtmf': {
          if (typeof msg.dtmf?.digits === 'string' && msg.dtmf.digits.length > 0) {
            this.opts.sendDtmf(msg.dtmf.digits)
          }
          break
        }
        case 'hangup': {
          this.opts.hangup()
          break
        }
      }
    } catch {
      /* Ignore malformed incoming WS frames */
    }
  }
}
