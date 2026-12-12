import { expect, test } from 'bun:test'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { ApiKeyRecord, CallRecord } from '@airfiber/protocol'
import { GatewayEngine } from '../apps/sip-gateway/src/engine'
import { createGatewayServer } from '../apps/sip-gateway/src/server'
import { createVoiceApiServer } from '../apps/voice-api/src/server'

const fixture = fileURLToPath(new URL('./fixtures/recovery-bridge.cjs', import.meta.url))

async function until(check: () => boolean, label: string, timeoutMs = 4000) {
  const deadline = performance.now() + timeoutMs
  while (!check()) {
    if (performance.now() > deadline) throw new Error(`Timed out: ${label}`)
    await Bun.sleep(10)
  }
}

function createStack(opts: { adminPassword?: string } = {}) {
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
        const bridge = spawn(process.execPath, [fixture, 'healthy'], { stdio: ['pipe', 'pipe', 'pipe'] })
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
    adminPassword: opts.adminPassword,
    dbPath: ':memory:',
  })
  return {
    engine,
    gateway,
    voiceApi,
    stop() {
      voiceApi.stop()
      gateway.stop()
      engine.stop()
    },
  }
}

test('API key auth is always enforced (even with 0 keys), works for Bearer & Twilio Basic, tracks usage, and revokes cleanly', async () => {
  const stack = createStack()
  try {
    await until(() => stack.engine.ready, 'gateway SIP ready')

    // 1. Even with 0 keys and no API_TOKEN, /v1/health stays public while /v1/* and /2010-04-01/* return 401
    expect((await fetch(`${stack.voiceApi.url}/v1/health`)).status).toBe(200)
    expect((await fetch(`${stack.voiceApi.url}/v1/line`)).status).toBe(401)
    expect((await fetch(`${stack.voiceApi.url}/2010-04-01/Accounts/AC_TEST/Calls.json`)).status).toBe(401)

    // 2. Mint an API key via dashboard admin route (remains accessible)
    const createRes = await fetch(`${stack.voiceApi.url}/admin/keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'ElevenLabs Bridge', notes: 'LAN agent' }),
    })
    expect(createRes.status).toBe(201)
    const { key, plaintext } = (await createRes.json()) as { key: ApiKeyRecord; plaintext: string }
    expect(plaintext.startsWith('afw_live_')).toBe(true)
    expect(key.name).toBe('ElevenLabs Bridge')

    // 3. Unauthenticated /v1/line and Twilio /Calls.json are rejected with 401
    expect((await fetch(`${stack.voiceApi.url}/v1/line`)).status).toBe(401)
    expect((await fetch(`${stack.voiceApi.url}/2010-04-01/Accounts/AC_TEST/Calls.json`)).status).toBe(401)

    // 4. Bearer token works and attributes outbound call to the key
    const authedLine = await fetch(`${stack.voiceApi.url}/v1/line`, {
      headers: { Authorization: `Bearer ${plaintext}` },
    })
    expect(authedLine.status).toBe(200)

    const dialRes = await fetch(`${stack.voiceApi.url}/v1/calls`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${plaintext}` },
      body: JSON.stringify({ to: '+919876543210', actions: [{ action: 'pause', seconds: 5 }] }),
    })
    expect(dialRes.status).toBe(201)
    const call = (await dialRes.json()) as CallRecord
    expect(call.apiKeyId).toBe(key.id)
    expect(call.apiKeyName).toBe('ElevenLabs Bridge')

    // 5. Twilio Basic Auth works with the same minted key
    const basicHeader = `Basic ${Buffer.from(`AC_TEST:${plaintext}`).toString('base64')}`
    const twilioList = await fetch(`${stack.voiceApi.url}/2010-04-01/Accounts/AC_TEST/Calls.json`, {
      headers: { Authorization: basicHeader },
    })
    expect(twilioList.status).toBe(200)

    // Hang up via admin route
    expect((await fetch(`${stack.voiceApi.url}/admin/calls/${call.id}/hangup`, { method: 'POST' })).status).toBe(200)

    // 6. Key usage stats updated
    const listRes = await fetch(`${stack.voiceApi.url}/admin/keys`)
    const listBody = (await listRes.json()) as { keys: ApiKeyRecord[]; apiAuthEnforced: boolean }
    expect(listBody.apiAuthEnforced).toBe(true)
    expect(listBody.keys[0].callCount).toBe(1)
    expect(listBody.keys[0].requestCount).toBeGreaterThanOrEqual(3)

    // 7. Revoking the only key immediately blocks it AND keeps auth enforced even with 0 active keys
    expect((await fetch(`${stack.voiceApi.url}/admin/keys/${key.id}/revoke`, { method: 'POST' })).status).toBe(200)
    const revokedCheck = await fetch(`${stack.voiceApi.url}/v1/line`, {
      headers: { Authorization: `Bearer ${plaintext}` },
    })
    expect(revokedCheck.status).toBe(401)
    expect((await fetch(`${stack.voiceApi.url}/v1/line`)).status).toBe(401)
  } finally {
    stack.stop()
  }
})

test('admin settings update at runtime, webhook tester parses TwiML, and optional ADMIN_PASSWORD locks /admin/*', async () => {
  const mockWebhook = Bun.serve({
    port: 0,
    fetch() {
      return new Response('<Response><Pause length="2"/><Hangup/></Response>', {
        headers: { 'Content-Type': 'text/xml' },
      })
    },
  })

  const stack = createStack({ adminPassword: 'top-secret-password' })
  try {
    // Locked without login cookie
    expect((await fetch(`${stack.voiceApi.url}/admin/settings`)).status).toBe(401)

    // Login -> obtain HttpOnly session cookie
    const loginRes = await fetch(`${stack.voiceApi.url}/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'top-secret-password' }),
    })
    expect(loginRes.status).toBe(200)
    const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? ''
    expect(cookie).toContain('afw_admin=')

    // Update settings at runtime
    const putRes = await fetch(`${stack.voiceApi.url}/admin/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        inboundWebhookUrl: `http://127.0.0.1:${mockWebhook.port}/inbound`,
        inboundWebhookFormat: 'twilio',
      }),
    })
    expect(putRes.status).toBe(200)

    // Test webhook parses TwiML XML
    const testRes = await fetch(`${stack.voiceApi.url}/admin/settings/test-webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({}),
    })
    expect(testRes.status).toBe(200)
    const testBody = (await testRes.json()) as { ok: boolean; parsedActions: { action: string }[] }
    expect(testBody.ok).toBe(true)
    expect(testBody.parsedActions.map((a) => a.action)).toEqual(['pause', 'hangup'])
  } finally {
    stack.stop()
    mockWebhook.stop(true)
  }
})
