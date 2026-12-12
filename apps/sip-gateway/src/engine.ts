import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import {
  CallSession,
  LineBusyError,
  PCM_16K_FRAME_BYTES,
  isOwnerKind,
  isOwnerToken,
  isTabToken,
  type CallOwnerKind,
  type CallState,
  type GatewayEventMessage,
  type GatewayStatus,
  type HistoryEntry,
} from '@airfiber/protocol'
import { acquireAccount, RouterHttpError, routerInfo } from './provision'
import { recentCalls, recordCall } from './history'

export const RECOVERY = {
  checkMs: 2000,
  heartbeatMs: 5000,
  unresponsiveMs: 30_000,
  registrationMs: 90_000,
  rejectedMs: 10_000,
  retryMs: 5000,
  refusedRetryMs: 30_000,
  maxRetryMs: 300_000,
  stopMs: 5000,
}

type SipBridge = ChildProcessWithoutNullStreams

const idleCall: CallState = { state: 'idle', remote: '', direction: '', reason: '', statusCode: 0 }

const defaultDependencies = {
  routerInfo,
  acquireAccount,
  recordCall,
  recentCalls,
  env: process.env,
  launchBridge: () =>
    spawn(process.env.SIP_BRIDGE_BIN || '/usr/local/bin/sip_bridge', { stdio: ['pipe', 'pipe', 'pipe'] }),
}

export type EngineDependencies = typeof defaultDependencies

export interface AudioAttachment {
  callId: string
  token: string
  kind: CallOwnerKind
  onRemoteAudio: (pcm16k: Buffer) => void
  onClose?: () => void
}

export type ActionType = 'dial' | 'answer' | 'hangup' | 'dtmf'

export interface ActionOptions {
  number?: string
  callId?: unknown
  token: unknown
  ownerKind?: CallOwnerKind
  label?: string
  digits?: string
  statusCode?: number
  force?: boolean
}

function isValidCallerToken(token: unknown, kind: CallOwnerKind): token is string {
  return kind === 'browser' ? isTabToken(token) : isOwnerToken(token)
}

export class GatewayEngine {
  private process: SipBridge | undefined
  private starting: Promise<void> | undefined
  private stopping: SipBridge | undefined
  private watchdog: ReturnType<typeof setInterval> | undefined
  private stopTimer: ReturnType<typeof setTimeout> | undefined
  private failures = 0
  private retryAt = 0
  private offlineAt: number | undefined
  private rejectedAt: number | undefined
  private lastStatusAt = 0
  private lastProbeAt = 0
  private stdout = ''
  private readonly session = new CallSession()
  private nextActionId = 1
  private pendingAction:
    | {
        id: number
        dialOwner?: { token: string; kind: CallOwnerKind; label?: string }
        finish: (error?: Error) => void
      }
    | undefined
  private currentCall: (Pick<HistoryEntry, 'remote' | 'direction' | 'startedAt'> & { connectedAt?: number }) | undefined
  private audioAttachment: AudioAttachment | undefined
  private micRemainder = Buffer.alloc(0)
  private readonly eventListeners = new Set<(event: GatewayEventMessage) => void>()

  private state: Omit<GatewayStatus, 'browserAudio' | 'audioAttached' | 'history' | 'call'> & { call: CallState } = {
    router: { voiceLine: false, msisdn: '' },
    registered: false,
    registrationStatus: 'starting',
    line: '',
    call: idleCall,
    autoAnswer: false,
  }

  constructor(
    private readonly recovery = RECOVERY,
    private readonly deps: Partial<EngineDependencies> = {},
  ) {
    this.resolvedDeps = { ...defaultDependencies, ...deps }
  }

  private readonly resolvedDeps: EngineDependencies

  get status(): GatewayStatus {
    return this.statusFor()
  }

  get ready(): boolean {
    return this.bridgeAvailable && this.state.registered
  }

  private get bridgeAvailable(): boolean {
    return Boolean(this.process && !this.stopping)
  }

  subscribe(listener: (event: GatewayEventMessage) => void): () => void {
    this.eventListeners.add(listener)
    return () => {
      this.eventListeners.delete(listener)
    }
  }

  private broadcast(event: GatewayEventMessage) {
    for (const listener of this.eventListeners) {
      try {
        listener(event)
      } catch {
        /* Ignore subscriber errors. */
      }
    }
  }

