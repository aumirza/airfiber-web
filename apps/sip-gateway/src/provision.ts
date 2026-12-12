import http from 'node:http'
import https from 'node:https'
import { XMLParser } from 'fast-xml-parser'

export interface Account {
  username: string
  password: string
  realm: string
  homeDomain: string
  msisdn: string
  virtualMac: string
  instanceUuid: string
  proxyHost: string
}

const MAX_RESPONSE_BYTES = 1024 * 1024

export class RouterHttpError extends Error {
  constructor(readonly statusCode: number) {
    super(`Router returned HTTP ${statusCode}`)
  }
}

export function deviceIdentity(hostname: string) {
  let value = 0
  for (const byte of Buffer.from(hostname, 'utf8')) value = (Math.imul(value, 33) + byte) >>> 0
  const suffix = Buffer.alloc(4)
  suffix.writeUInt32LE(value)
  const hex = [...suffix].map((byte) => byte.toString(16).padStart(2, '0'))
  return {
    mac: `00:00:${hex.join(':')}`,
    uuid: `00000000-0000-1000-8000-0000${hex.join('').toUpperCase()}`,
  }
}

function collectParams(value: unknown, params: Map<string, string>) {
  if (!value || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const item of value) collectParams(item, params)
    return
  }
  for (const [key, child] of Object.entries(value)) {
    if (key.toLowerCase().endsWith('parm') && child && typeof child === 'object') {
      for (const item of Array.isArray(child) ? child : [child]) {
        if (!item || typeof item !== 'object') continue
        const attributes = item as Record<string, unknown>
        const name = attributes['@_name']
        const content = attributes['@_value']
        if (typeof name === 'string' && typeof content === 'string') {
          params.set(name.trim().toLowerCase(), content.trim())
        }
      }
    }
    collectParams(child, params)
  }
}

export function parseProvisioning(xml: string, host: string, mac: string, fallbackUuid: string): Account {
  const parsed = new XMLParser({ ignoreAttributes: false }).parse(xml)
  const params = new Map<string, string>()
  collectParams(parsed, params)
  const username = params.get('username') ?? ''
  const password = params.get('userpwd') ?? ''
  if (!username || !password) throw new Error('Router did not return a SIP username and password')
  return {
    username,
    password,
    realm: params.get('realm') ?? '',
    homeDomain: params.get('home_network_domain_name') ?? '',
    msisdn: params.get('msisdn') || username.split('@', 1)[0],
    virtualMac: mac,
    instanceUuid: params.get('uuid_value') || fallbackUuid,
    proxyHost: host,
  }
}

function readRouter(url: URL, insecureRouterTls = false): Promise<string> {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http
    const request = transport.get(
      url,
      {
        signal: AbortSignal.timeout(10_000),
        ...(insecureRouterTls ? { rejectUnauthorized: false } : {}),
      },
      (response) => {
        if (response.statusCode !== 200) {
          response.resume()
          reject(new RouterHttpError(response.statusCode ?? 0))
          return
        }
        const chunks: Buffer[] = []
        let size = 0
        response.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > MAX_RESPONSE_BYTES) {
            request.destroy(new Error('Router response exceeded 1 MiB'))
            return
          }
          chunks.push(chunk)
        })
        response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
        response.on('error', reject)
      },
    )
    request.on('error', reject)
  })
}

export async function routerInfo(host: string) {
  const data = JSON.parse(await readRouter(new URL(`http://${host}:8080/request_account`))) as { msisdn?: unknown }
  return { voiceLine: Boolean(data.msisdn), msisdn: typeof data.msisdn === 'string' ? data.msisdn : '' }
}

export async function acquireAccount(host: string, hostname: string): Promise<Account> {
  const { mac, uuid } = deviceIdentity(hostname)
  const url = new URL(`https://${host}:8443/`)
  const fields: Record<string, string> = {
    terminal_sw_version: 'RCSAndrd', terminal_vendor: hostname, terminal_model: hostname,
    SMS_port: '0', act_type: 'volatile', IMSI: '', msisdn: '', IMEI: '', vers: '0',
    token: '', rcs_state: '0', rcs_version: '5.1B', rcs_profile: 'joyn_blackbird',
    client_vendor: 'JUIC', default_sms_app: '2', default_vvm_app: '0',
    device_type: 'vvm', client_version: 'JSEAndrd-1.0', mac_address: mac,
    alias: hostname, nwk_intf: 'eth',
  }
  for (const [name, value] of Object.entries(fields)) url.searchParams.set(name, value)
  // The Jio router has a self-signed certificate; only this local router request skips validation.
  return parseProvisioning(await readRouter(url, true), host, mac, uuid)
}
