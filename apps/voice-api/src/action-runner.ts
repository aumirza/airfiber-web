import {
  AudioPacer,
  parseWavToPcm16k,
  resampleToPcm16k,
  type CallAction,
  type MediaEncoding,
} from '@airfiber/protocol'
import type { GatewayAudioHandle } from './gateway-client'
import type { StereoCallRecorder } from './recorder'
import { MediaStreamBridge } from './stream-bridge'
import { fetchWebhookActions, type WebhookFormat } from './webhooks'

export interface ActionRunnerContext {
  callId: string
  accountSid?: string
  from: string
  to: string
  direction: 'incoming' | 'outgoing'
  webhookFormat?: WebhookFormat
  webhookSecret?: string
  audio: GatewayAudioHandle
  recorder?: StereoCallRecorder
  sendDtmf: (digits: string) => Promise<void>
  hangup: () => Promise<void>
  transferToBrowser: () => Promise<void>
}

async function resolveAudioToPcm16k(spec: {
  url?: string
  pcmBase64?: string
  sampleRate?: 8000 | 16000
}): Promise<Buffer> {
  if (spec.pcmBase64) {
    const raw = Buffer.from(spec.pcmBase64, 'base64')
    return resampleToPcm16k(raw, spec.sampleRate ?? 16000, 1)
  }
  if (!spec.url) throw new Error('play action requires either url or pcmBase64')
  const response = await fetch(spec.url, { signal: AbortSignal.timeout(10_000) })
  if (!response.ok) throw new Error(`Failed to fetch audio URL (${response.status})`)
  const data = Buffer.from(await response.arrayBuffer())
  if (data.length >= 12 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WAVE') {
    return parseWavToPcm16k(data)
  }
  return resampleToPcm16k(data, spec.sampleRate ?? 16000, 1)
}

export class CallActionRunner {
  private closed = false
  private generation = 0
  private activeStream: MediaStreamBridge | undefined
  private activePacer: AudioPacer | undefined
  private dtmfListener: ((digit: string) => void) | undefined
  private abortCurrent: AbortController | undefined

  constructor(private readonly ctx: ActionRunnerContext) {}

  onRemoteAudio(pcm16k: Buffer) {
    if (this.closed) return
    this.ctx.recorder?.pushInbound(pcm16k)
    this.activeStream?.pushRemoteAudio(pcm16k)
  }

  onDtmf(digit: string) {
    if (this.closed) return
    this.activeStream?.pushDtmf(digit)
    this.dtmfListener?.(digit)
  }

  async run(actions: CallAction[]) {
    const gen = ++this.generation
    this.stopCurrentStep()
    const abort = new AbortController()
    this.abortCurrent = abort
    const signal = abort.signal

    let queue = [...actions]
    try {
      while (queue.length > 0 && !this.closed && gen === this.generation && !signal.aborted) {
        const step = queue.shift()!
        if (step.action === 'hangup') {
          await this.ctx.hangup()
          return
        }
        if (step.action === 'transfer_browser' || step.action === 'ring_browser') {
          await this.ctx.transferToBrowser()
          return
        }
        if (step.action === 'pause') {
          await this.sleepAbortable(Math.max(0, step.seconds) * 1000, signal)
          continue
        }
        if (step.action === 'dtmf') {
          await this.ctx.sendDtmf(step.digits)
          continue
        }
        if (step.action === 'play') {
          const pcm = await resolveAudioToPcm16k(step)
          const loops = Math.max(1, Math.min(step.loop ?? 1, 20))
          for (let i = 0; i < loops && !signal.aborted && !this.closed; i++) {
            await this.playPcm(pcm, signal)
          }
          continue
        }
        if (step.action === 'gather') {
          const digits = await this.executeGather(step, signal)
          if (signal.aborted || this.closed || gen !== this.generation) return
          const format = this.ctx.webhookFormat ?? 'json'
          const gatherPayload =
            format === 'twilio'
              ? {
                  CallSid: this.ctx.callId,
                  AccountSid: this.ctx.accountSid ?? 'AC00000000000000000000000000000000',
                  From: this.ctx.from,
                  To: this.ctx.to,
                  Direction: this.ctx.direction === 'incoming' ? 'inbound' : 'outbound-api',
                  CallStatus: 'in-progress',
                  Digits: digits,
                }
              : {
                  event: 'call.gather',
                  callId: this.ctx.callId,
                  from: this.ctx.from,
                  to: this.ctx.to,
                  digits,
                }
          const parsedNext = await fetchWebhookActions(step.actionUrl, gatherPayload, {
            timeoutMs: 4000,
            secret: this.ctx.webhookSecret,
            format,
          })
          if (parsedNext.length > 0) {
            queue = [...parsedNext, ...queue]
          }
          continue
        }
        if (step.action === 'stream') {
          await this.executeStream(step.url, step.encoding ?? 'pcm_16000', step.parameters, signal)
          continue
        }
      }
    } finally {
      if (this.abortCurrent === abort) {
        this.abortCurrent = undefined
      }
    }
  }

