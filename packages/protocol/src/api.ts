import type { CallOwnerKind } from './call'

export type MediaEncoding = 'pcm_16000' | 'mulaw_8000'

export type CallStatus =
  | 'dialing'
  | 'ringing'
  | 'active'
  | 'completed'
  | 'missed'
  | 'unanswered'
  | 'failed'
  | 'rejected'

export type CallAction =
  | {
      action: 'stream'
      url: string
      encoding?: MediaEncoding
      parameters?: Record<string, string>
    }
  | {
      action: 'play'
      url?: string
      pcmBase64?: string
      sampleRate?: 8000 | 16000
      loop?: number
    }
  | {
      action: 'gather'
      numDigits?: number
      finishOnKey?: string
      timeoutSeconds?: number
      actionUrl: string
      bargeIn?: boolean
      play?: {
        url?: string
        pcmBase64?: string
        sampleRate?: 8000 | 16000
      }
    }
  | {
      action: 'dtmf'
      digits: string
    }
  | {
      action: 'pause'
      seconds: number
    }
  | {
      action: 'ring_browser'
    }
  | {
      action: 'transfer_browser'
    }
  | {
      action: 'reject'
      reason?: 'busy' | 'decline'
    }
  | {
      action: 'hangup'
    }

export interface CreateCallRequest {
  to: string
  webhookUrl?: string
  actions?: CallAction[]
  statusCallbackUrl?: string
  maxDurationSeconds?: number
  record?: boolean
  metadata?: Record<string, unknown>
}

export interface LineStatusResponse {
  registered: boolean
  registrationStatus: string
  line: string
  busy: boolean
  ownerKind: CallOwnerKind | null
  activeCallId: string | null
}

export interface CallRecord {
  id: string
  gatewayCallId: string | null
  idempotencyKey: string | null
  direction: 'incoming' | 'outgoing'
  from: string
  to: string
  status: CallStatus
  sipCode: number
  reason: string
  startedAt: number
  answeredAt: number | null
  endedAt: number | null
  duration: number | null
  record: boolean
  recordingPath: string | null
  apiKeyId?: string | null
  apiKeyName?: string | null
  metadata: Record<string, unknown> | null
}

export interface ApiKeyRecord {
  id: string
  name: string
  prefix: string
  notes: string
  createdAt: number
  lastUsedAt: number | null
  revokedAt: number | null
  requestCount: number
  callCount: number
}

export interface VoiceApiSettings {
  inboundWebhookUrl: string
  inboundWebhookFormat: 'json' | 'twilio'
  inboundFallback: 'ring_browser' | 'reject'
  webhookSecret: string
  defaultMaxDurationSeconds: number
  accountSid: string
}

/**
 * Twilio-compatible bidirectional Media Stream WebSocket protocol messages.
 */
export type MediaStreamOutgoingMessage =
  | { event: 'connected'; protocol: 'Call'; version: '1.0.0' }
  | {
      event: 'start'
      streamSid: string
      start: {
        streamSid: string
        accountSid: string
        callSid: string
        callId: string
        from: string
        to: string
        direction: 'incoming' | 'outgoing'
        tracks: ['inbound']
        mediaFormat: {
          encoding: MediaEncoding
          sampleRate: 8000 | 16000
          channels: 1
        }
        customParameters: Record<string, string>
      }
    }
  | {
      event: 'media'
      streamSid: string
      sequenceNumber: number
      media: {
        track: 'inbound'
        timestamp: number
        payload: string
      }
    }
  | {
      event: 'dtmf'
      streamSid: string
      dtmf: { digit: string }
    }
  | {
      event: 'mark'
      streamSid: string
      mark: { name: string }
    }
  | {
      event: 'stop'
      streamSid: string
      stop: { callId: string; reason: string }
    }

export type MediaStreamIncomingMessage =
  | { event: 'media'; streamSid?: string; media: { payload: string } }
  | { event: 'mark'; streamSid?: string; mark: { name: string } }
  | { event: 'clear'; streamSid?: string }
  | { event: 'dtmf'; streamSid?: string; dtmf: { digits: string } }
  | { event: 'hangup'; streamSid?: string }
