import { expect, test } from 'bun:test'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { MediaStreamOutgoingMessage } from '@airfiber/protocol'
import { GatewayEngine } from '../apps/sip-gateway/src/engine'
import { createGatewayServer } from '../apps/sip-gateway/src/server'
import { createVoiceApiServer } from '../apps/voice-api/src/server'
import { parseTwiml } from '../apps/voice-api/src/twiml'
import { LocalTwilioHttpClient } from '../examples/twilio-node-client'

const fixture = fileURLToPath(new URL('./fixtures/recovery-bridge.cjs', import.meta.url))
const accountSid = 'AC_TEST_LOCAL'
const authToken = 'secret-twilio-token'

async function until(check: () => boolean, label: string, timeoutMs = 4000) {
  const deadline = performance.now() + timeoutMs
  while (!check()) {
    if (performance.now() > deadline) throw new Error(`Timed out: ${label}`)
    await Bun.sleep(10)
  }
}

function createStack(opts: { mode?: string; inboundWebhookUrl?: string } = {}) {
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
  const gateway = createGatewayServer(engine, { port: 0, secret: 'gw-secret' })
  const voiceApi = createVoiceApiServer({
    port: 0,
    gatewayUrl: gateway.url,
    gatewaySecret: 'gw-secret',
    apiToken: authToken,
    accountSid,
    inboundWebhookUrl: opts.inboundWebhookUrl,
    inboundWebhookFormat: 'twilio',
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

test('parseTwiml translates TwiML XML verbs in document order', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
  <Response>
    <Play loop="2">http://192.168.1.10/intro.wav</Play>
    <Gather numDigits="1" timeout="5" action="http://192.168.1.10/menu">
      <Play>http://192.168.1.10/prompt.wav</Play>
    </Gather>
    <Connect>
      <Stream url="ws://192.168.1.10:3000/stream">
        <Parameter name="agentId" value="ag_123" />
      </Stream>
    </Connect>
    <Pause length="3" />
    <Hangup />
  </Response>`

  expect(parseTwiml(xml)).toEqual([
    { action: 'play', url: 'http://192.168.1.10/intro.wav', loop: 2 },
    {
      action: 'gather',
      actionUrl: 'http://192.168.1.10/menu',
      numDigits: 1,
      timeoutSeconds: 5,
      play: { url: 'http://192.168.1.10/prompt.wav' },
    },
    {
      action: 'stream',
      url: 'ws://192.168.1.10:3000/stream',
      encoding: 'mulaw_8000',
      parameters: { agentId: 'ag_123' },
    },
    { action: 'pause', seconds: 3 },
    { action: 'hangup' },
  ])
})

test('Twilio SDK LocalTwilioHttpClient creates, inspects, enforces 409 busy, streams TwiML, and hangs up calls', async () => {
  let startEvent: Extract<MediaStreamOutgoingMessage, { event: 'start' }> | undefined

  const mockApp = Bun.serve({
    port: 0,
    fetch(req, server): Response | undefined {
      if (new URL(req.url).pathname === '/stream') {
        if (server.upgrade(req)) return undefined
      }
      return new Response('Not found', { status: 404 })
    },
    websocket: {
      message(_ws, raw) {
        if (typeof raw !== 'string') return
        const msg = JSON.parse(raw) as MediaStreamOutgoingMessage
        if (msg.event === 'start') startEvent = msg
      },
    },
  })

  const stack = createStack()
  try {
    await until(() => stack.engine.ready, 'gateway SIP ready')
    const httpClient = new LocalTwilioHttpClient(stack.voiceApi.url)

    // Wrong Basic Auth token -> 401 Twilio error
    const unauth = await httpClient.request({
      method: 'GET',
      uri: `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Calls.json`,
      username: accountSid,
      password: 'wrong',
    })
    expect(unauth.statusCode).toBe(401)

    // Exact POST that twilio-node sends for client.calls.create(...)
    const createRes = await httpClient.request({
      method: 'POST',
      uri: `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Calls.json`,
      username: accountSid,
      password: authToken,
      data: {
        To: '+919876543210',
        From: '+911234567890',
        Twiml: `<Response><Connect><Stream url="ws://127.0.0.1:${mockApp.port}/stream"><Parameter name="voice" value="test"/></Stream></Connect></Response>`,
      },
    })
    expect(createRes.statusCode).toBe(201)
    const call = createRes.body as { sid: string; account_sid: string; direction: string }
    expect(call.sid.startsWith('CA')).toBe(true)
    expect(call.account_sid).toBe(accountSid)
    expect(call.direction).toBe('outbound-api')

    await until(() => Boolean(startEvent), 'Twilio Media Stream start event')
    expect(startEvent?.streamSid.startsWith('MZ')).toBe(true)
    expect(startEvent?.start).toMatchObject({
      callSid: call.sid,
      accountSid,
      customParameters: { voice: 'test' },
      mediaFormat: { encoding: 'mulaw_8000', sampleRate: 8000, channels: 1 },
    })

    // Second concurrent call fails fast with 409 Twilio error
    const busyRes = await httpClient.request({
      method: 'POST',
      uri: `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Calls.json`,
      username: accountSid,
      password: authToken,
      data: { To: '+919876543211', From: '+911234567890', Twiml: '<Response><Hangup/></Response>' },
    })
    expect(busyRes.statusCode).toBe(409)

    // List calls via GET /Calls.json
    const listRes = await httpClient.request({
      method: 'GET',
      uri: `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Calls.json`,
      username: accountSid,
      password: authToken,
    })
    expect(listRes.statusCode).toBe(200)
    expect((listRes.body as { calls: { sid: string }[] }).calls[0].sid).toBe(call.sid)

    // Hang up via client.calls(sid).update({ status: 'completed' })
    const hangupRes = await httpClient.request({
      method: 'POST',
      uri: `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Calls/${call.sid}.json`,
      username: accountSid,
      password: authToken,
      data: { Status: 'completed' },
    })
    expect(hangupRes.statusCode).toBe(200)
    expect((hangupRes.body as { status: string }).status).toBe('completed')
  } finally {
    stack.stop()
    mockApp.stop(true)
  }
})

test('inbound Twilio-format webhook receives form-encoded CallSid/From/To and executes returned TwiML XML', async () => {
  let receivedForm: Record<string, string> | undefined
  let streamConnected = false

  const mockApp = Bun.serve({
    port: 0,
    async fetch(req, server): Promise<Response | undefined> {
      const url = new URL(req.url)
      if (url.pathname === '/stream') {
        if (server.upgrade(req)) return undefined
      }
      if (url.pathname === '/twiml-inbound') {
        const params = new URLSearchParams(await req.text())
        receivedForm = Object.fromEntries(params.entries())
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?><Response><Connect><Stream url="ws://127.0.0.1:${server.port}/stream" encoding="pcm_16000"/></Connect></Response>`,
          { headers: { 'Content-Type': 'text/xml' } },
        )
      }
      return new Response('Not found', { status: 404 })
    },
    websocket: {
      message(_ws, raw) {
        if (typeof raw !== 'string') return
        const msg = JSON.parse(raw) as MediaStreamOutgoingMessage
        if (msg.event === 'start' && msg.start.mediaFormat.encoding === 'pcm_16000') {
          streamConnected = true
        }
      },
    },
  })

  const stack = createStack({
    mode: 'incoming',
    inboundWebhookUrl: `http://127.0.0.1:${mockApp.port}/twiml-inbound`,
  })
  try {
    await until(() => stack.engine.ready, 'gateway SIP ready')
    await Bun.sleep(80)
    stack.bridges[0].kill('SIGUSR1')

    await until(() => Boolean(receivedForm), 'inbound Twilio form webhook received')
    expect(receivedForm).toMatchObject({
      AccountSid: accountSid,
      From: '09876543210',
      Direction: 'inbound',
      CallStatus: 'ringing',
    })
    expect(receivedForm?.CallSid.startsWith('CA')).toBe(true)

    await until(() => streamConnected, 'TwiML XML stream connected')
  } finally {
    stack.stop()
    mockApp.stop(true)
  }
})
