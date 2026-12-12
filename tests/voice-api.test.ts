import { expect, test } from 'bun:test'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  PCM_16K_FRAME_BYTES,
  gatewaySecretHeader,
  tabTokenHeader,
  type GatewayStatus,
  type LineStatusResponse,
  type MediaStreamIncomingMessage,
  type MediaStreamOutgoingMessage,
} from '@airfiber/protocol'
import { GatewayEngine } from '../apps/sip-gateway/src/engine'
import { createGatewayServer } from '../apps/sip-gateway/src/server'
import { createVoiceApiServer } from '../apps/voice-api/src/server'

const fixture = fileURLToPath(new URL('./fixtures/recovery-bridge.cjs', import.meta.url))
const browserTab = 'a'.repeat(32)
const sharedSecret = 'test-gateway-secret-123'
const testApiToken = 'afw_test_static_token_12345'
const apiAuthHeaders = { Authorization: `Bearer ${testApiToken}` }

async function until(check: () => boolean, label: string, timeoutMs = 4000) {
  const deadline = performance.now() + timeoutMs
  while (!check()) {
    if (performance.now() > deadline) throw new Error(`Timed out: ${label}`)
    await Bun.sleep(10)
  }
}

function createStack(opts: { mode?: string; inboundWebhookUrl?: string; recordingsDir?: string } = {}) {
  const bridges: ChildProcessWithoutNullStreams[] = []
  const engine = new GatewayEngine(
    {
      checkMs: 25,
      heartbeatMs: 50,
      stopMs: 100,
      unresponsiveMs: 1000,
      registrationMs: 1000,
      rejectedMs: 200,
      retryMs: 50,
      refusedRetryMs: 80,
      maxRetryMs: 120,
    },
    {
      env: { ROUTER_HOST: 'fixture', PUBLIC_IP: '127.0.0.1' },
      routerInfo: async () => ({ voiceLine: true, msisdn: '911234567890' }),
      acquireAccount: async () => ({
        username: '+911234567890@ims.example',
        password: 'fixture-password',
        realm: 'ims.example',
        homeDomain: 'ims.example',
        msisdn: '911234567890',
        virtualMac: '00:00:00:00:00:01',
        instanceUuid: '00000000-0000-1000-8000-000000000001',
        proxyHost: 'fixture',
      }),
      launchBridge: () => {
        const bridge = spawn(process.execPath, [fixture, opts.mode ?? 'healthy'], { stdio: ['pipe', 'pipe', 'pipe'] })
        bridges.push(bridge)
        return bridge
      },
      recordCall: () => {},
      recentCalls: () => [],
    },
  )
  engine.start()

  const gateway = createGatewayServer(engine, { port: 0, secret: sharedSecret })
  const voiceApi = createVoiceApiServer({
    port: 0,
    gatewayUrl: gateway.url,
    gatewaySecret: sharedSecret,
    apiToken: testApiToken,
    inboundWebhookUrl: opts.inboundWebhookUrl,
    recordingsDir: opts.recordingsDir,
    dbPath: ':memory:',
  })

  return {
    engine,
    bridges,
    gateway,
    voiceApi,
    stop() {
      voiceApi.stop()
      gateway.stop()
      engine.stop()
    },
  }
}

