import type { ApiKeyRecord, CallAction, CallRecord, LineStatusResponse, VoiceApiSettings } from '@airfiber/protocol'

export interface AdminSession {
  authRequired: boolean
  authenticated: boolean
}

export interface OverviewResponse {
  gatewayConnected: boolean
  line: LineStatusResponse
  activeCall: {
    id: string
    direction: 'incoming' | 'outgoing'
    from: string
    to: string
    startedAt: number
    answeredAt: number | null
    apiKeyName: string | null
    record: boolean
  } | null
  stats: {
    totalCalls: number
    outgoingCalls: number
    incomingCalls: number
    completedCalls: number
    totalDurationSec: number
  }
  auth: {
    apiAuthEnforced: boolean
    envApiTokenSet: boolean
    activeKeys: number
    totalKeys: number
  }
  settings: VoiceApiSettings
  recentCalls: CallRecord[]
}

export interface KeysListResponse {
  keys: ApiKeyRecord[]
  apiAuthEnforced: boolean
  envApiTokenSet: boolean
}

export interface TestWebhookResponse {
  ok: boolean
  status: number
  latencyMs: number
  contentType?: string
  parsedActions?: CallAction[]
  parseError?: string | null
  rawBody?: string
  error?: string
}

export async function adminApi<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    credentials: 'same-origin',
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers as Record<string, string> | undefined),
    },
  })
  const text = await response.text()
  if (!response.ok) {
    let msg = text || `HTTP ${response.status}`
    try {
      const parsed = JSON.parse(text) as { error?: string; message?: string }
      msg = parsed.error || parsed.message || msg
    } catch {
      /* raw text */
    }
    throw new Error(msg)
  }
  return (text ? JSON.parse(text) : {}) as T
}

export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return '—'
  const mins = Math.floor(seconds / 60)
  const secs = seconds % 60
  return `${mins}:${String(secs).padStart(2, '0')}`
}

export function formatTimestamp(ms: number | null | undefined): string {
  if (!ms) return 'Never'
  return new Date(ms).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
}