  private broadcastStatus() {
    this.broadcast({ type: 'status', status: this.statusFor() })
  }

  statusFor(token?: string | null): GatewayStatus {
    const now = performance.now()
    this.expireOwner(now)
    this.session.renew(token, now)
    const remaining = Math.max(0, Math.ceil((this.retryAt - now) / 1000))
    const registrationStatus = this.retryAt
      ? `${this.state.registrationStatus}. ${remaining ? `Retrying in ${remaining}s` : 'Retrying shortly'}`
      : this.state.registrationStatus
    const attached = Boolean(this.audioAttachment)
    return {
      ...this.state,
      registrationStatus,
      call: {
        ...this.state.call,
        id: this.session.id,
        ownership: this.session.ownership(token),
        ownerKind: this.session.ownerKind,
        ownerLabel: this.session.ownerLabel,
      },
      audioAttached: attached,
      browserAudio: attached && this.audioAttachment?.kind === 'browser',
      history: this.resolvedDeps.recentCalls(),
    }
  }

  claimCall(callId: unknown, token: unknown, ownerKind: CallOwnerKind = 'browser', label?: string): GatewayStatus {
    if (!isOwnerKind(ownerKind)) throw new Error('Invalid owner kind')
    if (!isValidCallerToken(token, ownerKind)) throw new Error('Missing or invalid caller token')
    if (!this.bridgeAvailable || !this.session.matches(callId)) throw new Error('The call is no longer available')
    const now = performance.now()
    this.expireOwner(now)
    const currentOwnership = this.session.ownership(token)
    if (currentOwnership === 'other') {
      throw new LineBusyError(this.session.ownerKind, this.session.id)
    }
    if (currentOwnership === 'unclaimed' && this.state.call.state !== 'active') {
      throw new Error('The call has not been answered')
    }
    this.session.claim(token, now, ownerKind, label)
    this.broadcastStatus()
    return this.statusFor(token)
  }

  attachAudio(attachment: AudioAttachment) {
    if (!this.bridgeAvailable || !this.session.matches(attachment.callId)) {
      throw new Error('The call is no longer available')
    }
    const now = performance.now()
    this.expireOwner(now)
    const ownership = this.session.ownership(attachment.token)
    if (ownership === 'other') {
      throw new LineBusyError(this.session.ownerKind, this.session.id)
    }
    if (ownership === 'unclaimed' && this.state.call.state !== 'active') {
      throw new Error('The call has not been answered')
    }
    this.session.claim(attachment.token, now, attachment.kind)
    this.detachAudio()
    this.audioAttachment = attachment
    this.micRemainder = Buffer.alloc(0)
    this.broadcastStatus()
  }

  detachAudio(target?: AudioAttachment) {
    if (!this.audioAttachment) return
    if (target && this.audioAttachment !== target) return
    const prev = this.audioAttachment
    this.audioAttachment = undefined
    this.micRemainder = Buffer.alloc(0)
    try {
      prev.onClose?.()
    } catch {
      /* Ignore close callback errors. */
    }
    this.broadcastStatus()
  }

  pushMicAudio(callId: string, token: string, pcm16k: Buffer) {
    if (!this.bridgeAvailable || !this.session.allowsMicrophone(this.state.call.state)) return
    if (!this.session.matches(callId) || this.session.ownership(token) !== 'self') return
    this.session.renew(token, performance.now())
    const combined = this.micRemainder.length === 0 ? pcm16k : Buffer.concat([this.micRemainder, pcm16k])
    let offset = 0
    while (offset + PCM_16K_FRAME_BYTES <= combined.length) {
      const frame = combined.subarray(offset, offset + PCM_16K_FRAME_BYTES)
      this.send({ type: 'mic', pcm: frame.toString('base64') })
      offset += PCM_16K_FRAME_BYTES
    }
    this.micRemainder = offset < combined.length ? Buffer.from(combined.subarray(offset)) : Buffer.alloc(0)
  }

  clearAudio(callId: string, token: string) {
    if (!this.bridgeAvailable || !this.session.matches(callId) || this.session.ownership(token) !== 'self') return
    this.micRemainder = Buffer.alloc(0)
    this.send({ type: 'clear_audio' })
  }