test('outbound API call streams bidirectional Twilio-style WS audio, locks browser UI, and fails fast with 409 Line Busy', async () => {
  const receivedEvents: MediaStreamOutgoingMessage[] = []
  const statusEvents: Record<string, unknown>[] = []
  const recDir = join(tmpdir(), `airfiber-rec-${Date.now()}`)

  const mockApp = Bun.serve({
    port: 0,
    async fetch(req, server) {
      const url = new URL(req.url)
      if (url.pathname === '/stream') {
        if (server.upgrade(req)) return undefined
        return new Response('WS required', { status: 426 })
      }
      if (url.pathname === '/status') {
        statusEvents.push((await req.json()) as Record<string, unknown>)
        return Response.json({ ok: true })
      }
      return new Response('Not found', { status: 404 })
    },
    websocket: {
      message(ws, raw) {
        if (typeof raw !== 'string') return
        const msg = JSON.parse(raw) as MediaStreamOutgoingMessage
        receivedEvents.push(msg)
        if (msg.event === 'start') {
          // Send one 20 ms 16 kHz PCM frame + a mark; the fixture echoes audio back!
          const frame = Buffer.alloc(PCM_16K_FRAME_BYTES, 0x22)
          ws.send(
            JSON.stringify({
              event: 'media',
              streamSid: msg.streamSid,
              media: { payload: frame.toString('base64') },
            } satisfies MediaStreamIncomingMessage),
          )
          ws.send(
            JSON.stringify({
              event: 'mark',
              streamSid: msg.streamSid,
              mark: { name: 'first-turn' },
            } satisfies MediaStreamIncomingMessage),
          )
        }
      },
    },
  })

  const stack = createStack({ recordingsDir: recDir })
  try {
    await until(() => stack.engine.ready, 'gateway SIP ready')

    // 1. Line preflight should show idle & registered
    const lineRes = await fetch(`${stack.voiceApi.url}/v1/line`, { headers: apiAuthHeaders })
    expect(lineRes.status).toBe(200)
    const line = (await lineRes.json()) as LineStatusResponse
    expect(line).toMatchObject({ registered: true, busy: false, ownerKind: null })

    // 2. Place outbound API call with inline Media Stream + recording
    const dialRes = await fetch(`${stack.voiceApi.url}/v1/calls`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'idem-1', ...apiAuthHeaders },
      body: JSON.stringify({
        to: '+91 98765 43210',
        record: true,
        statusCallbackUrl: `http://127.0.0.1:${mockApp.port}/status`,
        actions: [
          {
            action: 'stream',
            url: `ws://127.0.0.1:${mockApp.port}/stream`,
            encoding: 'pcm_16000',
            parameters: { agent: 'demo' },
          },
        ],
      }),
    })
    expect(dialRes.status).toBe(201)
    const call = (await dialRes.json()) as { id: string; to: string; status: string }
    expect(call.to).toBe('09876543210')

    // Idempotency check returns exact same call without error
    const retryRes = await fetch(`${stack.voiceApi.url}/v1/calls`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'idem-1', ...apiAuthHeaders },
      body: JSON.stringify({
        to: '+91 98765 43210',
        actions: [{ action: 'hangup' }],
      }),
    })
    expect(retryRes.status).toBe(200)
    expect(((await retryRes.json()) as { id: string }).id).toBe(call.id)

    // 3. Second concurrent API call must fail fast with 409 LINE_BUSY
    const secondRes = await fetch(`${stack.voiceApi.url}/v1/calls`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...apiAuthHeaders },
      body: JSON.stringify({
        to: '+91 98765 00000',
        actions: [{ action: 'hangup' }],
      }),
    })
    expect(secondRes.status).toBe(409)
    expect(await secondRes.json()).toMatchObject({ code: 'LINE_BUSY', ownerKind: 'api' })

    // 4. Browser dialer sees ownership='other' and ownerKind='api' (triggers full-screen lock overlay)
    const browserStatusRes = await fetch(`${stack.gateway.url}/internal/status`, {
      headers: { [gatewaySecretHeader]: sharedSecret, [tabTokenHeader]: browserTab },
    })
    const browserStatus = (await browserStatusRes.json()) as GatewayStatus
    expect(browserStatus.call.ownership).toBe('other')
    expect(browserStatus.call.ownerKind).toBe('api')

    // 5. Verify bidirectional Media Stream received connected, start, echoed inbound media, and mark
    await until(
      () =>
        receivedEvents.some((e) => e.event === 'connected') &&
        receivedEvents.some((e) => e.event === 'start') &&
        receivedEvents.some((e) => e.event === 'media') &&
        receivedEvents.some((e) => e.event === 'mark' && e.mark.name === 'first-turn'),
      'bidirectional media stream events',
    )

    // 6. Verify DTMF injection works over REST and arrives on the Media Stream WS
    const dtmfRes = await fetch(`${stack.voiceApi.url}/v1/calls/${call.id}/dtmf`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...apiAuthHeaders },
      body: JSON.stringify({ digits: '7' }),
    })
    expect(dtmfRes.status).toBe(200)
    await until(() => receivedEvents.some((e) => e.event === 'dtmf' && e.dtmf.digit === '7'), 'dtmf forwarded to WS')

    // 7. Hang up via REST and verify stop event + WAV recording
    const hangupRes = await fetch(`${stack.voiceApi.url}/v1/calls/${call.id}/hangup`, {
      method: 'POST',
      headers: apiAuthHeaders,
    })
    expect(hangupRes.status).toBe(200)
    await until(() => receivedEvents.some((e) => e.event === 'stop'), 'stream stop event')

    const recRes = await fetch(`${stack.voiceApi.url}/v1/calls/${call.id}/recording`, { headers: apiAuthHeaders })
    expect(recRes.status).toBe(200)
    const wav = Buffer.from(await recRes.arrayBuffer())
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF')
    expect(wav.toString('ascii', 8, 12)).toBe('WAVE')
  } finally {
    stack.stop()
    mockApp.stop(true)
    rmSync(recDir, { recursive: true, force: true })
  }
})

