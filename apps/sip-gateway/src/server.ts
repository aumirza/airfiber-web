import { timingSafeEqual } from 'node:crypto'
import type { ServerWebSocket } from 'bun'
import {
  LineBusyError,
  gatewaySecretHeader,
  isOwnerKind,
  ownerKindHeader,
  ownerTokenHeader,
  tabTokenHeader,
  type CallOwnerKind,
  type GatewayAudioControlMessage,
  type GatewayErrorPayload,
  type GatewayEventMessage,
} from '@airfiber/protocol'
import type { AudioAttachment, GatewayEngine } from './engine'

export interface GatewayServerOptions {
  port?: number
  hostname?: string
  secret?: string
}

type WsData =
  | { channel: 'events' }
  | {
      channel: 'audio'
      callId: string
      token: string
      kind: CallOwnerKind
      label?: string
      attachment?: AudioAttachment
    }

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  })
}

function mapActionError(error: unknown): Response {
  if (error instanceof LineBusyError) {
    const payload: GatewayErrorPayload = {
      error: error.message,
      code: 'LINE_BUSY',
      ownerKind: error.ownerKind,
      activeCallId: error.activeCallId,
    }
    return jsonResponse(payload, 409)
  }
  const message = error instanceof Error ? error.message : 'Gateway request failed'
  if (message.includes('not registered')) {
    return jsonResponse({ error: message, code: 'NOT_REGISTERED' } satisfies GatewayErrorPayload, 503)
  }
  if (message.includes('no longer available')) {
    return jsonResponse({ error: message, code: 'CALL_UNAVAILABLE' } satisfies GatewayErrorPayload, 409)
  }
  if (message.includes('valid phone number') || message.includes('area code')) {
    return jsonResponse({ error: message, code: 'INVALID_NUMBER' } satisfies GatewayErrorPayload, 400)
  }
  return jsonResponse({ error: message } satisfies GatewayErrorPayload, 409)
}

