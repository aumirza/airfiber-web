import { createHmac, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  extractDisplayNumber,
  normalizePhoneNumber,
  type ApiKeyRecord,
  type CallAction,
  type CallRecord,
  type CreateCallRequest,
  type GatewayEventMessage,
  type LineStatusResponse,
  type VoiceApiSettings,
} from '@airfiber/protocol'
import { CallActionRunner } from './action-runner'
import { GatewayApiError, GatewayClient, type GatewayAudioHandle } from './gateway-client'
import { StereoCallRecorder } from './recorder'
import { CallStore } from './store'
import { isTwimlContent, parseTwiml } from './twiml'
import {
  formatTwilioCall,
  formatTwilioDate,
  formatTwilioError,
  generateCallSid,
  generateRecordingSid,
  mapToTwilioStatus,
  parseRequestParams,
} from './twilio'
import { deliverStatusCallback, fetchWebhookActions, normalizeActionsResponse, type WebhookFormat } from './webhooks'

export interface VoiceApiServerOptions {
  port?: number
  hostname?: string
  gatewayUrl?: string
  gatewaySecret?: string
  apiToken?: string
  adminPassword?: string
  accountSid?: string
  inboundWebhookUrl?: string
  inboundWebhookFormat?: WebhookFormat
  inboundWebhookTimeoutMs?: number
  inboundFallback?: 'ring_browser' | 'reject'
  webhookSecret?: string
  dbPath?: string
  recordingsDir?: string
  uiDistDir?: string
  defaultMaxDurationSeconds?: number
}

interface ActiveApiCall {
  callId: string
  accountSid: string
  gatewayCallId: string
  token: string
  direction: 'incoming' | 'outgoing'
  from: string
  to: string
  webhookUrl?: string
  webhookFormat: WebhookFormat
  actions?: CallAction[]
  statusCallbackUrl?: string
  metadata: Record<string, unknown> | null
  record: boolean
  startedAt: number
  answeredAt: number | null
  mediaStarted: boolean
  apiKeyId: string | null
  apiKeyName: string | null
  audio?: GatewayAudioHandle
  runner?: CallActionRunner
  recorder?: StereoCallRecorder
  maxDurationTimer?: ReturnType<typeof setTimeout>
}

interface AuthResult {
  ok: boolean
  apiKey: ApiKeyRecord | null
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

function jsonResponse(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extraHeaders },
  })
}

function extractAuthSecret(req: Request): string | null {
  const auth = req.headers.get('Authorization') || ''
  if (auth.startsWith('Bearer ')) {
    return auth.slice(7).trim() || null
  }
  if (auth.startsWith('Basic ')) {
    try {
      const decoded = Buffer.from(auth.slice(6).trim(), 'base64').toString('utf8')
      const sep = decoded.indexOf(':')
      if (sep === -1) return null
      return decoded.slice(sep + 1) || null
    } catch {
      return null
    }
  }
  return null
}

function parseCookies(req: Request): Record<string, string> {
  const header = req.headers.get('Cookie') || ''
  const out: Record<string, string> = {}
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx === -1) continue
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim())
  }
  return out
}