  releaseCall(callId: unknown, token: unknown): boolean {
    if (!this.session.matches(callId) || !this.session.release(token)) return false
    if (this.audioAttachment?.token === token) this.detachAudio()
    this.broadcastStatus()
    return true
  }

  private expireOwner(now: number) {
    if (!this.audioAttachment && !this.pendingAction && this.session.expire(now)) {
      this.detachAudio()
      this.broadcastStatus()
    }
  }

  start() {
    if (this.watchdog) return
    this.watchdog = setInterval(() => this.checkRegistration(), this.recovery.checkMs)
    this.watchdog.unref()
    this.checkRegistration()
  }

  stop() {
    clearInterval(this.watchdog)
    this.watchdog = undefined
    if (this.process) this.replaceBridge('SIP stopped')
  }

  private checkRegistration() {
    const now = performance.now()
    this.expireOwner(now)
    if (!this.process) {
      if (!this.starting && now >= this.retryAt) {
        this.retryAt = 0
        this.starting = this.connect().finally(() => {
          this.starting = undefined
        })
      }
      return
    }
    if (this.stopping) return
    if (now - this.lastStatusAt >= this.recovery.unresponsiveMs) {
      this.replaceBridge('SIP helper stopped responding')
      return
    }
    if (
      !this.session.id &&
      !this.pendingAction &&
      this.offlineAt !== undefined &&
      ((this.rejectedAt !== undefined && now - this.rejectedAt >= this.recovery.rejectedMs) ||
        now - this.offlineAt >= this.recovery.registrationMs)
    ) {
      this.replaceBridge(this.rejectedAt === undefined ? 'SIP registration timed out' : 'SIP registration rejected')
      return
    }
    if (now - this.lastProbeAt >= this.recovery.heartbeatMs) {
      this.lastProbeAt = now
      this.send({ type: 'status' })
    }
  }

  private retry(message: string, cap = this.recovery.maxRetryMs) {
    const delay = Math.min(this.recovery.retryMs * 2 ** this.failures, cap)
    this.failures++
    this.retryAt = performance.now() + delay
    this.state.registrationStatus = message
    console.warn(`[sip] ${message}. Retrying in ${Math.ceil(delay / 1000)}s`)
    this.broadcastStatus()
  }

  private replaceBridge(message: string) {
    const child = this.process
    if (!child || this.stopping) return
    this.stopping = child
    this.markUnavailable(message)
    child.stdin.end()
    this.stopTimer = setTimeout(() => child.kill('SIGKILL'), this.recovery.stopMs)
    this.stopTimer.unref()
  }

