export interface CallState {
  state: string
  remote: string
  direction: string
  reason: string
  statusCode: number
}

export type CallOwnerKind = 'browser' | 'api'
export type CallOwnership = 'unclaimed' | 'self' | 'other'

export interface CallOwnerInfo {
  kind: CallOwnerKind
  token: string
  label?: string
  expiresAt: number
}

export const tabTokenHeader = 'X-AirFiber-Tab'
export const ownerTokenHeader = 'X-AirFiber-Owner'
export const ownerKindHeader = 'X-AirFiber-Owner-Kind'
export const gatewaySecretHeader = 'X-Gateway-Secret'

const DEFAULT_OWNER_TIMEOUT_MS = 30_000

export function isTabToken(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{32}$/.test(value)
}

export function isOwnerToken(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-zA-Z_-]{16,128}$/.test(value)
}

export function isOwnerKind(value: unknown): value is CallOwnerKind {
  return value === 'browser' || value === 'api'
}

export class LineBusyError extends Error {
  readonly code = 'LINE_BUSY'
  constructor(
    readonly ownerKind: CallOwnerKind | null,
    readonly activeCallId: string | null,
    message?: string,
  ) {
    super(
      message ??
        (ownerKind === 'api'
          ? 'Call active via API'
          : ownerKind === 'browser'
            ? 'Call active in another window or device'
            : 'Another call is in progress'),
    )
    this.name = 'LineBusyError'
  }
}

export class CallSession {
  id: string | null = null
  ending = false
  private owner?: CallOwnerInfo

  constructor(private readonly ownerTimeoutMs = DEFAULT_OWNER_TIMEOUT_MS) {}

  get ownerKind(): CallOwnerKind | null {
    return this.owner?.kind ?? null
  }

  get ownerLabel(): string | null {
    return this.owner?.label ?? null
  }

  get ownerToken(): string | null {
    return this.owner?.token ?? null
  }

  update(state: string) {
    if (state === 'idle') {
      this.id = null
      this.ending = false
      this.owner = undefined
    } else {
      this.id ??= crypto.randomUUID()
    }
  }

  matches(id: unknown) {
    return this.id !== null && id === this.id && !this.ending
  }

  allowsMicrophone(state: string) {
    return this.matches(this.id) && state === 'active'
  }

  ownership(token: unknown): CallOwnership {
    if (!this.owner) return 'unclaimed'
    return this.owner.token === token ? 'self' : 'other'
  }

  claim(token: string, now: number, kind: CallOwnerKind = 'browser', label?: string) {
    if (this.ownership(token) === 'other') {
      throw new LineBusyError(this.owner?.kind ?? null, this.id)
    }
    this.owner = {
      kind,
      token,
      label: label ?? this.owner?.label,
      expiresAt: now + this.ownerTimeoutMs,
    }
  }

  renew(token: unknown, now: number) {
    if (this.owner && this.owner.token === token) {
      this.owner.expiresAt = now + this.ownerTimeoutMs
    }
  }

  release(token: unknown) {
    if (this.ownership(token) !== 'self') return false
    this.owner = undefined
    return true
  }

  forceRelease() {
    if (!this.owner) return false
    this.owner = undefined
    return true
  }

  expire(now: number) {
    if (!this.owner || now < this.owner.expiresAt) return false
    this.owner = undefined
    return true
  }
}