test('an active browser call causes POST /v1/calls to fail fast with 409 LINE_BUSY (ownerKind: browser)', async () => {
  const stack = createStack()
  try {
    await until(() => stack.engine.ready, 'gateway SIP ready')

    // Browser places a call
    const browserDial = await fetch(`${stack.gateway.url}/internal/calls/dial`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [gatewaySecretHeader]: sharedSecret,
        [tabTokenHeader]: browserTab,
      },
      body: JSON.stringify({ number: '9876543210', ownerKind: 'browser', token: browserTab }),
    })
    expect(browserDial.status).toBe(200)

    // Transactional API tries to dial -> must fail fast with 409 LINE_BUSY + ownerKind: browser
    const apiDial = await fetch(`${stack.voiceApi.url}/v1/calls`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...apiAuthHeaders },
      body: JSON.stringify({ to: '+91 98765 11111', actions: [{ action: 'hangup' }] }),
    })
    expect(apiDial.status).toBe(409)
    expect(await apiDial.json()).toMatchObject({ code: 'LINE_BUSY', ownerKind: 'browser' })
  } finally {
    stack.stop()
  }
})

test('incoming PSTN call hits INBOUND_WEBHOOK_URL and connects Media Stream while locking browser UI', async () => {
  const webhookCalls: Record<string, unknown>[] = []
  let streamStarted = false

  const mockApp = Bun.serve({
    port: 0,
    async fetch(req, server): Promise<Response | undefined> {
      const url = new URL(req.url)
      if (url.pathname === '/stream') {
        if (server.upgrade(req)) return undefined
        return new Response('WS required', { status: 426 })
      }
      if (url.pathname === '/inbound') {
        webhookCalls.push((await req.json()) as Record<string, unknown>)
        return Response.json([
          { action: 'stream', url: `ws://127.0.0.1:${server.port}/stream`, encoding: 'mulaw_8000' },
        ])
      }
      return new Response('Not found', { status: 404 })
    },
    websocket: {
      message(_ws, raw) {
        if (typeof raw !== 'string') return
        const msg = JSON.parse(raw) as MediaStreamOutgoingMessage
        if (msg.event === 'start') {
          expect(msg.start.direction).toBe('incoming')
          expect(msg.start.mediaFormat.encoding).toBe('mulaw_8000')
          expect(msg.start.mediaFormat.sampleRate).toBe(8000)
          streamStarted = true
        }
      },
    },
  })

  const stack = createStack({
    mode: 'incoming',
    inboundWebhookUrl: `http://127.0.0.1:${mockApp.port}/inbound`,
  })
  try {
    await until(() => stack.engine.ready, 'gateway SIP ready')
    // Ensure voice-api has connected its /internal/events WebSocket
    await Bun.sleep(80)

    // Trigger simulated incoming call in recovery-bridge.cjs
    stack.bridges[0].kill('SIGUSR1')

    await until(() => webhookCalls.length === 1, 'inbound webhook called')
    expect(webhookCalls[0]).toMatchObject({ event: 'call.incoming', from: '09876543210', direction: 'incoming' })

    await until(() => streamStarted, 'inbound media stream started')

    // Browser sees API owns the incoming call
    const browserStatusRes = await fetch(`${stack.gateway.url}/internal/status`, {
      headers: { [gatewaySecretHeader]: sharedSecret, [tabTokenHeader]: browserTab },
    })
    const browserStatus = (await browserStatusRes.json()) as GatewayStatus
    expect(browserStatus.call.ownership).toBe('other')
    expect(browserStatus.call.ownerKind).toBe('api')
  } finally {
    stack.stop()
    mockApp.stop(true)
  }
})
