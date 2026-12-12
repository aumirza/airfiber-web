import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { Database } from 'bun:sqlite'
import type { ApiKeyRecord, CallRecord, CallStatus, VoiceApiSettings } from '@airfiber/protocol'

interface CallRow {
  id: string
  gateway_call_id: string | null
  idempotency_key: string | null
  direction: 'incoming' | 'outgoing'
  from_num: string
  to_num: string
  status: CallStatus
  sip_code: number
  reason: string
  started_at: number
  answered_at: number | null
  ended_at: number | null
  duration: number | null
  record: number
  recording_path: string | null
  api_key_id: string | null
  api_key_name: string | null
  metadata_json: string | null
}

interface ApiKeyRow {
  id: string
  name: string
  prefix: string
  key_hash: string
  notes: string
  created_at: number
  last_used_at: number | null
  revoked_at: number | null
  request_count: number
  call_count: number
}

function hashApiKey(plaintext: string): string {
  return createHash('sha256').update(plaintext).digest('hex')
}

function rowToRecord(row: CallRow): CallRecord {
  return {
    id: row.id,
    gatewayCallId: row.gateway_call_id,
    idempotencyKey: row.idempotency_key,
    direction: row.direction,
    from: row.from_num,
    to: row.to_num,
    status: row.status,
    sipCode: row.sip_code,
    reason: row.reason,
    startedAt: row.started_at,
    answeredAt: row.answered_at,
    endedAt: row.ended_at,
    duration: row.duration,
    record: Boolean(row.record),
    recordingPath: row.recording_path,
    apiKeyId: row.api_key_id ?? null,
    apiKeyName: row.api_key_name ?? null,
    metadata: row.metadata_json ? (JSON.parse(row.metadata_json) as Record<string, unknown>) : null,
  }
}

function rowToApiKey(row: ApiKeyRow): ApiKeyRecord {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    notes: row.notes,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
    requestCount: row.request_count,
    callCount: row.call_count,
  }
}

export class CallStore {
  private readonly db: Database

  constructor(dbPath = process.env.VOICE_API_DB_PATH || 'data/voice-api.db') {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
    }
    this.db = new Database(dbPath, { create: true })
    this.db.run('PRAGMA journal_mode = WAL;')
    this.db.run(`
      CREATE TABLE IF NOT EXISTS calls (
        id TEXT PRIMARY KEY,
        gateway_call_id TEXT,
        idempotency_key TEXT UNIQUE,
        direction TEXT NOT NULL,
        from_num TEXT NOT NULL,
        to_num TEXT NOT NULL,
        status TEXT NOT NULL,
        sip_code INTEGER NOT NULL DEFAULT 0,
        reason TEXT NOT NULL DEFAULT '',
        started_at INTEGER NOT NULL,
        answered_at INTEGER,
        ended_at INTEGER,
        duration INTEGER,
        record INTEGER NOT NULL DEFAULT 0,
        recording_path TEXT,
        api_key_id TEXT,
        api_key_name TEXT,
        metadata_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_calls_started_at ON calls(started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_calls_gateway_id ON calls(gateway_call_id);

      CREATE TABLE IF NOT EXISTS api_keys (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        prefix TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        notes TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        last_used_at INTEGER,
        revoked_at INTEGER,
        request_count INTEGER NOT NULL DEFAULT 0,
        call_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys(key_hash);

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `)