export function createVoiceApiServer(options: VoiceApiServerOptions = {}) {
  const gatewayUrl = options.gatewayUrl ?? process.env.GATEWAY_URL ?? 'http://127.0.0.1:8087'
  const gatewaySecret = options.gatewaySecret ?? process.env.GATEWAY_SECRET ?? ''
  const envApiToken = (options.apiToken ?? process.env.API_TOKEN ?? '').trim()
  const adminPassword = (options.adminPassword ?? process.env.ADMIN_PASSWORD ?? '').trim()
  const adminCookieSecret = adminPassword
    ? createHmac('sha256', 'airfiber-admin-v1').update(adminPassword).digest('hex')
    : ''

  const defaultSettings: VoiceApiSettings = {
    inboundWebhookUrl: (options.inboundWebhookUrl ?? process.env.INBOUND_WEBHOOK_URL ?? '').trim(),
    inboundWebhookFormat:
      options.inboundWebhookFormat ?? (process.env.INBOUND_WEBHOOK_FORMAT === 'twilio' ? 'twilio' : 'json'),
    inboundFallback:
      options.inboundFallback ?? (process.env.INBOUND_FALLBACK === 'reject' ? 'reject' : 'ring_browser'),
    webhookSecret: (options.webhookSecret ?? process.env.WEBHOOK_SECRET ?? '').trim(),
    defaultMaxDurationSeconds:
      options.defaultMaxDurationSeconds ?? Number(process.env.MAX_CALL_DURATION_SECONDS || 3600),
    accountSid: (options.accountSid ?? process.env.TWILIO_ACCOUNT_SID ?? 'AC00000000000000000000000000000000').trim(),
  }

  const inboundWebhookTimeoutMs =
    options.inboundWebhookTimeoutMs ?? Number(process.env.INBOUND_WEBHOOK_TIMEOUT_MS || 2500)
  const recordingsDir = options.recordingsDir ?? process.env.RECORDINGS_DIR ?? 'data/recordings'
  const defaultUiDist = resolve(fileURLToPath(new URL('../dist-ui', import.meta.url)))
  const uiDistDir = resolve(options.uiDistDir ?? process.env.UI_DIST_DIR ?? defaultUiDist)

  const store = new CallStore(options.dbPath ?? process.env.VOICE_API_DB_PATH ?? 'data/voice-api.db')
  const gateway = new GatewayClient(gatewayUrl, gatewaySecret)

  let activeCall: ActiveApiCall | null = null
  const handledIncomingIds = new Set<string>()

  const getRuntimeSettings = () => store.getSettings(defaultSettings)

  function isAdminAuthenticated(req: Request): boolean {
    if (!adminPassword) return true
    const cookies = parseCookies(req)
    const token = cookies.afw_admin || ''
    return Boolean(token && constantTimeEquals(token, adminCookieSecret))
  }

  function checkApiAuth(req: Request): AuthResult {
    const provided = extractAuthSecret(req)
    if (!provided) {
      return { ok: false, apiKey: null }
    }
    if (envApiToken && constantTimeEquals(provided, envApiToken)) {
      return { ok: true, apiKey: null }
    }
    const matched = store.verifyApiKey(provided)
    if (matched) {
      return { ok: true, apiKey: matched }
    }
    return { ok: false, apiKey: null }
  }

  function emitStatusWebhook(
    call: Pick<
      ActiveApiCall,
      'callId' | 'accountSid' | 'direction' | 'from' | 'to' | 'statusCallbackUrl' | 'webhookFormat' | 'metadata'
    >,
    event: string,
    extra: { status?: CallRecord['status']; duration?: number | null; sipCode?: number; reason?: string; digit?: string } = {},
  ) {
    if (!call.statusCallbackUrl) return
    const secret = getRuntimeSettings().webhookSecret || undefined
    if (call.webhookFormat === 'twilio') {
      const twilioStatus = extra.status ? mapToTwilioStatus(extra.status, extra.sipCode) : 'in-progress'
      deliverStatusCallback(
        call.statusCallbackUrl,
        {
          CallSid: call.callId,
          AccountSid: call.accountSid,
          From: call.from,
          To: call.to,
          Direction: call.direction === 'incoming' ? 'inbound' : 'outbound-api',
          CallStatus: twilioStatus,
          ...(extra.duration !== undefined && extra.duration !== null ? { CallDuration: String(extra.duration) } : {}),
          ...(extra.digit ? { Digits: extra.digit } : {}),
        },
        { secret, format: 'twilio' },
      )
      return
    }
    deliverStatusCallback(
      call.statusCallbackUrl,
      {
        event,
        callId: call.callId,
        direction: call.direction,
        from: call.from,
        to: call.to,
        metadata: call.metadata,
        timestamp: new Date().toISOString(),
        ...extra,
      },
      { secret, format: 'json' },
    )
  }

  function cleanupActiveCall(call: ActiveApiCall, reason = 'completed', sipCode = 0, remoteReason = '') {
    if (activeCall !== call) return
    activeCall = null
    if (call.maxDurationTimer) {
      clearTimeout(call.maxDurationTimer)
      call.maxDurationTimer = undefined
    }
    call.runner?.close(reason)
    call.audio?.close()
    const recordingPath = call.recorder?.close() ?? null

    const endedAt = Date.now()
    const duration = call.answeredAt ? Math.max(0, Math.floor((endedAt - call.answeredAt) / 1000)) : null
    const finalStatus: CallRecord['status'] =
      reason === 'rejected'
        ? 'rejected'
        : call.answeredAt
          ? 'completed'
          : call.direction === 'incoming'
            ? 'missed'
            : sipCode >= 400
              ? 'failed'
              : 'unanswered'

    store.update(call.callId, {
      status: finalStatus,
      sipCode,
      reason: remoteReason || reason,
      endedAt,
      duration,
      recordingPath,
    })

    emitStatusWebhook(call, finalStatus === 'failed' ? 'call.failed' : 'call.completed', {
      status: finalStatus,
      duration,
      sipCode,
      reason: remoteReason || reason,
    })
  }

  async function startCallMedia(call: ActiveApiCall) {
    if (activeCall !== call || call.mediaStarted) return
    call.mediaStarted = true
    call.answeredAt = Date.now()
    store.update(call.callId, { status: 'active', answeredAt: call.answeredAt })
    emitStatusWebhook(call, 'call.answered', { status: 'active' })

    const webhookSecret = getRuntimeSettings().webhookSecret || undefined

    try {
      let actions = call.actions ?? []
      if (call.webhookUrl && actions.length === 0) {
        const payload =
          call.webhookFormat === 'twilio'
            ? {
                CallSid: call.callId,
                AccountSid: call.accountSid,
                From: call.from,
                To: call.to,
                Direction: call.direction === 'incoming' ? 'inbound' : 'outbound-api',
                CallStatus: 'in-progress',
              }
            : {
                event: 'call.answered',
                callId: call.callId,
                direction: call.direction,
                from: call.from,
                to: call.to,
                metadata: call.metadata,
              }
        actions = await fetchWebhookActions(call.webhookUrl, payload, {
          timeoutMs: 4000,
          secret: webhookSecret,
          format: call.webhookFormat,
        })
      }

      if (activeCall !== call) return
      if (actions.length === 0) return

      if (call.record) {
        call.recorder = new StereoCallRecorder(join(recordingsDir, `${call.callId}.wav`))
      }

      const audio = await gateway.openAudioStream(call.gatewayCallId, call.token, {
        onRemoteAudio: (pcm16k) => {
          call.runner?.onRemoteAudio(pcm16k)
        },
        onClose: () => {
          if (activeCall === call) {
            cleanupActiveCall(call, 'audio_closed')
          }
        },
      })
      if (activeCall !== call) {
        audio.close()
        return
      }
      call.audio = audio

      const runner = new CallActionRunner({
        callId: call.callId,
        accountSid: call.accountSid,
        from: call.from,
        to: call.to,
        direction: call.direction,
        webhookFormat: call.webhookFormat,
        webhookSecret,
        audio,
        recorder: call.recorder,
        sendDtmf: async (digits) => {
          await gateway.dtmf(call.gatewayCallId, call.token, digits)
        },
        hangup: async () => {
          await gateway.hangup(call.gatewayCallId, call.token).catch(() => {})
        },
        transferToBrowser: async () => {
          await gateway.release(call.gatewayCallId, call.token)
          cleanupActiveCall(call, 'transferred_to_browser')
        },
      })
      call.runner = runner

      await runner.run(actions)
      if (activeCall === call) {
        await gateway.hangup(call.gatewayCallId, call.token).catch(() => {})
      }
    } catch (error) {
      console.error(`[voice-api] Call ${call.callId} media/action error:`, error)
      if (activeCall === call) {
        await gateway.hangup(call.gatewayCallId, call.token).catch(() => {})
        cleanupActiveCall(call, error instanceof Error ? error.message : 'action_error')
      }
    }
  }

  async function placeOutboundCall(params: {
    to: string
    accountSid: string
    callId: string
    idempotencyKey: string | null
    webhookUrl?: string
    webhookFormat: WebhookFormat
    actions?: CallAction[]
    statusCallbackUrl?: string
    maxDurationSeconds?: number
    record: boolean
    metadata: Record<string, unknown> | null
    apiKey: ApiKeyRecord | null
    label: string
  }): Promise<CallRecord> {
    if (activeCall) {
      throw new GatewayApiError('Call active via API', 409, 'LINE_BUSY', 'api', activeCall.callId)
    }

    const token = `api_${crypto.randomUUID().replace(/-/g, '')}`
    const gwStatus = await gateway.dial(params.to, token, params.label)
    const gatewayCallId = gwStatus.call.id
    if (!gatewayCallId) {
      throw new GatewayApiError('Call ended immediately during setup', 409, 'CALL_UNAVAILABLE')
    }

    const now = Date.now()
    const maxDur = params.maxDurationSeconds ?? getRuntimeSettings().defaultMaxDurationSeconds
    const call: ActiveApiCall = {
      callId: params.callId,
      accountSid: params.accountSid,
      gatewayCallId,
      token,
      direction: 'outgoing',
      from: gwStatus.line,
      to: params.to,
      webhookUrl: params.webhookUrl,
      webhookFormat: params.webhookFormat,
      actions: params.actions,
      statusCallbackUrl: params.statusCallbackUrl,
      metadata: params.metadata,
      record: params.record,
      startedAt: now,
      answeredAt: null,
      mediaStarted: false,
      apiKeyId: params.apiKey?.id ?? null,
      apiKeyName: params.apiKey?.name ?? null,
    }
    activeCall = call

    const record = store.create({
      id: params.callId,
      gatewayCallId,
      idempotencyKey: params.idempotencyKey,
      direction: 'outgoing',
      from: gwStatus.line,
      to: params.to,
      status: gwStatus.call.state === 'active' ? 'active' : 'dialing',
      sipCode: 0,
      reason: '',
      startedAt: now,
      answeredAt: null,
      endedAt: null,
      duration: null,
      record: params.record,
      recordingPath: null,
      apiKeyId: call.apiKeyId,
      apiKeyName: call.apiKeyName,
      metadata: params.metadata,
    })

    if (maxDur > 0) {
      call.maxDurationTimer = setTimeout(() => {
        if (activeCall === call) {
          void gateway.hangup(call.gatewayCallId, call.token).catch(() => {})
        }
      }, maxDur * 1000)
      if (typeof call.maxDurationTimer.unref === 'function') call.maxDurationTimer.unref()
    }

    emitStatusWebhook(call, 'call.dialing', { status: 'dialing' })
    if (gwStatus.call.state === 'active') {
      void startCallMedia(call)
    }

    return record
  }

  async function handleIncomingCall(gatewayCallId: string, remote: string, line: string) {
    const settings = getRuntimeSettings()
    if (!settings.inboundWebhookUrl || handledIncomingIds.has(gatewayCallId) || activeCall) return
    handledIncomingIds.add(gatewayCallId)
    if (handledIncomingIds.size > 200) {
      const first = handledIncomingIds.values().next().value
      if (first) handledIncomingIds.delete(first)
    }

    const callId = generateCallSid()
    const from = extractDisplayNumber(remote)
    const token = `api_${crypto.randomUUID().replace(/-/g, '')}`

    let actions: CallAction[] = []
    try {
      const payload =
        settings.inboundWebhookFormat === 'twilio'
          ? {
              CallSid: callId,
              AccountSid: settings.accountSid,
              From: from,
              To: line,
              Direction: 'inbound',
              CallStatus: 'ringing',
            }
          : {
              event: 'call.incoming',
              callId,
              from,
              to: line,
              direction: 'incoming',
              timestamp: new Date().toISOString(),
            }
      actions = await fetchWebhookActions(settings.inboundWebhookUrl, payload, {
        timeoutMs: inboundWebhookTimeoutMs,
        secret: settings.webhookSecret || undefined,
        format: settings.inboundWebhookFormat,
      })
    } catch (error) {
      console.warn(`[voice-api] Inbound webhook failed (${settings.inboundFallback}):`, error)
      if (settings.inboundFallback === 'ring_browser') return
      actions = [{ action: 'reject', reason: 'decline' }]
    }

    if (actions.length === 0 || actions[0].action === 'ring_browser') {
      return
    }

    if (actions[0].action === 'reject') {
      const statusCode = actions[0].reason === 'busy' ? 486 : 603
      store.create({
        id: callId,
        gatewayCallId,
        idempotencyKey: null,
        direction: 'incoming',
        from,
        to: line,
        status: 'rejected',
        sipCode: statusCode,
        reason: actions[0].reason ?? 'decline',
        startedAt: Date.now(),
        answeredAt: null,
        endedAt: Date.now(),
        duration: null,
        record: false,
        recordingPath: null,
        apiKeyId: null,
        apiKeyName: null,
        metadata: null,
      })
      await gateway.hangup(gatewayCallId, token, statusCode).catch(() => {})
      return
    }

    const now = Date.now()
    const call: ActiveApiCall = {
      callId,
      accountSid: settings.accountSid,
      gatewayCallId,
      token,
      direction: 'incoming',
      from,
      to: line,
      webhookFormat: settings.inboundWebhookFormat,
      actions,
      metadata: null,
      record: false,
      startedAt: now,
      answeredAt: null,
      mediaStarted: false,
      apiKeyId: null,
      apiKeyName: null,
    }
    activeCall = call
    store.create({
      id: callId,
      gatewayCallId,
      idempotencyKey: null,
      direction: 'incoming',
      from,
      to: line,
      status: 'ringing',
      sipCode: 0,
      reason: '',
      startedAt: now,
      answeredAt: null,
      endedAt: null,
      duration: null,
      record: false,
      recordingPath: null,
      apiKeyId: null,
      apiKeyName: null,
      metadata: null,
    })

    if (settings.defaultMaxDurationSeconds > 0) {
      call.maxDurationTimer = setTimeout(() => {
        if (activeCall === call) {
          void gateway.hangup(call.gatewayCallId, call.token).catch(() => {})
        }
      }, settings.defaultMaxDurationSeconds * 1000)
      if (typeof call.maxDurationTimer.unref === 'function') call.maxDurationTimer.unref()
    }

    try {
      const answeredStatus = await gateway.answer(gatewayCallId, token, 'Inbound API webhook')
      if (answeredStatus.call.state === 'active') {
        void startCallMedia(call)
      }
    } catch (error) {
      cleanupActiveCall(call, error instanceof Error ? error.message : 'answer_failed')
    }
  }

  const unsubscribeEvents = gateway.onEvent((event: GatewayEventMessage) => {
    if (event.type === 'incoming') {
      void handleIncomingCall(event.callId, event.remote, event.line)
      return
    }
    if (event.type === 'dtmf' && activeCall && activeCall.gatewayCallId === event.callId) {
      activeCall.runner?.onDtmf(event.digit)
      emitStatusWebhook(activeCall, 'call.dtmf', { digit: event.digit })
      return
    }
    if (event.type === 'status' && activeCall) {
      const call = activeCall
      const gwCall = event.status.call
      if (gwCall.state === 'idle' || (gwCall.id && gwCall.id !== call.gatewayCallId)) {
        cleanupActiveCall(call, gwCall.reason || 'completed', gwCall.statusCode, gwCall.reason)
      } else if (gwCall.id === call.gatewayCallId) {
        if (gwCall.state === 'ringing' && !call.answeredAt) {
          store.update(call.callId, { status: 'ringing' })
          emitStatusWebhook(call, 'call.ringing', { status: 'ringing' })
        } else if (gwCall.state === 'active' && !call.mediaStarted) {
          void startCallMedia(call)
        }
      }
    }
  })

  gateway.start()

  function serveUiStatic(pathname: string): Response | null {
    if (!existsSync(uiDistDir)) return null
    const cleaned = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
    const candidate = resolve(uiDistDir, cleaned)
    if (candidate.startsWith(uiDistDir) && existsSync(candidate) && statSync(candidate).isFile()) {
      const ext = extname(candidate).toLowerCase()
      return new Response(readFileSync(candidate), {
        status: 200,
        headers: {
          'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
          'Cache-Control': cleaned.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
        },
      })
    }
    // SPA fallback for TanStack Router client routes (/keys, /calls, /playground, /settings)
    const indexPath = join(uiDistDir, 'index.html')
    if (existsSync(indexPath)) {
      return new Response(readFileSync(indexPath), {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' },
      })
    }
    return null
  }

  const server = Bun.serve({
    port: options.port ?? Number(process.env.VOICE_API_PORT || 8089),
    hostname: options.hostname ?? (process.env.VOICE_API_HOST || '0.0.0.0'),

    async fetch(req) {
      const url = new URL(req.url)

      // Public health probe
      if (req.method === 'GET' && url.pathname === '/v1/health') {
        try {
          const gwStatus = await gateway.getStatus()
          return jsonResponse({ ok: true, gatewayConnected: true, sipReady: gwStatus.registered })
        } catch {
          return jsonResponse({ ok: true, gatewayConnected: false, sipReady: false })
        }
      }

      // =========================================================================
      // Dashboard Admin API (/admin/*)
      // =========================================================================
      if (url.pathname.startsWith('/admin/')) {
        if (req.method === 'GET' && url.pathname === '/admin/session') {
          return jsonResponse({
            authRequired: Boolean(adminPassword),
            authenticated: isAdminAuthenticated(req),
          })
        }

        if (req.method === 'POST' && url.pathname === '/admin/login') {
          const body = (await req.json().catch(() => null)) as { password?: string } | null
          if (!adminPassword || (body?.password && constantTimeEquals(body.password, adminPassword))) {
            return jsonResponse(
              { ok: true },
              200,
              adminPassword
                ? { 'Set-Cookie': `afw_admin=${encodeURIComponent(adminCookieSecret)}; Path=/; HttpOnly; SameSite=Lax` }
                : undefined,
            )
          }
          return jsonResponse({ error: 'Invalid admin password' }, 401)
        }

        if (req.method === 'POST' && url.pathname === '/admin/logout') {
          return jsonResponse({ ok: true }, 200, {
            'Set-Cookie': 'afw_admin=; Path=/; HttpOnly; Max-Age=0; SameSite=Lax',
          })
        }

        if (!isAdminAuthenticated(req)) {
          return jsonResponse({ error: 'Admin authentication required' }, 401)
        }

        if (req.method === 'GET' && url.pathname === '/admin/overview') {
          let line: LineStatusResponse = {
            registered: false,
            registrationStatus: 'SIP gateway unreachable',
            line: '',
            busy: Boolean(activeCall),
            ownerKind: activeCall ? 'api' : null,
            activeCallId: activeCall?.callId ?? null,
          }
          let gatewayConnected = false
          try {
            const status = await gateway.getStatus()
            gatewayConnected = true
            line = {
              registered: status.registered,
              registrationStatus: status.registrationStatus,
              line: status.line,
              busy: status.call.state !== 'idle' || activeCall !== null,
              ownerKind: status.call.ownerKind ?? (activeCall ? 'api' : null),
              activeCallId: activeCall?.callId ?? status.call.id,
            }
          } catch {
            /* gateway offline */
          }

          const activeKeyCount = store.countActiveApiKeys()
          const keys = store.listApiKeys()
          return jsonResponse({
            gatewayConnected,
            line,
            activeCall: activeCall
              ? {
                  id: activeCall.callId,
                  direction: activeCall.direction,
                  from: activeCall.from,
                  to: activeCall.to,
                  startedAt: activeCall.startedAt,
                  answeredAt: activeCall.answeredAt,
                  apiKeyName: activeCall.apiKeyName,
                  record: activeCall.record,
                }
              : null,
            stats: store.stats(),
            auth: {
              apiAuthEnforced: true,
              envApiTokenSet: Boolean(envApiToken),
              activeKeys: activeKeyCount,
              totalKeys: keys.length,
            },
            settings: getRuntimeSettings(),
            recentCalls: store.list(8, 0),
          })
        }

        // API Keys CRUD
        if (req.method === 'GET' && url.pathname === '/admin/keys') {
          return jsonResponse({
            keys: store.listApiKeys(),
            apiAuthEnforced: true,
            envApiTokenSet: Boolean(envApiToken),
          })
        }

        if (req.method === 'POST' && url.pathname === '/admin/keys') {
          const body = (await req.json().catch(() => null)) as { name?: string; notes?: string } | null
          if (!body?.name || !body.name.trim()) {
            return jsonResponse({ error: 'Key name is required' }, 400)
          }
          try {
            const created = store.createApiKey(body.name, body.notes ?? '')
            return jsonResponse(created, 201)
          } catch (error) {
            return jsonResponse({ error: (error as Error).message }, 400)
          }
        }

        const keyRevokeMatch = url.pathname.match(/^\/admin\/keys\/([^/]+)\/revoke$/)
        if (req.method === 'POST' && keyRevokeMatch) {
          const revoked = store.revokeApiKey(keyRevokeMatch[1])
          if (!revoked) return jsonResponse({ error: 'Key not found' }, 404)
          return jsonResponse({ key: revoked })
        }

        const keyDeleteMatch = url.pathname.match(/^\/admin\/keys\/([^/]+)$/)
        if (req.method === 'DELETE' && keyDeleteMatch) {
          const deleted = store.deleteApiKey(keyDeleteMatch[1])
          if (!deleted) return jsonResponse({ error: 'Key not found' }, 404)
          return jsonResponse({ ok: true })
        }

        // Calls list & playground dial & live controls
        if (req.method === 'GET' && url.pathname === '/admin/calls') {
          const limit = Number(url.searchParams.get('limit') || 100)
          const offset = Number(url.searchParams.get('offset') || 0)
          const direction = url.searchParams.get('direction') || undefined
          const status = url.searchParams.get('status') || undefined
          const apiKeyId = url.searchParams.get('apiKeyId') || undefined
          const q = url.searchParams.get('q') || undefined
          return jsonResponse({ calls: store.list(limit, offset, { direction, status, apiKeyId, q }) })
        }

        if (req.method === 'POST' && url.pathname === '/admin/calls') {
          const body = (await req.json().catch(() => null)) as {
            to?: string
            mode?: 'actions' | 'twiml' | 'webhook'
            actions?: CallAction[]
            twiml?: string
            webhookUrl?: string
            webhookFormat?: WebhookFormat
            statusCallbackUrl?: string
            record?: boolean
            maxDurationSeconds?: number
          } | null
          if (!body?.to) return jsonResponse({ error: 'Enter a destination phone number' }, 400)
          let normalizedTo: string
          try {
            normalizedTo = normalizePhoneNumber(body.to)
          } catch (error) {
            return jsonResponse({ error: (error as Error).message }, 400)
          }
          let actions: CallAction[] | undefined = body.actions
          let webhookFormat: WebhookFormat = body.webhookFormat ?? 'json'
          if (body.mode === 'twiml' || body.twiml) {
            try {
              actions = parseTwiml(body.twiml || '')
              webhookFormat = 'twilio'
            } catch (error) {
              return jsonResponse({ error: (error as Error).message }, 400)
            }
          }
          if (!body.webhookUrl && (!actions || actions.length === 0)) {
            return jsonResponse({ error: 'Provide actions, TwiML XML, or a webhook URL' }, 400)
          }
          try {
            const record = await placeOutboundCall({
              to: normalizedTo,
              accountSid: getRuntimeSettings().accountSid,
              callId: generateCallSid(),
              idempotencyKey: null,
              webhookUrl: body.webhookUrl,
              webhookFormat,
              actions,
              statusCallbackUrl: body.statusCallbackUrl,
              maxDurationSeconds: body.maxDurationSeconds,
              record: Boolean(body.record),
              metadata: { source: 'dashboard-playground' },
              apiKey: null,
              label: 'Dashboard Playground',
            })
            return jsonResponse(record, 201)
          } catch (error) {
            if (error instanceof GatewayApiError) {
              return jsonResponse(
                { error: error.message, code: error.code, ownerKind: error.ownerKind, activeCallId: error.activeCallId },
                error.status,
              )
            }
            return jsonResponse({ error: (error as Error).message }, 503)
          }
        }

        const adminCallMatch = url.pathname.match(/^\/admin\/calls\/([^/]+)\/(hangup|dtmf|transfer|recording)$/)
        if (adminCallMatch) {
          const [, callId, action] = adminCallMatch
          if (req.method === 'GET' && action === 'recording') {
            const record = store.findById(callId)
            if (!record?.recordingPath || !existsSync(record.recordingPath)) {
              return jsonResponse({ error: 'Recording not found' }, 404)
            }
            return new Response(readFileSync(record.recordingPath), {
              status: 200,
              headers: { 'Content-Type': 'audio/wav', 'Cache-Control': 'no-store' },
            })
          }
          if (req.method === 'POST' && action === 'hangup') {
            if (!activeCall || activeCall.callId !== callId) {
              return jsonResponse({ error: 'Call is not active' }, 409)
            }
            const current = activeCall
            await gateway.hangup(current.gatewayCallId, current.token).catch(() => {})
            cleanupActiveCall(current, 'dashboard_hangup')
            return jsonResponse({ ok: true })
          }
          if (req.method === 'POST' && action === 'dtmf') {
            if (!activeCall || activeCall.callId !== callId) {
              return jsonResponse({ error: 'Call is not active' }, 409)
            }
            const body = (await req.json().catch(() => null)) as { digits?: string } | null
            if (!body?.digits) return jsonResponse({ error: 'Missing digits' }, 400)
            await gateway.dtmf(activeCall.gatewayCallId, activeCall.token, body.digits)
            return jsonResponse({ ok: true })
          }
          if (req.method === 'POST' && action === 'transfer') {
            if (!activeCall || activeCall.callId !== callId) {
              return jsonResponse({ error: 'Call is not active' }, 409)
            }
            const current = activeCall
            await gateway.release(current.gatewayCallId, current.token)
            cleanupActiveCall(current, 'transferred_to_browser')
            return jsonResponse({ ok: true })
          }
        }

        // Settings & Webhook tester
        if (req.method === 'GET' && url.pathname === '/admin/settings') {
          return jsonResponse({ settings: getRuntimeSettings() })
        }

        if (req.method === 'PUT' && url.pathname === '/admin/settings') {
          const body = (await req.json().catch(() => null)) as Partial<VoiceApiSettings> | null
          if (!body) return jsonResponse({ error: 'Invalid settings JSON' }, 400)
          const updated = store.saveSettings(body, defaultSettings)
          return jsonResponse({ settings: updated })
        }

        if (req.method === 'POST' && url.pathname === '/admin/settings/test-webhook') {
          const body = (await req.json().catch(() => null)) as {
            url?: string
            format?: WebhookFormat
          } | null
          const settings = getRuntimeSettings()
          const targetUrl = (body?.url ?? settings.inboundWebhookUrl).trim()
          const format = body?.format ?? settings.inboundWebhookFormat
          if (!targetUrl) return jsonResponse({ error: 'Enter a webhook URL to test' }, 400)

          const started = performance.now()
          try {
            const payload =
              format === 'twilio'
                ? new URLSearchParams({
                    CallSid: 'CA_TEST_WEBHOOK_000000000000000000',
                    AccountSid: settings.accountSid,
                    From: '09876543210',
                    To: gateway.status?.line || '910000000000',
                    Direction: 'inbound',
                    CallStatus: 'ringing',
                  }).toString()
                : JSON.stringify({
                    event: 'call.incoming',
                    callId: 'CA_TEST_WEBHOOK_000000000000000000',
                    from: '09876543210',
                    to: gateway.status?.line || '910000000000',
                    direction: 'incoming',
                    test: true,
                    timestamp: new Date().toISOString(),
                  })
            const res = await fetch(targetUrl, {
              method: 'POST',
              headers: {
                'Content-Type': format === 'twilio' ? 'application/x-www-form-urlencoded' : 'application/json',
              },
              body: payload,
              signal: AbortSignal.timeout(4000),
            })
            const rawBody = await res.text()
            const latencyMs = Math.round(performance.now() - started)
            let parsedActions: CallAction[] = []
            let parseError: string | null = null
            if (rawBody.trim()) {
              try {
                parsedActions = isTwimlContent(rawBody, res.headers.get('content-type'))
                  ? parseTwiml(rawBody)
                  : normalizeActionsResponse(JSON.parse(rawBody) as CallAction[])
              } catch (err) {
                parseError = err instanceof Error ? err.message : 'Could not parse actions'
              }
            }
            return jsonResponse({
              ok: res.ok && !parseError,
              status: res.status,
              latencyMs,
              contentType: res.headers.get('content-type') || '',
              parsedActions,
              parseError,
              rawBody: rawBody.slice(0, 4000),
            })
          } catch (err) {
            return jsonResponse({
              ok: false,
              status: 0,
              latencyMs: Math.round(performance.now() - started),
              error: err instanceof Error ? err.message : 'Request failed',
            })
          }
        }

        return jsonResponse({ error: 'Admin route not found' }, 404)
      }

      // =========================================================================
      // Authenticated Voice API (/v1/* & /2010-04-01/*)
      // =========================================================================
      const isApiPath = url.pathname.startsWith('/v1/') || url.pathname.startsWith('/2010-04-01/')
      if (isApiPath) {
        const auth = checkApiAuth(req)
        if (!auth.ok) {
          return jsonResponse(
            url.pathname.startsWith('/2010-04-01/')
              ? formatTwilioError(401, 'Authenticate', 20003)
              : { error: 'Unauthorized', code: 'UNAUTHORIZED' },
            401,
          )
        }

        // ---- Twilio Drop-In REST Compatibility Layer ----
        const twilioCallsMatch = url.pathname.match(/^\/2010-04-01\/Accounts\/([^/]+)\/Calls(?:\.json)?$/)
        if (twilioCallsMatch) {
          const accountSid = twilioCallsMatch[1]

          if (req.method === 'GET') {
            const pageSize = Number(url.searchParams.get('PageSize') || 50)
            const page = Number(url.searchParams.get('Page') || 0)
            const calls = store.list(pageSize, page * pageSize).map((r) => formatTwilioCall(r, accountSid))
            return jsonResponse({
              calls,
              page,
              page_size: pageSize,
              uri: url.pathname + url.search,
            })
          }

          if (req.method === 'POST') {
            const params = await parseRequestParams(req)
            const toRaw = params.To || params.to || ''
            if (!toRaw) {
              return jsonResponse(formatTwilioError(400, 'A "To" phone number is required', 21201), 400)
            }
            let normalizedTo: string
            try {
              normalizedTo = normalizePhoneNumber(toRaw)
            } catch (error) {
              return jsonResponse(formatTwilioError(400, (error as Error).message, 21211), 400)
            }

            const twimlRaw = params.Twiml || params.twiml
            const webhookUrl = params.Url || params.url
            const statusCallback = params.StatusCallback || params.statusCallback
            const sendDigits = params.SendDigits || params.sendDigits
            const recordFlag = (params.Record || params.record || '').toLowerCase() === 'true'
            const timeLimit = params.TimeLimit ? Number(params.TimeLimit) : undefined

            let actions: CallAction[] | undefined
            if (twimlRaw) {
              try {
                actions = parseTwiml(twimlRaw)
              } catch (error) {
                return jsonResponse(formatTwilioError(400, (error as Error).message, 12100), 400)
              }
            }
            if (sendDigits) {
              actions = [{ action: 'dtmf', digits: sendDigits }, ...(actions ?? [])]
            }
            if (!webhookUrl && (!actions || actions.length === 0)) {
              return jsonResponse(formatTwilioError(400, 'Provide either "Url" or "Twiml"', 21205), 400)
            }

            try {
              const record = await placeOutboundCall({
                to: normalizedTo,
                accountSid,
                callId: generateCallSid(),
                idempotencyKey: req.headers.get('Idempotency-Key')?.trim() || null,
                webhookUrl,
                webhookFormat: 'twilio',
                actions,
                statusCallbackUrl: statusCallback,
                maxDurationSeconds: timeLimit && Number.isFinite(timeLimit) ? timeLimit : undefined,
                record: recordFlag,
                metadata: null,
                apiKey: auth.apiKey,
                label: auth.apiKey ? `Twilio (${auth.apiKey.name})` : 'Twilio SDK call',
              })
              return jsonResponse(formatTwilioCall(record, accountSid), 201)
            } catch (error) {
              if (error instanceof GatewayApiError) {
                return jsonResponse(
                  {
                    ...formatTwilioError(error.status, error.message, error.code === 'LINE_BUSY' ? 21220 : 20001),
                    ownerKind: error.ownerKind ?? null,
                    activeCallId: error.activeCallId ?? null,
                  },
                  error.status,
                )
              }
              return jsonResponse(
                formatTwilioError(503, error instanceof Error ? error.message : 'SIP gateway unavailable', 30001),
                503,
              )
            }
          }
        }

        const twilioCallItemMatch = url.pathname.match(
          /^\/2010-04-01\/Accounts\/([^/]+)\/Calls\/([^/.]+)(?:\.json)?$/,
        )
        if (twilioCallItemMatch) {
          const [, accountSid, callSid] = twilioCallItemMatch
          const record = store.findById(callSid)
          if (!record) return jsonResponse(formatTwilioError(404, `Call ${callSid} not found`, 20404), 404)

          if (req.method === 'GET') {
            return jsonResponse(formatTwilioCall(record, accountSid))
          }

          if (req.method === 'POST') {
            const params = await parseRequestParams(req)
            const statusReq = (params.Status || params.status || '').toLowerCase()
            const twimlRaw = params.Twiml || params.twiml
            const nextUrl = params.Url || params.url

            if (statusReq === 'completed' || statusReq === 'canceled') {
              if (!activeCall || activeCall.callId !== callSid) {
                return jsonResponse(formatTwilioError(409, 'Call is not active', 21220), 409)
              }
              const current = activeCall
              await gateway.hangup(current.gatewayCallId, current.token).catch(() => {})
              cleanupActiveCall(current, 'api_hangup')
              return jsonResponse(formatTwilioCall(store.findById(callSid) ?? record, accountSid))
            }

            if (twimlRaw || nextUrl) {
              if (!activeCall || activeCall.callId !== callSid) {
                return jsonResponse(formatTwilioError(409, 'Call is not active', 21220), 409)
              }
              let nextActions: CallAction[] = []
              if (twimlRaw) {
                nextActions = parseTwiml(twimlRaw)
              } else if (nextUrl) {
                nextActions = await fetchWebhookActions(
                  nextUrl,
                  {
                    CallSid: activeCall.callId,
                    AccountSid: accountSid,
                    From: activeCall.from,
                    To: activeCall.to,
                    Direction: activeCall.direction === 'incoming' ? 'inbound' : 'outbound-api',
                    CallStatus: 'in-progress',
                  },
                  { timeoutMs: 4000, secret: getRuntimeSettings().webhookSecret || undefined, format: 'twilio' },
                )
              }
              if (nextActions.length > 0) {
                if (activeCall.runner) void activeCall.runner.run(nextActions)
                else activeCall.actions = nextActions
              }
              return jsonResponse(formatTwilioCall(store.findById(callSid) ?? record, accountSid))
            }

            return jsonResponse(formatTwilioCall(record, accountSid))
          }
        }

        const twilioRecordingsMatch = url.pathname.match(
          /^\/2010-04-01\/Accounts\/([^/]+)\/Calls\/([^/]+)\/Recordings(?:\.json)?$/,
        )
        if (req.method === 'GET' && twilioRecordingsMatch) {
          const [, accountSid, callSid] = twilioRecordingsMatch
          const record = store.findById(callSid)
          if (!record) return jsonResponse(formatTwilioError(404, `Call ${callSid} not found`, 20404), 404)
          const recordings =
            record.recordingPath && existsSync(record.recordingPath)
              ? [
                  {
                    sid: generateRecordingSid(callSid),
                    account_sid: accountSid,
                    call_sid: callSid,
                    duration: record.duration !== null ? String(record.duration) : '0',
                    channels: 2,
                    status: 'completed',
                    date_created: formatTwilioDate(record.endedAt ?? record.startedAt),
                    uri: `/2010-04-01/Accounts/${accountSid}/Recordings/${generateRecordingSid(callSid)}.json`,
                    media_url: `/v1/calls/${callSid}/recording`,
                  },
                ]
              : []
          return jsonResponse({ recordings, page: 0, page_size: 50, uri: url.pathname })
        }

        // ---- Native AirFiber JSON API (/v1/*) ----
        if (req.method === 'GET' && url.pathname === '/v1/line') {
          try {
            const status = await gateway.getStatus()
            const busy = status.call.state !== 'idle' || activeCall !== null
            const payload: LineStatusResponse = {
              registered: status.registered,
              registrationStatus: status.registrationStatus,
              line: status.line,
              busy,
              ownerKind: status.call.ownerKind ?? (activeCall ? 'api' : null),
              activeCallId: activeCall?.callId ?? status.call.id,
            }
            return jsonResponse(payload)
          } catch {
            return jsonResponse({ error: 'SIP gateway is unreachable', code: 'GATEWAY_UNAVAILABLE' }, 503)
          }
        }

        if (req.method === 'GET' && url.pathname === '/v1/calls') {
          const limit = Number(url.searchParams.get('limit') || 50)
          const offset = Number(url.searchParams.get('offset') || 0)
          return jsonResponse({ calls: store.list(limit, offset) })
        }

        if (req.method === 'POST' && url.pathname === '/v1/calls') {
          const idempotencyKey = req.headers.get('Idempotency-Key')?.trim() || null
          if (idempotencyKey) {
            const existing = store.findByIdempotencyKey(idempotencyKey)
            if (existing) return jsonResponse(existing, 200)
          }

          const body = (await req.json().catch(() => null)) as CreateCallRequest | null
          if (!body || typeof body.to !== 'string') {
            return jsonResponse({ error: 'Missing required "to" phone number', code: 'INVALID_REQUEST' }, 400)
          }
          let normalizedTo: string
          try {
            normalizedTo = normalizePhoneNumber(body.to)
          } catch (error) {
            return jsonResponse({ error: (error as Error).message, code: 'INVALID_NUMBER' }, 400)
          }

          if (!body.webhookUrl && (!Array.isArray(body.actions) || body.actions.length === 0)) {
            return jsonResponse(
              { error: 'Provide either "webhookUrl" or a non-empty "actions" array', code: 'INVALID_REQUEST' },
              400,
            )
          }

          try {
            const record = await placeOutboundCall({
              to: normalizedTo,
              accountSid: getRuntimeSettings().accountSid,
              callId: generateCallSid(),
              idempotencyKey,
              webhookUrl: body.webhookUrl,
              webhookFormat: 'json',
              actions: body.actions,
              statusCallbackUrl: body.statusCallbackUrl,
              maxDurationSeconds: body.maxDurationSeconds,
              record: Boolean(body.record),
              metadata: body.metadata ?? null,
              apiKey: auth.apiKey,
              label: auth.apiKey ? `API (${auth.apiKey.name})` : 'Outbound API call',
            })
            return jsonResponse(record, 201)
          } catch (error) {
            if (error instanceof GatewayApiError) {
              return jsonResponse(
                {
                  error: error.message,
                  code: error.code ?? 'GATEWAY_ERROR',
                  ownerKind: error.ownerKind ?? null,
                  activeCallId: error.activeCallId ?? null,
                },
                error.status,
              )
            }
            return jsonResponse(
              { error: error instanceof Error ? error.message : 'Failed to dial', code: 'GATEWAY_UNAVAILABLE' },
              503,
            )
          }
        }

        const match = url.pathname.match(/^\/v1\/calls\/([^/]+)(?:\/(hangup|dtmf|update|recording))?$/)
        if (match) {
          const [, callId, subAction] = match
          const record = store.findById(callId)
          if (!record) return jsonResponse({ error: 'Call not found', code: 'NOT_FOUND' }, 404)

          if (req.method === 'GET' && !subAction) {
            return jsonResponse(record)
          }

          if (req.method === 'GET' && subAction === 'recording') {
            if (!record.recordingPath || !existsSync(record.recordingPath)) {
              return jsonResponse({ error: 'Recording not available', code: 'NOT_FOUND' }, 404)
            }
            const wav = readFileSync(record.recordingPath)
            return new Response(wav, {
              status: 200,
              headers: { 'Content-Type': 'audio/wav', 'Cache-Control': 'no-store' },
            })
          }

          if (req.method === 'POST' && subAction === 'hangup') {
            if (!activeCall || activeCall.callId !== callId) {
              return jsonResponse({ error: 'Call is not active', code: 'CALL_UNAVAILABLE' }, 409)
            }
            const current = activeCall
            try {
              await gateway.hangup(current.gatewayCallId, current.token)
              cleanupActiveCall(current, 'api_hangup')
              return jsonResponse(store.findById(callId))
            } catch (error) {
              return jsonResponse({ error: (error as Error).message }, 409)
            }
          }

          if (req.method === 'POST' && subAction === 'dtmf') {
            if (!activeCall || activeCall.callId !== callId) {
              return jsonResponse({ error: 'Call is not active', code: 'CALL_UNAVAILABLE' }, 409)
            }
            const body = (await req.json().catch(() => null)) as { digits?: unknown } | null
            if (!body || typeof body.digits !== 'string' || !body.digits) {
              return jsonResponse({ error: 'Missing "digits"', code: 'INVALID_REQUEST' }, 400)
            }
            try {
              await gateway.dtmf(activeCall.gatewayCallId, activeCall.token, body.digits)
              return jsonResponse({ ok: true, digits: body.digits })
            } catch (error) {
              return jsonResponse({ error: (error as Error).message }, 409)
            }
          }

          if (req.method === 'POST' && subAction === 'update') {
            if (!activeCall || activeCall.callId !== callId) {
              return jsonResponse({ error: 'Call is not active', code: 'CALL_UNAVAILABLE' }, 409)
            }
            const body = (await req.json().catch(() => null)) as {
              webhookUrl?: string
              actions?: CallAction[]
              twiml?: string
            } | null
            let nextActions = body?.actions ?? []
            if (body?.twiml && nextActions.length === 0) {
              nextActions = parseTwiml(body.twiml)
            } else if (body?.webhookUrl && nextActions.length === 0) {
              nextActions = await fetchWebhookActions(
                body.webhookUrl,
                {
                  event: 'call.updated',
                  callId: activeCall.callId,
                  from: activeCall.from,
                  to: activeCall.to,
                  direction: activeCall.direction,
                },
                { timeoutMs: 4000, secret: getRuntimeSettings().webhookSecret || undefined, format: 'json' },
              )
            }
            if (nextActions.length === 0) {
              return jsonResponse({ error: 'Provide "actions", "twiml", or a "webhookUrl" returning actions' }, 400)
            }
            if (activeCall.runner) {
              void activeCall.runner.run(nextActions)
            } else {
              activeCall.actions = nextActions
            }
            return jsonResponse({ ok: true, callId })
          }
        }

        return jsonResponse({ error: 'Not found' }, 404)
      }

      // =========================================================================
      // Dashboard Static SPA (React + TanStack Router)
      // =========================================================================
      if (req.method === 'GET') {
        const uiResponse = serveUiStatic(url.pathname)
        if (uiResponse) return uiResponse
      }

      return jsonResponse({ error: 'Not found' }, 404)
    },
  })

  return {
    server,
    port: server.port,
    url: `http://127.0.0.1:${server.port}`,
    store,
    gateway,
    stop() {
      unsubscribeEvents()
      if (activeCall) {
        cleanupActiveCall(activeCall, 'server_stopped')
      }
      gateway.stop()
      server.stop(true)
      store.close()
    },
  }
}
