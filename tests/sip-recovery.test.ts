import { expect, test } from 'bun:test'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { LineBusyError } from '@airfiber/protocol'
import { GatewayEngine } from '../apps/sip-gateway/src/engine'

const fixture = fileURLToPath(new URL('./fixtures/recovery-bridge.cjs', import.meta.url))
const firstTab = '1'.repeat(32)
const secondTab = '2'.repeat(32)
const apiToken = 'api_owner_token_000001'

async function until(check: () => boolean, label: string) {
  const deadline = performance.now() + 4000
  while (!check()) {
    if (performance.now() > deadline) throw new Error(`Timed out: ${label}`)
    await Bun.sleep(10)
  }
}

function start(mode: string, routerFailures = 0, routerError = new Error('Router unavailable')) {
  const bridges: ChildProcessWithoutNullStreams[] = []
  const requests: number[] = []
  const engine = new GatewayEngine(
    {
      checkMs: 20,
      heartbeatMs: 50,
      stopMs: 100,
      unresponsiveMs: 650,
      registrationMs: 700,
      rejectedMs: 100,
      retryMs: 60,
      refusedRetryMs: 80,
      maxRetryMs: 120,
    },
    {
      env: { ROUTER_HOST: 'fixture', PUBLIC_IP: '127.0.0.1' },
      routerInfo: async () => {
        throw new Error('Optional line details endpoint unavailable')
      },
      acquireAccount: async () => {
        requests.push(performance.now())
        if (requests.length <= routerFailures) throw routerError
        return {
          username: 'fixture',
          password: requests.length === 1 ? 'old-fixture' : 'new-fixture',
          realm: '',
          homeDomain: '',
          msisdn: '5550100',
          virtualMac: '',
          instanceUuid: '',
          proxyHost: 'fixture',
        }
      },
      launchBridge: () => {
        const previous = bridges.at(-1)
        if (previous) expect(previous.exitCode !== null || previous.signalCode !== null).toBe(true)
        const bridge = spawn(
          process.execPath,
          [fixture, bridges.length && mode !== 'rejected' ? 'healthy' : mode],
          { stdio: ['pipe', 'pipe', 'pipe'] },
        )
        bridges.push(bridge)
        return bridge
      },
      recordCall: () => {},
      recentCalls: () => [],
    },
  )
  engine.start()
  return { engine, bridges, requests }
}

test('a final credential rejection triggers fresh provisioning and restores registration without an HTTP request', async () => {
  const { engine, bridges, requests } = start('rejected')
  try {
    await until(() => engine.ready, 'fresh credentials accepted')
    expect(requests).toHaveLength(2)
    expect(bridges).toHaveLength(2)
  } finally {
    engine.stop()
  }
})

test('a short registration outage can recover without fetching credentials or restarting the helper', async () => {
  const { engine, bridges, requests } = start('temporary')
  try {
    await until(() => engine.ready, 'initial registration')
    bridges[0].kill('SIGUSR1')
    await until(() => !engine.ready, 'registration lost')
    await until(() => engine.ready, 'PJSIP re-registers')
    expect(requests).toHaveLength(1)
    expect(bridges).toHaveLength(1)
  } finally {
    engine.stop()
  }
})

test('registration loss defers replacement during a call and still allows hangup', async () => {
  const { engine, bridges, requests } = start('during-call')
  try {
    await until(() => engine.ready, 'initial registration')
    bridges[0].kill('SIGUSR1')
    await until(() => !engine.ready && engine.status.call.state === 'active', 'live call is unregistered')
    await Bun.sleep(180)
    expect(requests).toHaveLength(1)
    expect(engine.status.call.state).toBe('active')
    await engine.action('hangup', { callId: engine.status.call.id, token: firstTab })
    await until(() => engine.ready, 'idle helper re-registered')
    expect(requests).toHaveLength(2)
  } finally {
    engine.stop()
  }
})

