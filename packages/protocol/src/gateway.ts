import type { CallOwnerKind, CallOwnership, CallState } from './call'

export interface HistoryEntry {
  id: string
  remote: string
  direction: 'incoming' | 'outgoing'
  outcome: 'completed' | 'missed' | 'unanswered'
  startedAt: number
  duration: number | null
}

export interface GatewayCallSnapshot extends CallState {
  id: string | null
  ownership: CallOwnership
  ownerKind: CallOwnerKind | null
  ownerLabel: string | null
}

export interface GatewayStatus {
  router: { voiceLine: boolean; msisdn: string }
  registered: boolean
  registrationStatus: string
  line: string
  call: GatewayCallSnapshot
  audioAttached: boolean
  /** Backwards-compatible alias for browser dialer status payloads */
  browserAudio: boolean
  autoAnswer: boolean
  history: HistoryEntry[]
}

export type GatewayEventMessage =
  | { type: 'status'; status: GatewayStatus }
  | { type: 'incoming'; callId: string; remote: string; line: string; timestamp: number }
  | { type: 'dtmf'; callId: string; digit: string; timestamp: number }
  | { type: 'pong' }

export type GatewayAudioControlMessage =
  | { type: 'clear' }
  | { type: 'ping' }

export interface GatewayErrorPayload {
  error: string
  code?: 'LINE_BUSY' | 'NOT_REGISTERED' | 'INVALID_NUMBER' | 'CALL_UNAVAILABLE' | 'BAD_REQUEST'
  ownerKind?: CallOwnerKind | null
  activeCallId?: string | null
}