  private async connect() {
    try {
      const {
        ROUTER_HOST: host,
        PUBLIC_IP: publicIp,
        DEVICE_NAME: deviceName = 'airfiber-web',
        AUTO_ANSWER,
      } = this.resolvedDeps.env
      if (!host || !publicIp) {
        this.retry('Set ROUTER_HOST and PUBLIC_IP')
        return
      }
      this.state.registrationStatus = 'contacting router'
      this.broadcastStatus()
      const infoRequest = this.resolvedDeps.routerInfo(host).catch(() => undefined)
      const account = await this.resolvedDeps.acquireAccount(host, deviceName)
      if (!this.watchdog) return
      this.state.router = { voiceLine: true, msisdn: account.msisdn }
      this.state.line = account.msisdn
      this.state.autoAnswer = AUTO_ANSWER === 'true'
      this.state.registrationStatus = 'starting SIP'
      const child = this.resolvedDeps.launchBridge()
      this.process = child
      this.offlineAt = this.lastStatusAt = this.lastProbeAt = performance.now()
      this.rejectedAt = undefined
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => {
        if (this.process === child && !this.stopping) this.receive(chunk)
      })
      child.stderr.on('data', () => {
        /* Native SIP logs may contain private headers. */
      })
      child.stdin.on('error', () => {
        if (this.process === child) this.replaceBridge('SIP bridge connection lost')
      })
      child.once('error', () => {
        if (!child.pid) this.disconnected(child, 'SIP bridge could not start')
      })
      child.once('close', () => this.disconnected(child, 'SIP bridge exited'))
      this.send({ type: 'init', account, publicIp, autoAnswer: this.state.autoAnswer })
      void infoRequest.then((info) => {
        if (this.process === child && info?.voiceLine) {
          this.state.router = info
          this.broadcastStatus()
        }
      })
    } catch (error) {
      if (!this.watchdog) return
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code === 'ECONNREFUSED') {
        this.retry('Jio gateway refused the voice provisioning connection (port 8443)', this.recovery.refusedRetryMs)
      } else if (code === 'ABORT_ERR' || code === 'ETIMEDOUT' || (error as Error | null)?.name === 'TimeoutError') {
        this.retry('Jio gateway voice provisioning timed out (port 8443)')
      } else if (error instanceof RouterHttpError) {
        this.retry(`Jio gateway rejected voice provisioning (HTTP ${error.statusCode})`)
      } else {
        this.retry('Could not get SIP credentials from the router')
      }
    }
  }

  private disconnected(child: SipBridge, message: string) {
    if (this.process !== child) return
    clearTimeout(this.stopTimer)
    const reason = this.stopping ? this.state.registrationStatus : message
    this.process = undefined
    this.stopping = undefined
    this.stdout = ''
    this.markUnavailable(reason)
    if (this.watchdog) this.retry(reason)
  }

  private markUnavailable(message: string) {
    this.pendingAction?.finish(new Error(message))
    this.state.registered = false
    this.state.registrationStatus = message
    this.detachAudio()
    this.updateCall(idleCall)
    this.broadcastStatus()
  }

  private receive(chunk: string) {
    this.stdout += chunk
    if (this.stdout.length > 2_000_000) {
      this.replaceBridge('Invalid SIP bridge output')
      return
    }
    let lineEnd: number
    while ((lineEnd = this.stdout.indexOf('\n')) !== -1) {
      const line = this.stdout.slice(0, lineEnd)
      this.stdout = this.stdout.slice(lineEnd + 1)
      try {
        const message = JSON.parse(line) as Record<string, unknown>
        if (message.type === 'status') {
          const wasRegistered = this.state.registered
          const prevCallState = this.state.call.state
          const prevCallId = this.session.id
          this.state.registered = Boolean(message.registered)
          this.state.registrationStatus = String(message.registrationStatus ?? '')
          const now = performance.now()
          this.lastStatusAt = now
          if (this.state.registered) {
            if (!wasRegistered) console.info('[sip] Line registered')
            this.offlineAt = this.rejectedAt = undefined
            this.failures = 0
          } else {
            if (wasRegistered) {
              const sipCode = typeof message.registrationCode === 'number' ? message.registrationCode : 0
              console.warn(`[sip] Registration lost${sipCode ? ` (SIP ${sipCode})` : ''}`)
            }
            this.offlineAt ??= now
            if (message.registrationCode === 401 || message.registrationCode === 403 || message.registrationCode === 407) {
              this.rejectedAt ??= now
            } else {
              this.rejectedAt = undefined
            }
          }
          const nextCall = message.call as CallState
          this.updateCall(nextCall)
          if (
            this.session.id &&
            this.session.id !== prevCallId &&
            nextCall.direction === 'incoming' &&
            nextCall.state === 'ringing'
          ) {
            this.broadcast({
              type: 'incoming',
              callId: this.session.id,
              remote: nextCall.remote,
              line: this.state.line,
              timestamp: Date.now(),
            })
          }
          if (
            wasRegistered !== this.state.registered ||
            prevCallState !== this.state.call.state ||
            prevCallId !== this.session.id
          ) {
            this.broadcastStatus()
          }
        } else if (message.type === 'action' && message.id === this.pendingAction?.id) {
          this.pendingAction?.finish(typeof message.error === 'string' ? new Error(message.error) : undefined)
        } else if (message.type === 'audio' && typeof message.pcm === 'string') {
          if (this.audioAttachment && this.session.matches(this.audioAttachment.callId)) {
            this.audioAttachment.onRemoteAudio(Buffer.from(message.pcm, 'base64'))
          }
        } else if (message.type === 'dtmf' && typeof message.digit === 'string' && this.session.id) {
          this.broadcast({
            type: 'dtmf',
            callId: this.session.id,
            digit: message.digit,
            timestamp: Date.now(),
          })
        } else if (message.type === 'error') {
          this.state.registrationStatus = String(message.message ?? 'SIP error')
          this.broadcastStatus()
        }
      } catch {
        /* Discard malformed native output. */
      }
    }
  }

  private updateCall(call: CallState) {
    this.state.call = call
    const previousId = this.session.id
    this.session.update(call.state)
    if (!previousId && this.session.id && call.direction === 'outgoing' && this.pendingAction?.dialOwner) {
      const { token, kind, label } = this.pendingAction.dialOwner
      this.session.claim(token, performance.now(), kind, label)
    }
    if (previousId && !this.session.id) this.detachAudio()
    const now = Date.now()
    if (call.state === 'idle') {
      const current = this.currentCall
      this.currentCall = undefined
      if (!current) return
      const { connectedAt, ...entry } = current
      this.resolvedDeps.recordCall({
        ...entry,
        id: crypto.randomUUID(),
        outcome: connectedAt ? 'completed' : current.direction === 'incoming' ? 'missed' : 'unanswered',
        duration: connectedAt ? Math.floor((now - connectedAt) / 1000) : null,
      })
      return
    }
    if (!this.currentCall && (call.direction === 'incoming' || call.direction === 'outgoing')) {
      this.currentCall = { remote: call.remote, direction: call.direction, startedAt: now }
    }
    if (this.currentCall) {
      this.currentCall.remote ||= call.remote
      if (call.state === 'active') this.currentCall.connectedAt ??= now
    }
  }

  private send(command: object) {
    if (!this.process?.stdin.writable) return
    this.process.stdin.write(`${JSON.stringify(command)}\n`)
  }

  async action(type: ActionType, options: ActionOptions): Promise<GatewayStatus> {
    const ownerKind: CallOwnerKind = options.ownerKind ?? 'browser'
    if (!isOwnerKind(ownerKind)) throw new Error('Invalid owner kind')
    if (!isValidCallerToken(options.token, ownerKind)) {
      throw new Error(
        ownerKind === 'browser' ? 'Missing browser tab token. Reload the dialer.' : 'Missing or invalid API owner token',
      )
    }
    if (!this.bridgeAvailable) throw new Error('SIP helper is offline')

    const now = performance.now()
    this.expireOwner(now)
    if (this.pendingAction) {
      throw new LineBusyError(this.session.ownerKind, this.session.id, 'Another call action is in progress')
    }

    if (type === 'dial') {
      if (!this.ready) throw new Error('SIP line is not registered')
      if (this.session.id) {
        throw new LineBusyError(this.session.ownerKind, this.session.id)
      }
    } else if (!this.session.matches(options.callId)) {
      throw new Error('The call is no longer available')
    }

    const ownership = this.session.ownership(options.token)
    if (ownership === 'other' && !(type === 'hangup' && options.force)) {
      throw new LineBusyError(this.session.ownerKind, this.session.id)
    }

    if (type === 'answer') {
      if (this.state.call.direction !== 'incoming' || this.state.call.state !== 'ringing') {
        throw new Error('No incoming call is ringing')
      }
      this.session.claim(options.token, now, ownerKind, options.label)
      this.broadcastStatus()
    }

    if (type === 'dtmf') {
      if (this.state.call.state !== 'active') throw new Error('No active call for DTMF')
      if (!options.digits || !/^[0-9A-Da-d*#wW]{1,64}$/.test(options.digits)) {
        throw new Error('Invalid DTMF digits')
      }
    }

    if (type === 'hangup') {
      this.session.ending = true
      this.detachAudio()
    }

    const id = this.nextActionId++
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => this.pendingAction?.finish(new Error('The phone did not respond')), 4000)
      this.pendingAction = {
        id,
        dialOwner: type === 'dial' ? { token: options.token as string, kind: ownerKind, label: options.label } : undefined,
        finish: (error) => {
          clearTimeout(timer)
          this.pendingAction = undefined
          if (error) {
            if (type === 'hangup') this.session.ending = false
            if (type === 'answer' && ownership === 'unclaimed') this.releaseCall(options.callId, options.token)
            reject(error)
          } else {
            resolve()
          }
        },
      }
      const payload: Record<string, unknown> = { type, id }
      if (type === 'dial' && options.number) payload.number = options.number
      if (type === 'dtmf' && options.digits) payload.digits = options.digits
      if (type === 'hangup' && options.statusCode) payload.statusCode = options.statusCode
      this.send(payload)
    })

    this.broadcastStatus()
    return this.statusFor(options.token)
  }
}
