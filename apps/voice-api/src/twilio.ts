import type { CallRecord, CallStatus } from '@airfiber/protocol'

export type TwilioCallStatus =
  | 'queued'
  | 'ringing'
  | 'in-progress'
  | 'completed'
  | 'busy'
  | 'failed'
  | 'no-answer'
  | 'canceled'

export function mapToTwilioStatus(status: CallStatus, sipCode = 0): TwilioCallStatus {
  switch (status) {
    case 'dialing':
      return 'queued'
    case 'ringing':
      return 'ringing'
    case 'active':
      return 'in-progress'
    case 'completed':
      return 'completed'
    case 'missed':
    case 'unanswered':
      return 'no-answer'
    case 'rejected':
      return sipCode === 486 ? 'busy' : 'canceled'
    case 'failed':
      return sipCode === 486 ? 'busy' : 'failed'
  }
}

export function formatTwilioDate(ms: number | null): string | null {
  if (!ms) return null
  return new Date(ms).toUTCString()
}

export function generateCallSid(): string {
  return `CA${crypto.randomUUID().replace(/-/g, '')}`
}

export function generateRecordingSid(callSid: string): string {
  return `RE${callSid.replace(/^CA|^call_/, '').slice(0, 32).padEnd(32, '0')}`
}

export function formatTwilioCall(record: CallRecord, accountSid = 'AC00000000000000000000000000000000') {
  const direction = record.direction === 'incoming' ? 'inbound' : 'outbound-api'
  const uri = `/2010-04-01/Accounts/${accountSid}/Calls/${record.id}.json`
  return {
    sid: record.id,
    account_sid: accountSid,
    to: record.to,
    to_formatted: record.to,
    from: record.from,
    from_formatted: record.from,
    status: mapToTwilioStatus(record.status, record.sipCode),
    direction,
    duration: record.duration !== null ? String(record.duration) : null,
    start_time: formatTwilioDate(record.answeredAt ?? record.startedAt),
    end_time: formatTwilioDate(record.endedAt),
    date_created: formatTwilioDate(record.startedAt),
    date_updated: formatTwilioDate(record.endedAt ?? record.answeredAt ?? record.startedAt),
    uri,
    subresource_uris: {
      recordings: `/2010-04-01/Accounts/${accountSid}/Calls/${record.id}/Recordings.json`,
    },
  }
}

export function formatTwilioError(status: number, message: string, code = 20001) {
  return {
    code,
    message,
    more_info: '',
    status,
  }
}

export async function parseRequestParams(req: Request): Promise<Record<string, string>> {
  const contentType = req.headers.get('content-type') || ''
  if (contentType.includes('application/json')) {
    const json = (await req.json().catch(() => null)) as Record<string, unknown> | null
    if (!json) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(json)) {
      if (v !== undefined && v !== null) out[k] = String(v)
    }
    return out
  }
  const text = await req.text()
  const params = new URLSearchParams(text)
  const out: Record<string, string> = {}
  for (const [k, v] of params.entries()) {
    out[k] = v
  }
  return out
}