export function createGatewayServer(engine: GatewayEngine, options: GatewayServerOptions = {}) {
  const secret = options.secret?.trim() || ''
  const eventSockets = new Set<ServerWebSocket<WsData>>()

  const unsubscribe = engine.subscribe((event: GatewayEventMessage) => {
    const serialized = JSON.stringify(event)
    for (const ws of eventSockets) {
      try {
        ws.send(serialized)
      } catch {
        eventSockets.delete(ws)
      }
    }
  })

  function authorized(req: Request, url: URL): boolean {
    if (!secret) return true
    const header = req.headers.get(gatewaySecretHeader) || url.searchParams.get('secret') || ''
    return constantTimeEquals(header, secret)
  }

  function resolveCaller(req: Request, body: Record<string, unknown> | null) {
    const ownerKindRaw = body?.ownerKind ?? req.headers.get(ownerKindHeader) ?? 'browser'
    const ownerKind: CallOwnerKind = isOwnerKind(ownerKindRaw) ? ownerKindRaw : 'browser'
    const token =
      body?.token ??
      req.headers.get(ownerTokenHeader) ??
      req.headers.get(tabTokenHeader) ??
      undefined
    const label = typeof body?.label === 'string' ? body.label : undefined
    return { ownerKind, token, label }
  }

  const server = Bun.serve<WsData>({
    port: options.port ?? Number(process.env.GATEWAY_PORT || 8087),
    hostname: options.hostname ?? (process.env.GATEWAY_HOST || '0.0.0.0'),

    async fetch(req, bunServer) {
      const url = new URL(req.url)
      if (url.pathname === '/internal/health' || url.pathname === '/api/health') {
        return jsonResponse({ ok: true, sipReady: engine.ready })
      }

      if (!authorized(req, url)) {
        return jsonResponse({ error: 'Unauthorized gateway request' }, 401)
      }

      if (url.pathname === '/internal/events') {
        if (bunServer.upgrade(req, { data: { channel: 'events' } })) return undefined
        return jsonResponse({ error: 'WebSocket upgrade required' }, 426)
      }

      if (url.pathname === '/internal/audio') {
        const callId = url.searchParams.get('callId') || ''
        const token = url.searchParams.get('token') || ''
        const kindParam = url.searchParams.get('kind') || 'api'
        const label = url.searchParams.get('label') || undefined
        if (!callId || !token || !isOwnerKind(kindParam)) {
          return jsonResponse({ error: 'Missing callId, token, or kind' }, 400)
        }
        try {
          // Pre-validate ownership before upgrading the audio WebSocket
          const status = engine.statusFor(token)
          if (status.call.id !== callId) {
            return jsonResponse({ error: 'The call is no longer available', code: 'CALL_UNAVAILABLE' }, 409)
          }
          if (status.call.ownership === 'other') {
            throw new LineBusyError(status.call.ownerKind, status.call.id)
          }
        } catch (error) {
          return mapActionError(error)
        }
        if (
          bunServer.upgrade(req, {
            data: { channel: 'audio', callId, token, kind: kindParam, label },
          })
        ) {
          return undefined
        }
        return jsonResponse({ error: 'WebSocket upgrade required' }, 426)
      }

      if (req.method === 'GET' && url.pathname === '/internal/status') {
        const token = req.headers.get(ownerTokenHeader) ?? req.headers.get(tabTokenHeader)
        return jsonResponse(engine.statusFor(token))
      }

      if (req.method === 'POST' && url.pathname.startsWith('/internal/calls/')) {
        const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
        const { ownerKind, token, label } = resolveCaller(req, body)

        try {
          switch (url.pathname) {
            case '/internal/calls/dial': {
              const number = typeof body?.number === 'string' ? body.number : ''
              if (!number) return jsonResponse({ error: 'Enter a valid phone number', code: 'INVALID_NUMBER' }, 400)
              return jsonResponse(await engine.action('dial', { number, token, ownerKind, label }))
            }
            case '/internal/calls/answer': {
              return jsonResponse(await engine.action('answer', { callId: body?.callId, token, ownerKind, label }))
            }
            case '/internal/calls/hangup': {
              const statusCode = typeof body?.statusCode === 'number' ? body.statusCode : undefined
              const force = body?.force === true
              return jsonResponse(
                await engine.action('hangup', { callId: body?.callId, token, ownerKind, statusCode, force }),
              )
            }
            case '/internal/calls/dtmf': {
              const digits = typeof body?.digits === 'string' ? body.digits : ''
              return jsonResponse(await engine.action('dtmf', { callId: body?.callId, token, ownerKind, digits }))
            }
            case '/internal/calls/claim': {
              return jsonResponse(engine.claimCall(body?.callId, token, ownerKind, label))
            }
            case '/internal/calls/release': {
              const released = engine.releaseCall(body?.callId, token)
              return jsonResponse({ ok: true, released })
            }
            default:
              return jsonResponse({ error: 'Not found' }, 404)
          }
        } catch (error) {
          return mapActionError(error)
        }
      }

      return jsonResponse({ error: 'Not found' }, 404)
    },

    websocket: {
      open(ws) {
        if (ws.data.channel === 'events') {
          eventSockets.add(ws)
          ws.send(JSON.stringify({ type: 'status', status: engine.statusFor() } satisfies GatewayEventMessage))
          return
        }

        const { callId, token, kind } = ws.data
        const attachment: AudioAttachment = {
          callId,
          token,
          kind,
          onRemoteAudio: (pcm16k) => {
            try {
              ws.sendBinary(pcm16k)
            } catch {
              engine.detachAudio(attachment)
            }
          },
          onClose: () => {
            try {
              ws.close(1000, 'Audio detached')
            } catch {
              /* Already closed */
            }
          },
        }
        try {
          engine.attachAudio(attachment)
          ws.data.attachment = attachment
        } catch (error) {
          ws.close(1008, error instanceof Error ? error.message : 'Cannot attach audio')
        }
      },

      message(ws, message) {
        if (ws.data.channel === 'events') {
          if (typeof message === 'string') {
            try {
              const parsed = JSON.parse(message) as { type?: string }
              if (parsed.type === 'ping') ws.send(JSON.stringify({ type: 'pong' } satisfies GatewayEventMessage))
            } catch {
              /* Ignore malformed event pings */
            }
          }
          return
        }

        const { callId, token } = ws.data
        if (typeof message === 'string') {
          try {
            const parsed = JSON.parse(message) as GatewayAudioControlMessage
            if (parsed.type === 'clear') engine.clearAudio(callId, token)
            else if (parsed.type === 'ping') ws.send(JSON.stringify({ type: 'pong' }))
          } catch {
            /* Ignore malformed control frames */
          }
          return
        }

        const buf = Buffer.isBuffer(message) ? message : Buffer.from(message)
        engine.pushMicAudio(callId, token, buf)
      },

      close(ws) {
        if (ws.data.channel === 'events') {
          eventSockets.delete(ws)
          return
        }
        const { callId, token, kind, attachment } = ws.data
        if (attachment) engine.detachAudio(attachment)
        // Safety: if an API media socket drops while the call is still owned by that API token
        // (and wasn't explicitly released via /internal/calls/release), hang up the orphaned call.
        const current = engine.statusFor(token)
        if (kind === 'api' && current.call.id === callId && current.call.ownership === 'self' && current.call.state !== 'idle') {
          void engine.action('hangup', { callId, token, ownerKind: 'api' }).catch(() => {})
        }
      },
    },
  })

  return {
    server,
    port: server.port,
    url: `http://127.0.0.1:${server.port}`,
    wsUrl: `ws://127.0.0.1:${server.port}`,
    stop() {
      unsubscribe()
      for (const ws of eventSockets) {
        try {
          ws.close()
        } catch {
          /* ignore */
        }
      }
      eventSockets.clear()
      server.stop(true)
    },
  }
}