    // Safe migration for pre-existing voice-api.db files
    const columns = this.db.prepare('PRAGMA table_info(calls)').all() as { name: string }[]
    const colNames = new Set(columns.map((c) => c.name))
    if (!colNames.has('api_key_id')) this.db.run('ALTER TABLE calls ADD COLUMN api_key_id TEXT;')
    if (!colNames.has('api_key_name')) this.db.run('ALTER TABLE calls ADD COLUMN api_key_name TEXT;')
  }

  // ---- Calls ----

  create(record: CallRecord): CallRecord {
    this.db
      .prepare(
        `INSERT INTO calls (
          id, gateway_call_id, idempotency_key, direction, from_num, to_num,
          status, sip_code, reason, started_at, answered_at, ended_at, duration,
          record, recording_path, api_key_id, api_key_name, metadata_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.gatewayCallId,
        record.idempotencyKey,
        record.direction,
        record.from,
        record.to,
        record.status,
        record.sipCode,
        record.reason,
        record.startedAt,
        record.answeredAt,
        record.endedAt,
        record.duration,
        record.record ? 1 : 0,
        record.recordingPath,
        record.apiKeyId ?? null,
        record.apiKeyName ?? null,
        record.metadata ? JSON.stringify(record.metadata) : null,
      )
    if (record.apiKeyId) {
      this.db.prepare('UPDATE api_keys SET call_count = call_count + 1 WHERE id = ?').run(record.apiKeyId)
    }
    return record
  }

  update(
    id: string,
    patch: Partial<
      Pick<
        CallRecord,
        'gatewayCallId' | 'status' | 'sipCode' | 'reason' | 'answeredAt' | 'endedAt' | 'duration' | 'recordingPath'
      >
    >,
  ): CallRecord | null {
    const sets: string[] = []
    const values: (string | number | null)[] = []
    if (patch.gatewayCallId !== undefined) {
      sets.push('gateway_call_id = ?')
      values.push(patch.gatewayCallId)
    }
    if (patch.status !== undefined) {
      sets.push('status = ?')
      values.push(patch.status)
    }
    if (patch.sipCode !== undefined) {
      sets.push('sip_code = ?')
      values.push(patch.sipCode)
    }
    if (patch.reason !== undefined) {
      sets.push('reason = ?')
      values.push(patch.reason)
    }
    if (patch.answeredAt !== undefined) {
      sets.push('answered_at = ?')
      values.push(patch.answeredAt)
    }
    if (patch.endedAt !== undefined) {
      sets.push('ended_at = ?')
      values.push(patch.endedAt)
    }
    if (patch.duration !== undefined) {
      sets.push('duration = ?')
      values.push(patch.duration)
    }
    if (patch.recordingPath !== undefined) {
      sets.push('recording_path = ?')
      values.push(patch.recordingPath)
    }
    if (sets.length > 0) {
      values.push(id)
      this.db.prepare(`UPDATE calls SET ${sets.join(', ')} WHERE id = ?`).run(...values)
    }
    return this.findById(id)
  }

  findById(id: string): CallRecord | null {
    const row = this.db.prepare('SELECT * FROM calls WHERE id = ?').get(id) as CallRow | null
    return row ? rowToRecord(row) : null
  }

  findByIdempotencyKey(key: string): CallRecord | null {
    const row = this.db.prepare('SELECT * FROM calls WHERE idempotency_key = ?').get(key) as CallRow | null
    return row ? rowToRecord(row) : null
  }

  findByGatewayCallId(gatewayCallId: string): CallRecord | null {
    const row = this.db.prepare('SELECT * FROM calls WHERE gateway_call_id = ?').get(gatewayCallId) as CallRow | null
    return row ? rowToRecord(row) : null
  }

  list(limit = 50, offset = 0, filter?: { direction?: string; status?: string; apiKeyId?: string; q?: string }): CallRecord[] {
    const where: string[] = []
    const params: (string | number)[] = []
    if (filter?.direction === 'incoming' || filter?.direction === 'outgoing') {
      where.push('direction = ?')
      params.push(filter.direction)
    }
    if (filter?.status) {
      where.push('status = ?')
      params.push(filter.status)
    }
    if (filter?.apiKeyId) {
      where.push('api_key_id = ?')
      params.push(filter.apiKeyId)
    }
    if (filter?.q) {
      where.push('(id LIKE ? OR from_num LIKE ? OR to_num LIKE ? OR api_key_name LIKE ?)')
      const like = `%${filter.q}%`
      params.push(like, like, like, like)
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : ''
    params.push(Math.max(1, Math.min(limit, 200)), Math.max(0, offset))
    const rows = this.db
      .prepare(`SELECT * FROM calls ${clause} ORDER BY started_at DESC LIMIT ? OFFSET ?`)
      .all(...params) as CallRow[]
    return rows.map(rowToRecord)
  }

  stats() {
    const row = this.db
      .prepare(
        `SELECT
          COUNT(*) AS totalCalls,
          SUM(CASE WHEN direction = 'outgoing' THEN 1 ELSE 0 END) AS outgoingCalls,
          SUM(CASE WHEN direction = 'incoming' THEN 1 ELSE 0 END) AS incomingCalls,
          SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completedCalls,
          COALESCE(SUM(duration), 0) AS totalDurationSec
        FROM calls`,
      )
      .get() as {
      totalCalls: number
      outgoingCalls: number | null
      incomingCalls: number | null
      completedCalls: number | null
      totalDurationSec: number | null
    }
    return {
      totalCalls: row.totalCalls ?? 0,
      outgoingCalls: row.outgoingCalls ?? 0,
      incomingCalls: row.incomingCalls ?? 0,
      completedCalls: row.completedCalls ?? 0,
      totalDurationSec: row.totalDurationSec ?? 0,
    }
  }

  // ---- API Keys ----

  createApiKey(name: string, notes = ''): { key: ApiKeyRecord; plaintext: string } {
    const trimmed = name.trim()
    if (!trimmed) throw new Error('API key name is required')
    const id = `key_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`
    const plaintext = `afw_live_${randomBytes(24).toString('hex')}`
    const prefix = plaintext.slice(0, 16)
    const hash = hashApiKey(plaintext)
    const now = Date.now()
    this.db
      .prepare(
        `INSERT INTO api_keys (id, name, prefix, key_hash, notes, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, trimmed, prefix, hash, notes.trim(), now)
    return {
      key: {
        id,
        name: trimmed,
        prefix,
        notes: notes.trim(),
        createdAt: now,
        lastUsedAt: null,
        revokedAt: null,
        requestCount: 0,
        callCount: 0,
      },
      plaintext,
    }
  }

  listApiKeys(): ApiKeyRecord[] {
    const rows = this.db.prepare('SELECT * FROM api_keys ORDER BY created_at DESC').all() as ApiKeyRow[]
    return rows.map(rowToApiKey)
  }

  countActiveApiKeys(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM api_keys WHERE revoked_at IS NULL').get() as {
      count: number
    }
    return row.count
  }

  verifyApiKey(plaintext: string): ApiKeyRecord | null {
    if (!plaintext) return null
    const hash = hashApiKey(plaintext)
    const row = this.db
      .prepare('SELECT * FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL')
      .get(hash) as ApiKeyRow | null
    if (!row) return null
    const now = Date.now()
    this.db
      .prepare('UPDATE api_keys SET last_used_at = ?, request_count = request_count + 1 WHERE id = ?')
      .run(now, row.id)
    return rowToApiKey({ ...row, last_used_at: now, request_count: row.request_count + 1 })
  }

  revokeApiKey(id: string): ApiKeyRecord | null {
    const now = Date.now()
    this.db.prepare('UPDATE api_keys SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?').run(now, id)
    const row = this.db.prepare('SELECT * FROM api_keys WHERE id = ?').get(id) as ApiKeyRow | null
    return row ? rowToApiKey(row) : null
  }

  deleteApiKey(id: string): boolean {
    const res = this.db.prepare('DELETE FROM api_keys WHERE id = ?').run(id)
    return res.changes > 0
  }

  // ---- Runtime Settings ----

  getSettings(defaults: VoiceApiSettings): VoiceApiSettings {
    const rows = this.db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[]
    const map = new Map(rows.map((r) => [r.key, r.value]))
    const formatRaw = map.get('inboundWebhookFormat')
    const fallbackRaw = map.get('inboundFallback')
    const maxDurRaw = map.get('defaultMaxDurationSeconds')
    return {
      inboundWebhookUrl: map.get('inboundWebhookUrl') ?? defaults.inboundWebhookUrl,
      inboundWebhookFormat:
        formatRaw === 'twilio' || formatRaw === 'json' ? formatRaw : defaults.inboundWebhookFormat,
      inboundFallback:
        fallbackRaw === 'reject' || fallbackRaw === 'ring_browser' ? fallbackRaw : defaults.inboundFallback,
      webhookSecret: map.get('webhookSecret') ?? defaults.webhookSecret,
      defaultMaxDurationSeconds:
        maxDurRaw !== undefined && Number.isFinite(Number(maxDurRaw))
          ? Number(maxDurRaw)
          : defaults.defaultMaxDurationSeconds,
      accountSid: map.get('accountSid') ?? defaults.accountSid,
    }
  }

  saveSettings(patch: Partial<VoiceApiSettings>, defaults: VoiceApiSettings): VoiceApiSettings {
    const upsert = this.db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    if (patch.inboundWebhookUrl !== undefined) upsert.run('inboundWebhookUrl', patch.inboundWebhookUrl.trim())
    if (patch.inboundWebhookFormat === 'json' || patch.inboundWebhookFormat === 'twilio') {
      upsert.run('inboundWebhookFormat', patch.inboundWebhookFormat)
    }
    if (patch.inboundFallback === 'ring_browser' || patch.inboundFallback === 'reject') {
      upsert.run('inboundFallback', patch.inboundFallback)
    }
    if (patch.webhookSecret !== undefined) upsert.run('webhookSecret', patch.webhookSecret.trim())
    if (patch.defaultMaxDurationSeconds !== undefined && Number.isFinite(patch.defaultMaxDurationSeconds)) {
      upsert.run('defaultMaxDurationSeconds', String(Math.max(0, Math.floor(patch.defaultMaxDurationSeconds))))
    }
    if (patch.accountSid !== undefined && patch.accountSid.trim()) {
      upsert.run('accountSid', patch.accountSid.trim())
    }
    return this.getSettings(defaults)
  }

  close() {
    this.db.close()
  }
}