  close(reason = 'completed') {
    if (this.closed) return
    this.closed = true
    this.generation++
    this.stopCurrentStep(reason)
  }

  private stopCurrentStep(reason = 'redirected') {
    this.abortCurrent?.abort()
    this.dtmfListener = undefined
    if (this.activePacer) {
      this.activePacer.close()
      this.activePacer = undefined
      this.ctx.audio.clearAudio()
      this.ctx.recorder?.clearOutbound()
    }
    if (this.activeStream) {
      this.activeStream.close(reason)
      this.activeStream = undefined
    }
  }

  private sendOutbound(pcm16k: Buffer) {
    this.ctx.recorder?.pushOutbound(pcm16k)
    this.ctx.audio.sendAudio(pcm16k)
  }

  private playPcm(pcm16k: Buffer, signal: AbortSignal): Promise<void> {
    if (pcm16k.length === 0 || signal.aborted) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const done = () => {
        signal.removeEventListener('abort', onAbort)
        if (this.activePacer === pacer) this.activePacer = undefined
        resolve()
      }
      const onAbort = () => {
        pacer.close()
        this.ctx.audio.clearAudio()
        this.ctx.recorder?.clearOutbound()
        done()
      }
      const pacer = new AudioPacer(
        (frame) => this.sendOutbound(frame),
        undefined,
        () => done(),
      )
      this.activePacer = pacer
      signal.addEventListener('abort', onAbort, { once: true })
      pacer.pushAudio(pcm16k)
    })
  }

  private async executeGather(
    step: Extract<CallAction, { action: 'gather' }>,
    signal: AbortSignal,
  ): Promise<string> {
    const numDigits = step.numDigits
    const finishOnKey = step.finishOnKey ?? '#'
    const timeoutMs = Math.max(1000, (step.timeoutSeconds ?? 8) * 1000)
    const bargeIn = step.bargeIn ?? true

    let collected = ''
    let promptAbort: AbortController | undefined

    return new Promise<string>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = () => {
        if (timer) clearTimeout(timer)
        promptAbort?.abort()
        this.dtmfListener = undefined
        signal.removeEventListener('abort', finish)
        resolve(collected)
      }

      const resetTimer = () => {
        if (timer) clearTimeout(timer)
        timer = setTimeout(finish, timeoutMs)
      }

      this.dtmfListener = (digit: string) => {
        if (bargeIn && promptAbort && !promptAbort.signal.aborted) {
          promptAbort.abort()
        }
        if (finishOnKey && digit === finishOnKey) {
          finish()
          return
        }
        collected += digit
        if (numDigits && collected.length >= numDigits) {
          finish()
          return
        }
        resetTimer()
      }

      signal.addEventListener('abort', finish, { once: true })
      resetTimer()

      if (step.play) {
        promptAbort = new AbortController()
        const combined = AbortSignal.any([signal, promptAbort.signal])
        void resolveAudioToPcm16k(step.play)
          .then((pcm) => this.playPcm(pcm, combined))
          .catch(() => {})
      }
    })
  }

  private async executeStream(
    url: string,
    encoding: MediaEncoding,
    parameters: Record<string, string> | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      let finished = false
      const finish = (err?: Error) => {
        if (finished) return
        finished = true
        signal.removeEventListener('abort', onAbort)
        if (this.activeStream === bridge) this.activeStream = undefined
        if (err) reject(err)
        else resolve()
      }

      const bridge = new MediaStreamBridge({
        url,
        encoding,
        callId: this.ctx.callId,
        accountSid: this.ctx.accountSid,
        from: this.ctx.from,
        to: this.ctx.to,
        direction: this.ctx.direction,
        parameters,
        sendToGateway: (pcm) => this.sendOutbound(pcm),
        clearGatewayAudio: () => {
          this.ctx.audio.clearAudio()
          this.ctx.recorder?.clearOutbound()
        },
        sendDtmf: (digits) => {
          void this.ctx.sendDtmf(digits).catch(() => {})
        },
        hangup: () => {
          void this.ctx.hangup().catch(() => {})
        },
        onClosed: () => finish(),
      })

      const onAbort = () => {
        bridge.close('redirected')
        finish()
      }

      this.activeStream = bridge
      signal.addEventListener('abort', onAbort, { once: true })
      bridge.connect().catch((err) => finish(err instanceof Error ? err : new Error(String(err))))
    })
  }

  private sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0 || signal.aborted) return Promise.resolve()
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      signal.addEventListener('abort', done, { once: true })
    })
  }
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