test('router outages back off and recover once credentials become available', async () => {
  const { engine, bridges, requests } = start('healthy', 3)
  try {
    await until(() => engine.ready, 'router recovered')
    expect(bridges).toHaveLength(1)
    expect(requests).toHaveLength(4)
    expect(requests[1] - requests[0]).toBeGreaterThanOrEqual(55)
    expect(requests[2] - requests[1]).toBeGreaterThanOrEqual(115)
    expect(requests[3] - requests[2]).toBeGreaterThanOrEqual(115)
  } finally {
    engine.stop()
  }
})

test('a refused provisioning connection is shown while the engine waits to retry', async () => {
  const refusal = Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' })
  const { engine, bridges } = start('healthy', 3, refusal)
  try {
    await until(() => engine.status.registrationStatus.includes('Retrying'), 'provisioning failed')
    expect(engine.status.registrationStatus).toMatch(/gateway refused .*8443.*Retrying/)
    expect(engine.ready).toBe(false)
    expect(bridges).toHaveLength(0)
    await until(() => engine.ready, 'gateway accepts provisioning again')
    expect(engine.status.registrationStatus).not.toContain('Retrying')
  } finally {
    engine.stop()
  }
})

test.each(['no-registration', 'unresponsive', 'crash'])('replaces a SIP helper after %s', async (mode) => {
  const { engine, bridges } = start(mode)
  try {
    if (mode !== 'no-registration') {
      await until(() => engine.ready, 'initial registration')
      bridges[0].kill('SIGUSR1')
    }
    await until(() => bridges.length === 2 && engine.ready, 'replacement registered')
  } finally {
    engine.stop()
  }
})

test('an outgoing call blocks other tabs and API callers from replacing audio or hanging up', async () => {
  const { engine } = start('healthy')
  try {
    await until(() => engine.ready, 'initial registration')
    const { call } = await engine.action('dial', { number: '9876543210', token: firstTab, ownerKind: 'browser' })
    expect(call.ownership).toBe('self')
    expect(call.ownerKind).toBe('browser')
    expect(engine.statusFor(secondTab).call.ownership).toBe('other')
    expect(JSON.stringify(engine.statusFor(secondTab))).not.toContain(firstTab)
    expect(() => engine.claimCall(call.id, secondTab, 'browser')).toThrow(LineBusyError)
    await expect(engine.action('dial', { number: '9876543211', token: apiToken, ownerKind: 'api' })).rejects.toThrow(
      LineBusyError,
    )
    await expect(engine.action('hangup', { callId: call.id, token: secondTab })).rejects.toThrow(LineBusyError)
    engine.releaseCall(call.id, secondTab)
    expect(engine.statusFor(secondTab).call.ownership).toBe('other')

    engine.releaseCall(call.id, firstTab)
    expect(engine.statusFor(secondTab).call).toMatchObject({ id: call.id, state: 'active', ownership: 'unclaimed' })
    const ended = await engine.action('hangup', { callId: call.id, token: secondTab })
    expect(ended.call).toMatchObject({ state: 'idle', ownership: 'unclaimed' })
  } finally {
    engine.stop()
  }
})

test('two tabs can see an incoming call but only the first answer owns it', async () => {
  const { engine, bridges } = start('incoming')
  try {
    await until(() => engine.ready, 'initial registration')
    bridges[0].kill('SIGUSR1')
    await until(() => engine.status.call.state === 'ringing', 'incoming call')
    const { id: callId } = engine.statusFor(secondTab).call
    expect(engine.statusFor(secondTab).call.ownership).toBe('unclaimed')
    const [first, second] = await Promise.allSettled([
      engine.action('answer', { callId, token: firstTab }),
      engine.action('answer', { callId, token: secondTab }),
    ])
    expect(first.status).toBe('fulfilled')
    expect(second.status).toBe('rejected')
    expect(engine.statusFor(firstTab).call.ownership).toBe('self')
    expect(engine.statusFor(secondTab).call.ownership).toBe('other')
  } finally {
    engine.stop()
  }
})
